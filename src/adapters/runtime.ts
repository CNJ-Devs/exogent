import { randomUUID } from "node:crypto"
import { accessSync, constants, statSync } from "node:fs"
import { resolve } from "node:path"
import { Readable } from "node:stream"
import type { AgentEvent, ExogentSession, ProcessIdentity, SessionIdentity, TransientHandle, TurnInput } from "../contracts/index.js"
import { assertCapabilities, classifyCliError, resolveFlag, UnsupportedCapabilityError } from "../core/index.js"
import { captureProcessStartTime } from "../process/index.js"
import { runCli, scopedServers, sessionEnvironment } from "./child.js"
import { InvocationFiles } from "./files.js"
import { splitArgs } from "./flags.js"
import { TurnOutput } from "./output.js"
import { mergeProbeEnv } from "./probe.js"
import type { CreateSessionInput, OneshotCliAdapter, PreflightInput, PreflightResult } from "./types.js"

export function preflightWorkspace(adapter: OneshotCliAdapter, input: PreflightInput): PreflightResult {
  let cwd: string
  try {
    cwd = input.cwd && resolve(input.cwd)
    if (!cwd || !statSync(cwd, { throwIfNoEntry: false })?.isDirectory()) return invalidCwd()
    accessSync(cwd, constants.X_OK)
  } catch (reason) {
    const code = (reason as NodeJS.ErrnoException).code
    if (code !== "EACCES" && code !== "EPERM") return invalidCwd()
    return { ok: false, error: { code: "permission_denied", message: "Choose an accessible working directory.", retryable: false } }
  }
  return adapter.preflight?.({ cwd, profile: input.profile ?? {} }) ?? { ok: true }
}

function invalidCwd(): PreflightResult {
  return { ok: false, error: { code: "process_failed", message: "Set cwd to an existing directory.", retryable: false } }
}

/** One submission and one finite event stream. Continue with identity.nativeSessionId in a new invocation. */
export function createOneshotSession(adapter: OneshotCliAdapter, input: CreateSessionInput): ExogentSession {
  const { options, spawnTransport, sessionId, timeoutMs } = input
  const { executionMode } = options
  if (executionMode !== "oneshot" && executionMode !== "auto") throw new UnsupportedCapabilityError(executionMode)
  const profile = structuredClone(input.profile)
  const model = profile.model ?? input.model
  const sandbox = profile.sandbox ?? input.sandbox ?? "workspace-write"
  const defaultEffort = input.effort
  if (sessionId !== undefined && !sessionId.trim()) throw new TypeError("Missing session ID")
  const mcpServers = scopedServers(options, !!adapter.supportsMcp)
  if (timeoutMs !== undefined && (!Number.isInteger(timeoutMs) || timeoutMs < 0 || timeoutMs > 0x7fffffff)) {
    throw new RangeError("Invalid timeoutMs")
  }
  if (profile.command === "" || (profile.command === undefined && !adapter.command && !adapter.resolveCommand)) {
    throw new TypeError("Missing CLI command")
  }
  const cwd = resolve(input.cwd)
  const environment = sessionEnvironment(adapter.kind, input, cwd)
  const commandEnv = mergeProbeEnv(process.env, environment.env, environment.clearEnv)
  // Never probe the host PATH to rewrite the command when a custom spawnTransport owns execution.
  const command = profile.command
    ?? (spawnTransport ? adapter.command : adapter.resolveCommand?.(profile, commandEnv) ?? adapter.command)
  if (!command) throw new TypeError("Missing CLI command")
  const capabilities = adapter.capabilitiesFor?.(profile, sessionId, {
    cwd, probeEnv: commandEnv, skipCliProbe: spawnTransport !== undefined,
  }) ?? adapter.capabilities
  assertCapabilities(capabilities, { executionMode: "oneshot" })
  const controller = new AbortController()
  const events = new Readable({ objectMode: true, read() {} })
  const emit = (event: AgentEvent) => { events.push(event) }
  let done: Promise<void> | undefined

  const session: ExogentSession & { handle?: TransientHandle; identity?: SessionIdentity; process?: ProcessIdentity } = {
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

      const env = environment.prepare()
      const probeEnv = mergeProbeEnv(process.env, env.envOverrides, environment.clearEnv)
      const files = new InvocationFiles(environment.profileDir)
      let invocation
      try {
        invocation = adapter.buildInvocation({
          profile, cwd, sessionId, turn, model, sandbox, effort, ephemeral, mcpServers, writeJson: files.writeJson,
          isolated: environment.profileDir !== undefined,
          probeEnv,
          skipCliProbe: spawnTransport !== undefined,
        })
      } catch (error) {
        files.dispose()
        throw error
      }
      const { turnId } = turn
      const args = [...profile.commandArgs ?? [], ...invocation.args]
      // Raw profile switches can disable persistence even when no typed option was supplied.
      const temporaryFlag = adapter.kind === "claude" ? "--no-session-persistence"
        : adapter.kind === "codex" ? "--ephemeral" : undefined
      const temporary = ephemeral || (temporaryFlag && splitArgs(args)[0].includes(temporaryFlag))
      function identify(id: string) {
        if (session.handle) session.handle.sessionId = id
        if (!temporary && id.trim() && !id.startsWith("pending:")) {
          session.identity = Object.freeze({ agent: adapter.kind, transport: "oneshot", nativeSessionId: id })
        }
      }
      const output = new TurnOutput(adapter, turnId, emit, identify, input.onQuotaObservation)
      const failure = (reason?: unknown): AgentEvent => ({ type: "error", turnId, error: classifyCliError(reason) })
      emit({ type: "turn_started", turnId })
      done = runCli({ command, args, cwd, ...env }, {
        transport: spawnTransport, signal: controller.signal, timeoutMs, stdin: invocation.stdin,
        started(pid) {
          const startedAt = captureProcessStartTime(pid)
          // Never fabricate a start fingerprint. The provisional ID is local until the CLI identifies itself.
          if (startedAt) {
            session.process = Object.freeze({ pid, startedAt })
            session.handle = {
              ...session.process, sessionId: sessionId ?? "pending:" + randomUUID(), adapter: adapter.kind, mode: "oneshot", cwd,
            }
          }
        },
        line: line => output.line(line),
      }).then(({ exitCode, stderr, stopped }) => stopped ? failure() : output.finish(exitCode, stderr))
        .finally(() => files.dispose())
        .then(event => {
          if (event.type === "turn_completed" && sessionId && !temporary && !session.identity) identify(sessionId)
          emit(event)
        }, reason => emit(failure(reason)))
        .then(() => { events.push(null) })
    },
  }
  return session
}
