import { resolve } from "node:path"
import { Readable } from "node:stream"
import metadata from "../../package.json" with { type: "json" }
import { scopedServers, sessionEnvironment } from "../adapters/child.js"
import type { AdapterCapabilities, AgentEvent, AttachMcpServerSpec, TransientHandle, TurnInput, UsageMetrics } from "../contracts/index.js"
import { assertCapabilities, classifyCliError, UnsupportedCapabilityError } from "../core/index.js"
import { failure } from "../core/errors.js"
import { captureProcessStartTime } from "../process/index.js"
import { JsonRpc, type Params, type ServerRequest } from "./jsonrpc.js"
import type { CreateSessionOptions, PermissionDecision, PermissionRequestHandler, SessionTransport } from "./types.js"

export const clientInfo = { name: metadata.name, version: metadata.version }

export interface Protocol {
  adapter: string
  command: string
  subcommand: string
  capabilities: AdapterCapabilities
  mcpArgs?(servers: readonly AttachMcpServerSpec[]): string[]
  open(rpc: JsonRpc, config: CreateSessionOptions, ephemeral: boolean): Promise<string>
  submit(rpc: JsonRpc, turn: Turn, timeoutMs: number | undefined): Promise<void>
  notification(turn: Turn, method: string, params: Params): void
  request(turn: Turn | undefined, message: ServerRequest): Promise<Params | undefined>
  cancel(rpc: JsonRpc, turn: Turn): Promise<void> | void
  steer?(rpc: JsonRpc, turn: Turn, input: string): Promise<void>
}

export class Turn {
  readonly controller = new AbortController()
  readonly usage: UsageMetrics = {}
  readonly tools = new Map<string, string>()
  sessionId = ""
  nativeId = ""
  output = ""
  ready?: Promise<void>
  cancelling?: Promise<void>

  constructor(readonly input: TurnInput, private readonly adapter: string,
    private readonly handler: PermissionRequestHandler | undefined,
    private readonly emit: (event: AgentEvent) => void) {}

  delta(delta: string): void {
    this.output += delta
    if (delta) this.emit({ type: "output_delta", turnId: this.input.turnId, delta })
  }

  progress(message: string): void {
    this.emit({ type: "progress", turnId: this.input.turnId, message })
  }

  tool(id: string, name: string | undefined, phase: "started" | "completed" | "failed"): void {
    const toolName = name || this.tools.get(id) || "tool"
    if (phase === "started") this.tools.set(id, toolName)
    else this.tools.delete(id)
    this.emit({ type: "tool_event", turnId: this.input.turnId, toolCallId: id, toolName, phase })
  }

  async permission(message: ServerRequest, toolName: string, description: string): Promise<PermissionDecision> {
    const { signal } = this.controller
    const request = { turnId: this.input.turnId, requestId: String(message.id), toolName, description }
    if (!request.requestId) return "deny"
    this.emit({ type: "permission_request", ...request })
    if (!this.handler || signal.aborted) return "deny"

    // Release pending server requests on cancellation even if the host never answers.
    let cancel!: () => void
    const cancelled = new Promise<"deny">(resolve => { cancel = () => resolve("deny") })
    signal.addEventListener("abort", cancel, { once: true })
    try {
      const decision = await Promise.race([cancelled, this.handler({
        ...request, adapter: this.adapter, sessionId: this.sessionId,
        method: message.method, params: structuredClone(message.params),
      })])
      return !signal.aborted && (decision === "allow_once" || decision === "allow_session") ? decision : "deny"
    } catch {
      return "deny"
    } finally {
      signal.removeEventListener("abort", cancel)
    }
  }

  complete(): void {
    this.emit({
      type: "turn_completed", turnId: this.input.turnId,
      ...(this.output && { output: this.output }),
      ...(Object.keys(this.usage).length && { usage: this.usage }),
    })
  }

  fail(reason: unknown): void {
    this.emit({ type: "error", turnId: this.input.turnId, error: classifyCliError(reason) })
  }
}

export function requirements(input: CreateSessionOptions) {
  return {
    ...input.requiredCapabilities,
    ...(input.onPermissionRequest !== undefined && { interactivePermission: true }),
  }
}

export function createNativeSession(input: CreateSessionOptions, protocol: Protocol): SessionTransport {
  const { options, spawnTransport, sessionId, timeoutMs, requestTimeoutMs, signal, onPermissionRequest } = input
  const { executionMode } = options
  if (executionMode !== "session" && executionMode !== "auto") throw new UnsupportedCapabilityError(executionMode)
  const servers = scopedServers(options, !!input.isolation)
  if (sessionId !== undefined && !sessionId.trim()) throw new TypeError("Missing session ID")
  for (const value of [timeoutMs, requestTimeoutMs]) {
    if (value !== undefined && (!Number.isInteger(value) || value < 0 || value > 0x7fffffff)) {
      throw new RangeError("Invalid timeout")
    }
  }
  const { capabilities, adapter, subcommand } = protocol
  assertCapabilities(capabilities, { ...requirements(input), executionMode: "session" })
  const cwd = resolve(input.cwd)
  const profile = structuredClone(input.profile)
  const config = { ...input, cwd, profile, options: { ...options, attachMcpServers: servers },
    clientCapabilities: structuredClone(input.clientCapabilities ?? {}) }
  const command = profile.command ?? protocol.command
  if (!command) throw new TypeError("Missing CLI command")
  const args = [...profile.commandArgs ?? [], subcommand, "--stdio", ...protocol.mcpArgs?.(servers) ?? [],
    ...profile.extraArgs ?? []]
  const environment = sessionEnvironment(adapter, input, cwd)
  const events = new Readable({ objectMode: true, read() {} })
  let rpc: JsonRpc | undefined
  let opening: Promise<string> | undefined
  let ephemeral: boolean | undefined
  let active: Turn | undefined
  let deadline: NodeJS.Timeout | undefined
  let cancelDeadline: NodeJS.Timeout | undefined
  let closing: Promise<void> | undefined

  function close(reason?: unknown): Promise<void> {
    if (closing) return closing
    signal?.removeEventListener("abort", abort)
    // The transport can abort synchronously before returning the child to launch().
    closing = Promise.resolve().then(() => rpc?.close())
    active?.fail(reason)
    events.push(null)
    return closing
  }

  function failed(reason: unknown) {
    // The iterator and explicit close both await the original teardown promise.
    void close(reason).catch(() => {})
  }

  function abort() { failed(failure("process_failed")) }

  function launch(): JsonRpc {
    return new JsonRpc({ command, args, cwd, ...environment.prepare() }, spawnTransport, subcommand === "acp", {
      failed,
      notification(method, params) {
        // Ignore replay during load. Codex may send live items before the turn/start response.
        const turn = active
        if (!turn?.ready) return
        void turn.ready.then(() => {
          if (active === turn) protocol.notification(turn, method, params)
        }).catch(failed)
      },
      async request(message) {
        const turn = active
        if (!turn?.ready) return protocol.request(undefined, message)
        await turn.ready
        return protocol.request(active === turn ? turn : undefined, message)
      },
    }, requestTimeoutMs)
  }

  async function open(client: JsonRpc, temporary: boolean) {
    const pid = client.pid
    const startedAt = pid && captureProcessStartTime(pid)
    const id = await protocol.open(client, config, temporary)
    if (!id.trim() || (sessionId && id !== sessionId)) throw failure("protocol_error")
    if (pid && startedAt && !closing) session.handle = { pid, startedAt, sessionId: id, adapter, mode: "session", cwd }
    return id
  }

  const session: SessionTransport & { handle?: TransientHandle } = {
    capabilities,
    async *[Symbol.asyncIterator]() {
      try {
        yield* events
      } finally {
        await close()
      }
    },
    close: () => close(),
    async sendTurn(inputTurn) {
      if (closing) throw new Error("Session is closed")
      if (active) throw new Error("A turn is already active")
      if (!inputTurn.turnId) throw new TypeError("Missing turn ID")
      const effort = inputTurn.effort ?? profile.effort ?? config.effort
      const temporary = inputTurn.ephemeral ?? ephemeral ?? profile.ephemeral ?? false
      if (ephemeral !== undefined && temporary !== ephemeral) throw new UnsupportedCapabilityError("ephemeral")
      const submission = { ...structuredClone(inputTurn), ...(effort !== undefined && { effort }), ephemeral: temporary }
      assertCapabilities(capabilities, submission)
      const turn = active = new Turn(submission, adapter, onPermissionRequest, event => {
        if (turn !== active) return
        if (event.type === "turn_completed" || event.type === "error") {
          active = undefined
          clearTimeout(deadline)
          clearTimeout(cancelDeadline)
          turn.controller.abort()
        }
        events.push(event)
        if (event.type === "error" && event.error.code === "protocol_error") failed(event.error)
      })
      events.push({ type: "turn_started", turnId: submission.turnId })
      if (timeoutMs !== undefined) deadline = setTimeout(abort, timeoutMs)
      try {
        rpc ??= launch()
        if (closing) return closing
        ephemeral ??= temporary
        opening ??= open(rpc, temporary)
        turn.sessionId = await opening
        if (turn !== active) return
        turn.ready = protocol.submit(rpc, turn, timeoutMs)
        await turn.ready
      } catch (reason) {
        failed(reason)
      }
    },
    async cancel() {
      const turn = active
      if (!turn) return
      turn.controller.abort()
      if (!turn.ready || !rpc) return turn.fail(failure("process_failed"))
      const client = rpc
      turn.cancelling ??= turn.ready.then(async () => {
        if (active !== turn) return
        // A cancel acknowledgement alone does not guarantee that a terminal event will arrive.
        cancelDeadline = setTimeout(() => failed(failure("protocol_error")), client.requestTimeoutMs)
        await protocol.cancel(client, turn)
      }).catch(reason => {
        if (active === turn) failed(reason)
      })
      await turn.cancelling
    },
  }
  const steer = protocol.steer
  if (steer) session.steer = async text => {
    const turn = active
    if (!turn?.ready || !rpc) throw new Error("No active turn")
    try {
      await turn.ready
      if (active !== turn || turn.controller.signal.aborted) throw failure("session_gone")
      await steer(rpc, turn, text)
    } catch (reason) {
      throw classifyCliError(reason)
    }
  }
  if (signal?.aborted) abort()
  else signal?.addEventListener("abort", abort, { once: true })
  return session
}
