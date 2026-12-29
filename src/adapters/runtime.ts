import { randomUUID } from "node:crypto"
import { resolve } from "node:path"
import { Readable } from "node:stream"
import type { AgentEvent, ExogentSession, TransientHandle, TurnInput } from "../contracts/index.js"
import { assertCapabilities, classifyCliError, resolveFlag, UnsupportedCapabilityError } from "../core/index.js"
import { captureProcessStartTime } from "../process/index.js"
import { runCli } from "./child.js"
import { InvocationFiles } from "./files.js"
import { TurnOutput } from "./output.js"
import type { CreateSessionInput, OneshotCliAdapter } from "./types.js"

/** One submission and one finite event stream. Continue by passing the reported sessionId to a new invocation. */
export function createOneshotSession(adapter: OneshotCliAdapter, input: CreateSessionInput): ExogentSession {
  const { options, spawnTransport, sessionId, timeoutMs } = input
  const { executionMode, trustProfile } = options
  if (executionMode !== "oneshot" && executionMode !== "auto") throw new UnsupportedCapabilityError(executionMode)
  if (trustProfile !== "host-workspace" && !(trustProfile === "external-sandbox" && typeof spawnTransport === "function")) {
    throw new UnsupportedCapabilityError(trustProfile)
  }
  const profile = structuredClone(input.profile)
  const model = profile.model ?? input.model
  const sandbox = profile.sandbox ?? input.sandbox ?? "workspace-write"
  const defaultEffort = input.effort
  if (sessionId !== undefined && !sessionId.trim()) throw new TypeError("Missing session ID")
  const capabilities = adapter.capabilitiesFor?.(profile, sessionId) ?? adapter.capabilities
  assertCapabilities(capabilities, { executionMode: "oneshot" })
  const mcpServers = structuredClone(options.attachMcpServers ?? [])
  if (mcpServers.length && !adapter.supportsMcp) throw new UnsupportedCapabilityError("attachMcpServers")
  if (new Set(mcpServers.map(server => server.name)).size !== mcpServers.length) {
    throw new TypeError("Duplicate MCP server name")
  }
  if (timeoutMs !== undefined && (!Number.isInteger(timeoutMs) || timeoutMs < 0 || timeoutMs > 0x7fffffff)) {
    throw new RangeError("Invalid timeoutMs")
  }
  const command = profile.command ?? adapter.command
  if (!command) throw new TypeError("Missing CLI command")
  const cwd = resolve(input.cwd)
  const envOverrides = { ...profile.env, ...input.envOverrides }
  const controller = new AbortController()
  const events = new Readable({ objectMode: true, read() {} })
  const emit = (event: AgentEvent) => { events.push(event) }
  let done: Promise<void> | undefined

  const session: ExogentSession & { handle?: TransientHandle } = {
    capabilities,
    async *[Symbol.asyncIterator]() {
      try {
        yield* events
      } finally {
        await session.cancel()
      }
    },
    async cancel() {
      if (!done) return
      controller.abort()
      await done
    },
    async sendTurn(turn: TurnInput) {
      if (done) throw new Error("A oneshot session accepts a single turn")
      if (!turn.turnId) throw new TypeError("Missing turn ID")
      const effort = resolveFlag(turn.effort, profile.effort, defaultEffort)
      const ephemeral = resolveFlag(turn.ephemeral, profile.ephemeral, false)
      assertCapabilities(capabilities, { ...turn, ...(effort !== undefined && { effort }), ephemeral })

      const files = new InvocationFiles()
      let invocation
      try {
        invocation = adapter.buildInvocation({
          profile, cwd, sessionId, turn, model, sandbox, effort, ephemeral, mcpServers, writeJson: files.writeJson,
        })
      } catch (error) {
        files.dispose()
        throw error
      }
      const { turnId } = turn
      const output = new TurnOutput(adapter, turnId, emit, id => {
        if (session.handle) session.handle.sessionId = id
      })
      const failure = (reason?: unknown): AgentEvent => ({ type: "error", turnId, error: classifyCliError(reason) })
      emit({ type: "turn_started", turnId })
      done = runCli({ command, args: [...profile.commandArgs ?? [], ...invocation.args], cwd, envOverrides }, {
        transport: spawnTransport, signal: controller.signal, timeoutMs, stdin: invocation.stdin,
        started(pid) {
          const startedAt = captureProcessStartTime(pid)
          // Never fabricate a start fingerprint. The provisional ID is local until the CLI identifies itself.
          if (startedAt) session.handle = {
            pid, startedAt, sessionId: sessionId ?? "pending:" + randomUUID(), adapter: adapter.kind, mode: "oneshot", cwd,
          }
        },
        line: line => output.line(line),
      }).then(({ exitCode, stderr, stopped }) => stopped ? failure() : output.finish(exitCode, stderr))
        .finally(() => files.dispose())
        .then(emit, reason => emit(failure(reason)))
        .then(() => { events.push(null) })
    },
  }
  return session
}
