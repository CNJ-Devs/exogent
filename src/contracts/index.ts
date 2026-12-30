export const executionModes = ["oneshot", "session", "auto"] as const
export type ExecutionMode = typeof executionModes[number]

export const trustProfiles = ["host-workspace", "external-sandbox", "isolated-app"] as const
export type TrustProfile = typeof trustProfiles[number]

export interface AdapterCapabilities {
  oneshot: boolean
  session: boolean
  midTurnSteer: boolean
  interactivePermission: boolean
  nativeCancel: boolean
  outputSchema: boolean
  ephemeral: boolean
  supportedEfforts: readonly string[]
}

export interface SessionIdentity {
  readonly agent: string
  readonly transport: string
  readonly nativeSessionId: string
}

export interface ProcessIdentity {
  pid: number
  /** Opaque OS start fingerprint. Wall-clock submission time cannot identify a process. */
  startedAt: string
}

/** Legacy combined handle. Its sessionId can be provisional until the agent identifies itself. */
export interface TransientHandle extends ProcessIdentity {
  sessionId: string
  adapter: string
  mode: Exclude<ExecutionMode, "auto">
  cwd: string
}

export type AttachMcpServerSpec =
  | { name: string; type: "stdio"; command: string; args?: readonly string[]; env?: Record<string, string> }
  | { name: string; type: "http"; url: string; headers?: Record<string, string> }

export interface SessionOptions {
  executionMode: ExecutionMode
  trustProfile: TrustProfile
  attachMcpServers?: readonly AttachMcpServerSpec[]
}

export type JsonValue = null | boolean | number | string | readonly JsonValue[] | { [key: string]: JsonValue }

export interface TurnInput {
  turnId: string
  prompt: string
  effort?: string
  outputSchema?: Record<string, JsonValue>
  ephemeral?: boolean
}

export const exogentErrorCodes = [
  "needs_auth", "quota_exhausted", "session_gone", "permission_denied", "model_unsupported",
  "context_overflow", "transient_network", "unsupported_capability", "process_failed", "protocol_error", "cancelled",
] as const
export type ExogentErrorCode = typeof exogentErrorCodes[number]

export interface ExogentError {
  code: ExogentErrorCode
  message: string
  retryable: boolean
}

/** Omit unreported measurements. A reported zero is meaningful. */
export interface UsageMetrics {
  inputTokens?: number
  cachedInputTokens?: number
  outputTokens?: number
  reasoningTokens?: number
  durationMs?: number
  ttftMs?: number
}

export interface TurnCompletedEvent {
  type: "turn_completed"
  turnId: string
  output?: string
  usage?: UsageMetrics
}

export type AgentEvent =
  | { type: "turn_started"; turnId: string }
  | { type: "output_delta"; turnId: string; delta: string }
  | {
      type: "tool_event"
      turnId: string
      toolCallId: string
      toolName: string
      phase: "started" | "completed" | "failed"
      detail?: string
    }
  | { type: "permission_request"; turnId: string; requestId: string; toolName: string; description: string }
  | { type: "progress"; turnId: string; message: string }
  | TurnCompletedEvent
  | { type: "error"; turnId: string; error: ExogentError }

export interface SessionDescriptor {
  readonly capabilities: AdapterCapabilities
  /** A resumable native ID remains available even when the OS cannot fingerprint the process. */
  readonly identity?: SessionIdentity | undefined
  readonly process?: ProcessIdentity | undefined
  readonly handle?: TransientHandle
}

export interface ExogentSession extends SessionDescriptor, AsyncIterable<AgentEvent> {
  /** Resolves on submission. Turn outcomes arrive through the event stream. */
  sendTurn(turn: TurnInput): Promise<void>
  cancel(): Promise<void>
  steer?(input: string): Promise<void>
}

export const schemaUrls = {
  session: new URL("../../schemas/session.schema.json", import.meta.url),
  sessionOptions: new URL("../../schemas/session-options.schema.json", import.meta.url),
  turn: new URL("../../schemas/turn.schema.json", import.meta.url),
  agentEvent: new URL("../../schemas/agent-event.schema.json", import.meta.url),
} as const
