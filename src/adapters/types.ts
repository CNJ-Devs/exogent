import type { AdapterCapabilities, AttachMcpServerSpec, SessionOptions, TurnInput, UsageMetrics } from "../contracts/index.js"
import type { SpawnSpec, SpawnTransport } from "../process/index.js"
import type { SingletonFlag } from "../core/index.js"

export type SandboxMode = "read-only" | "workspace-write" | "danger-full-access"

export interface AdapterProfile {
  command?: string
  /** Fixed launcher arguments, also passed to probes (e.g. a script hosted by Node). */
  commandArgs?: readonly string[]
  extraArgs?: readonly string[]
  env?: SpawnSpec["envOverrides"]
  model?: string
  effort?: string
  ephemeral?: boolean
  sandbox?: SandboxMode
  /** Select print for agy releases with a top-level -p and no chat subcommand. */
  antigravityCommand?: "chat" | "print"
  /** Custom CLI argv templates. The prompt goes to stdin when omitted from argv. */
  runArgs?: readonly string[]
  resumeArgs?: readonly string[]
  /** Custom template options only. Repeatable arguments are preserved by default. */
  singletonFlags?: readonly SingletonFlag[]
  supportedEfforts?: readonly string[]
  healthcheckArgs?: readonly string[]
}

export interface HealthCheckResult {
  status: "ready" | "needs_auth" | "unavailable"
  available: boolean
  version?: string
  message?: string
  quotaSummary?: string
}

export interface CreateSessionInput {
  profile: AdapterProfile
  cwd: string
  options: SessionOptions
  spawnTransport?: SpawnTransport
  envOverrides?: SpawnSpec["envOverrides"]
  /** Host defaults apply only when the turn and profile omit the setting. */
  sandbox?: SandboxMode
  model?: string
  effort?: string
  sessionId?: string
  timeoutMs?: number
}

export interface InvocationContext {
  profile: AdapterProfile
  cwd: string
  turn: TurnInput
  sessionId: string | undefined
  model: string | undefined
  effort: string | undefined
  ephemeral: boolean
  sandbox: SandboxMode
  mcpServers: readonly AttachMcpServerSpec[]
  writeJson(name: "schema" | "mcp", value: unknown): string
}

export interface CliInvocation {
  args: readonly string[]
  stdin?: string
}

export interface CliEventSink {
  delta(text: string): void
  /** A native answer part on protocols without a separate completion envelope. */
  resultPart(text: string): void
  /** A full message may repeat text already streamed for the same item. */
  message(text: string, id?: string): void
  progress(message: string): void
  fail(diagnostic: unknown): void
  tool(id: string, name: string, phase: "started" | "completed" | "failed"): void
  addUsage(usage: UsageMetrics): void
}

export interface OneshotCliAdapter {
  readonly kind: string
  readonly command: string
  readonly capabilities: AdapterCapabilities
  readonly supportsMcp?: boolean
  readonly acceptsPlainText?: boolean
  capabilitiesFor?(profile: AdapterProfile, sessionId?: string): AdapterCapabilities
  buildInvocation(context: InvocationContext): CliInvocation
  /** A retry notification can be superseded by a definitive turn outcome. */
  isReconnectNotice?(record: Record<string, unknown>): boolean
  /** Return true for intermediate records. The driver verifies terminal envelopes. */
  readEvent?(record: Record<string, unknown>, sink: CliEventSink): boolean
  checkHealth(profile: AdapterProfile): Promise<HealthCheckResult>
}
