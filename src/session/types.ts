import type { CreateSessionInput } from "../adapters/index.js"
import type { AdapterCapabilities, AgentEvent, ExogentSession, JsonValue } from "../contracts/index.js"

/** When only a persistent or one-time option exists, allow_session uses the narrower one-time grant. */
export type PermissionDecision = "allow_once" | "allow_session" | "deny"

export interface PermissionRequest extends Omit<Extract<AgentEvent, { type: "permission_request" }>, "type"> {
  adapter: string
  sessionId: string
  method: string
  /** Untrusted native request data, including the operation and any offered choices. */
  params: Readonly<Record<string, unknown>>
}

export type PermissionRequestHandler = (req: PermissionRequest) => Promise<PermissionDecision> | PermissionDecision

export type SessionRequiredCapabilities = Partial<Pick<AdapterCapabilities,
  "interactivePermission" | "midTurnSteer" | "nativeCancel" | "outputSchema" | "ephemeral">>

export interface CreateSessionOptions extends CreateSessionInput {
  requiredCapabilities?: SessionRequiredCapabilities
  clientCapabilities?: Record<string, JsonValue>
  onPermissionRequest?: PermissionRequestHandler
  signal?: AbortSignal
  /** Setup and control RPC deadline. timeoutMs bounds the entire submitted turn. */
  requestTimeoutMs?: number
}

/** Consume native turns on one iterator. Leaving the iterator also closes the session. */
export interface SessionTransport extends ExogentSession {
  /** Ends the stream and releases the process. Native cancel only interrupts the current turn. */
  close(): Promise<void>
}
