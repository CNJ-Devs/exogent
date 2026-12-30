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

export type SessionProtocol = "oneshot" | "acp-v1" | "codex-app-server" | "claude-stream-json"

export interface SessionLaunchSpec {
  command: string
  args?: readonly string[]
  env?: Readonly<Record<string, string>>
}

export interface SessionRoute {
  readonly agentId: string
  readonly transport: SessionProtocol
  readonly source: "profile" | "launch" | "acpBridge"
}

/** Persist with the native ID. The scope fingerprint avoids serializing credentials in the binding. */
export interface SessionBinding extends SessionRoute {
  readonly sessionId: string
  readonly scope: string
}

export interface CreateSessionOptions extends CreateSessionInput {
  transport?: SessionProtocol
  /** Complete ACP entrypoint, or a native command override when its protocol is explicit. */
  launch?: SessionLaunchSpec
  /** Supplying a bridge authorizes that specific ACP launch for this agent. */
  acpBridge?: SessionLaunchSpec
  /** Stable caller identity for accounts or auth state outside the supplied configuration. */
  profileId?: string
  /** Bare sessionId relies on the caller's original mode and profile. Persist the binding to pin an auto route. */
  resume?: SessionBinding
  /** Return false only for known preflight unavailability. Errors are terminal. */
  isTransportAvailable?: (route: SessionRoute) => boolean
  requiredCapabilities?: SessionRequiredCapabilities
  clientCapabilities?: Record<string, JsonValue>
  onPermissionRequest?: PermissionRequestHandler
  signal?: AbortSignal
  /** Setup and control RPC deadline. timeoutMs bounds the entire submitted turn. */
  requestTimeoutMs?: number
}

/** Consume native turns on one iterator. Leaving the iterator also closes the session. */
export interface SessionTransport extends ExogentSession {
  readonly route?: SessionRoute
  /** Available when the agent confirms a native session ID, independently of process observation. */
  readonly binding?: SessionBinding | undefined
  /** Ends the stream and releases the process. Native cancel only interrupts the current turn. */
  close(): Promise<void>
}
