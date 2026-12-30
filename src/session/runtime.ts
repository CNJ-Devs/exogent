import { statSync } from "node:fs"
import { Readable } from "node:stream"
import metadata from "../../package.json" with { type: "json" }
import type { AdapterCapabilities, AgentEvent, AttachMcpServerSpec, ProcessIdentity, TransientHandle, TurnInput, UsageMetrics } from "../contracts/index.js"
import { assertCapabilities, classifyCliError, UnsupportedCapabilityError } from "../core/index.js"
import { failure, isObject } from "../core/errors.js"
import { captureProcessStartTime, type SpawnSpec } from "../process/index.js"
import { claude, ClaudeStream } from "./claude-stream.js"
import { RpcProcess, type Connect, type Params, type Rpc, type ServerRequest } from "./jsonrpc.js"
import type {
  CreateSessionOptions, PermissionDecision, PermissionRequestHandler, SessionBinding,
  SessionRoute, SessionTransport,
} from "./types.js"

export const clientInfo = { name: metadata.name, version: metadata.version }

export interface Protocol {
  transport: "acp-v1" | "codex-app-server"
  capabilities: AdapterCapabilities
  connect?: Connect
  mcpArgs?(servers: readonly AttachMcpServerSpec[]): string[]
  initialize(rpc: Rpc, config: CreateSessionOptions): Promise<void>
  open(rpc: Rpc, config: CreateSessionOptions, ephemeral: boolean): Promise<string>
  submit(rpc: Rpc, turn: Turn, timeoutMs: number | undefined): Promise<void>
  notification(turn: Turn, method: string, params: Params): void
  request(turn: Turn | undefined, message: ServerRequest): Promise<Params | undefined>
  cancel(rpc: Rpc, turn: Turn): Promise<void> | void
  steer?(rpc: Rpc, turn: Turn, input: string): Promise<void>
}

export class HandshakeCapabilityError extends UnsupportedCapabilityError {}

export interface NativeCandidate {
  route: SessionRoute
  protocol: Protocol | typeof claude
  prepare(): SpawnSpec
  scope: string
}

interface NativeClient {
  readonly pid: number | undefined
  readonly requestTimeoutMs: number
  initialize(): Promise<void>
  open?(temporary: boolean): Promise<string>
  submit(turn: Turn): Promise<void>
  cancel(turn: Turn): Promise<void> | void
  steer?(turn: Turn, text: string): Promise<void>
  close(): Promise<void>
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
    readonly emit: (event: AgentEvent) => void) {}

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

  async permission(message: ServerRequest, toolName: string, description: string,
    signal: AbortSignal = this.controller.signal): Promise<PermissionDecision> {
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

export function createNativeSession(input: CreateSessionOptions, first: NativeCandidate,
  next?: () => NativeCandidate | undefined): SessionTransport {
  const { options, spawnTransport, sessionId, timeoutMs, requestTimeoutMs, signal, onPermissionRequest } = input
  const { executionMode } = options
  if (executionMode !== "session" && executionMode !== "auto") throw new UnsupportedCapabilityError(executionMode)
  if (sessionId !== undefined && !sessionId.trim()) throw new TypeError("Missing session ID")
  for (const value of [timeoutMs, requestTimeoutMs]) {
    if (value !== undefined && (!Number.isInteger(value) || value < 0 || value > 0x7fffffff)) {
      throw new RangeError("Invalid timeout")
    }
  }
  const adapter = first.route.agentId
  const { cwd, profile } = input
  const config = { ...input, clientCapabilities: input.clientCapabilities ?? {} }
  let current = first
  let binding: SessionBinding | undefined

  const events = new Readable({ objectMode: true, read() {} })
  let client: NativeClient | undefined
  let processIdentity: ProcessIdentity | undefined
  let opening: Promise<void> | undefined
  let ephemeral: boolean | undefined
  let active: Turn | undefined
  let deadline: NodeJS.Timeout | undefined
  let cancelDeadline: NodeJS.Timeout | undefined
  let closing: Promise<void> | undefined

  function close(reason?: unknown): Promise<void> {
    if (closing) return closing
    signal?.removeEventListener("abort", abort)
    // The transport can abort synchronously before returning the child to the runtime.
    closing = Promise.resolve().then(() => client?.close())
    const interrupted = current.protocol.transport === claude.transport && active?.cancelling
    active?.fail(reason ?? (interrupted ? failure("cancelled") : undefined))
    events.push(null)
    return closing
  }

  function failed(reason: unknown) {
    // The iterator and explicit close both await the original teardown promise.
    void close(reason).catch(() => {})
  }

  function abort() { failed(failure("process_failed")) }

  function identify(id: string) {
    if (!id.trim() || (sessionId && id !== sessionId) || (binding && id !== binding.sessionId)) {
      throw failure("protocol_error")
    }
    if (closing) return
    if (active) active.sessionId = id
    binding ??= Object.freeze({ ...current.route, scope: current.scope, sessionId: id })
    if (processIdentity) session.handle ??= { ...processIdentity, sessionId: id, adapter, mode: "session", cwd }
  }

  function connectRpc(spec: SpawnSpec, protocol: Protocol, onFailure: (reason: unknown) => void): NativeClient {
    const rpc = new RpcProcess(spec, spawnTransport, protocol.connect, {
      failed: onFailure,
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
    return {
      pid: rpc.pid, requestTimeoutMs: rpc.requestTimeoutMs,
      initialize: () => protocol.initialize(rpc.client, config),
      open: temporary => protocol.open(rpc.client, config, temporary),
      submit: turn => protocol.submit(rpc.client, turn, timeoutMs),
      cancel: turn => protocol.cancel(rpc.client, turn),
      ...(protocol.steer && { steer: (turn, text) => protocol.steer!(rpc.client, turn, text) }),
      close: () => rpc.close(),
    }
  }

  function initialize(spec: SpawnSpec) {
    const { protocol } = current
    let initializing = true
    return new Promise<void>((resolve, reject) => {
      function onFailure(reason: unknown) {
        if (initializing) reject(reason)
        else failed(reason)
      }
      client = protocol.transport === claude.transport
        ? new ClaudeStream(spec, config, identify, onFailure)
        : connectRpc(spec, protocol, onFailure)
      if (closing) return reject(failure("process_failed"))
      const { pid } = client
      const startedAt = pid && captureProcessStartTime(pid)
      processIdentity = pid && startedAt ? Object.freeze({ pid, startedAt }) : undefined
      client.initialize().then(resolve, reject)
    }).finally(() => { initializing = false })
  }

  async function open(temporary: boolean) {
    for (;;) {
      const spec = current.prepare()
      try {
        await initialize(spec)
        break
      } catch (reason) {
        // Filesystem errors inside an isolation wrapper and missing working directories are terminal.
        const missing = !client?.pid && isObject(reason) && reason.code === "ENOENT"
          && reason.syscall === "spawn " + spec.command && reason.path === spec.command
          && statSync(spec.cwd, { throwIfNoEntry: false })?.isDirectory()
        if (closing || !active || (!missing && !(reason instanceof HandshakeCapabilityError))) throw reason
        await client?.close()
        client = undefined
        processIdentity = undefined
        if (closing || !active) throw reason
        const fallback = next?.()
        if (!fallback) {
          if (missing && adapter === "claude") throw new UnsupportedCapabilityError(current.route.transport)
          throw reason
        }
        assertCapabilities(fallback.protocol.capabilities, active.input)
        current = fallback
      }
    }
    // A create/resume request or first Claude user frame commits the route even if its reply never arrives.
    if (closing || !client) throw failure("process_failed")
    if (client.open) identify(await client.open(temporary))
  }

  const session: SessionTransport & { handle?: TransientHandle } = {
    get capabilities() { return current.protocol.capabilities },
    get route() { return current.route },
    get binding() { return binding },
    get process() { return processIdentity },
    get identity() {
      if (binding && !ephemeral) return { agent: adapter, transport: binding.transport, nativeSessionId: binding.sessionId }
    },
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
      assertCapabilities(current.protocol.capabilities, submission)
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
        ephemeral ??= temporary
        opening ??= open(temporary)
        await opening
        if (turn !== active || !client) return
        turn.sessionId = binding?.sessionId ?? ""
        assertCapabilities(current.protocol.capabilities, submission)
        turn.ready = client.submit(turn)
        await turn.ready
      } catch (reason) {
        failed(reason)
      }
    },
    async cancel() {
      const turn = active
      if (!turn) return
      turn.controller.abort()
      if (!turn.ready || !client) {
        return turn.fail(failure(current.protocol.transport === claude.transport ? "cancelled" : "process_failed"))
      }
      const connection = client
      turn.cancelling ??= turn.ready.then(async () => {
        if (active !== turn) return
        // A cancel acknowledgement alone does not guarantee that a terminal event will arrive.
        cancelDeadline = setTimeout(() => failed(failure("protocol_error")), connection.requestTimeoutMs)
        await connection.cancel(turn)
      }).catch(reason => {
        if (active === turn) failed(reason)
      })
      await turn.cancelling
    },
  }
  async function steerTurn(text: string) {
    const turn = active
    const connection = client
    if (!turn?.ready || !connection?.steer) throw new Error("No active turn")
    try {
      await turn.ready
      if (active !== turn || turn.controller.signal.aborted) throw failure("session_gone")
      await connection.steer(turn, text)
    } catch (reason) {
      throw classifyCliError(reason)
    }
  }
  Object.defineProperty(session, "steer", { get: () => current.protocol.capabilities.midTurnSteer ? steerTurn : undefined })
  if (signal?.aborted) abort()
  else signal?.addEventListener("abort", abort, { once: true })
  return session
}
