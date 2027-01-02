import type { AdapterCapabilities, AttachMcpServerSpec, ExogentError, SessionOptions, TurnInput, UsageMetrics } from "../contracts/index.js"
import type { SpawnSpec, SpawnTransport } from "../process/index.js"
import type { SingletonFlag } from "../core/index.js"
import type { IsolatedAppConfig } from "../isolation/types.js"

export type SandboxMode = "read-only" | "workspace-write" | "danger-full-access"

export interface AdapterProfile {
  command?: string
  /** Fixed launcher arguments, also passed to probes (e.g. a script hosted by Node). */
  commandArgs?: readonly string[]
  extraArgs?: readonly string[]
  /** Explicit overrides, also applied inside isolated profiles. */
  env?: SpawnSpec["envOverrides"]
  model?: string
  effort?: string
  ephemeral?: boolean
  sandbox?: SandboxMode
  /** Claude, Cursor and Antigravity print mode. Omit for streaming output. */
  outputFormat?: "json" | "stream-json"
  /** Select print for agy releases with a top-level -p and no chat subcommand. */
  antigravityCommand?: "chat" | "print"
  /** Custom CLI argv templates. The prompt goes to stdin when omitted from argv. */
  runArgs?: readonly string[]
  resumeArgs?: readonly string[]
  /** Custom template options only. Repeatable arguments are preserved by default. */
  singletonFlags?: readonly SingletonFlag[]
  supportedEfforts?: readonly string[]
  healthcheckArgs?: readonly string[]
  signInArgs?: readonly string[]
}

export interface LaunchOptions {
  isolation?: IsolatedAppConfig
  envOverrides?: SpawnSpec["envOverrides"]
  spawnTransport?: SpawnTransport
}

export interface DiscoveredModel {
  id: string
  label?: string
  provider?: string
  default?: boolean
  efforts?: readonly string[]
}

export interface ListModelsOptions extends LaunchOptions {
  timeoutMs?: number
}

export interface ListModelsResult {
  supported: boolean
  models: readonly DiscoveredModel[]
  reason?: string
}

export type QuotaProbeStatus = "ok" | "needs_auth" | "unavailable" | "unsupported" | "error"

export type QuotaProbeKind = "quota" | "plan_only" | "usage_stats" | "unsupported"

export type QuotaObservationStatus = "ok" | "warning" | "limited"

export type QuotaObservationSource = "claude_rate_limit_event" | "cursor_3p_limit" | (string & {})

export interface QuotaObservationOptions {
  observedAt?: string
}

export interface QuotaWindow {
  id: string
  label: string
  group?: string
  window?: string
  usedPercent?: number
  remainingPercent?: number
  resetsAt?: string
}

export interface QuotaObservation {
  provider: string
  source: QuotaObservationSource
  observedAt: string
  status?: QuotaObservationStatus
  windows: readonly QuotaWindow[]
  pool?: string
  model?: string
  limited?: boolean
  resetsAt?: string
  note?: string
}

export interface QuotaCredits {
  hasCredits: boolean
  unlimited: boolean
  balance?: string
}

export interface QuotaUsageTokens {
  input: number
  output: number
  reasoning?: number
  cacheRead?: number
  cacheWrite?: number
  total: number
}

export interface QuotaUsageModel {
  id: string
  provider?: string
  variant?: string
  steps?: number
  costUsd?: number
  tokens?: QuotaUsageTokens
}

export interface QuotaUsageStats {
  periodDays?: number
  from?: string
  to?: string
  sessions?: number
  prompts?: number
  steps?: number
  activeDays?: number
  costUsd?: number
  tokens?: QuotaUsageTokens
  models?: readonly QuotaUsageModel[]
}

export interface QuotaProbeOptions extends LaunchOptions {
  timeoutMs?: number
  signal?: AbortSignal
  /** Window in days for usage-statistics providers (defaults to 7). */
  days?: number
  /** Effective environment override for non-isolated probes. */
  probeEnv?: NodeJS.ProcessEnv
  /** Optional CLI help snapshot override (skips live help probing when provided). */
  cliHelp?: string
  /** Skip host-side CLI help probing (e.g. when launches run via a custom spawnTransport). */
  skipCliProbe?: boolean
}

export interface QuotaProbeResult {
  adapter: string
  status: QuotaProbeStatus
  kind: QuotaProbeKind
  checkedAt: string
  plan?: string
  exhausted?: boolean
  windows: readonly QuotaWindow[]
  credits?: QuotaCredits
  usageStats?: QuotaUsageStats
  note?: string
  error?: string
}

export interface HealthProbeObservation {
  phase: "version" | "auth" | "models"
  exitCode: number | null
  stopped: boolean
  stdout: string
  stderr: string
  payload?: Record<string, unknown>
}

export interface HealthCheckOptions extends LaunchOptions {
  /** Sensitive, unredacted diagnostics. Each stream retains its last 64 Ki UTF-16 code units. */
  onProbe?(observation: HealthProbeObservation): void
}

export interface HealthCheckResult {
  status: "ready" | "needs_auth" | "unavailable"
  available: boolean
  version?: string
  message?: string
  quotaSummary?: string
}

export interface PreflightInput {
  cwd: string
  profile?: AdapterProfile
}

export type PreflightResult = { ok: true } | { ok: false; error: ExogentError }

export interface CreateSessionInput extends LaunchOptions {
  profile: AdapterProfile
  cwd: string
  options: SessionOptions
  /** Host defaults apply only when the turn and profile omit the setting. */
  sandbox?: SandboxMode
  model?: string
  effort?: string
  sessionId?: string
  timeoutMs?: number
  /** Passive, non-sensitive rate-limit and quota-cap telemetry observed during execution. */
  onQuotaObservation?(observation: QuotaObservation): void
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
  isolated?: boolean
  mcpServers: readonly AttachMcpServerSpec[]
  writeJson(name: "schema" | "mcp", value: unknown): string
  /** Optional CLI help text override (skips live help probing when provided). */
  cliHelp?: string | undefined
  /** Effective launch environment for live capability probes. */
  probeEnv?: NodeJS.ProcessEnv | undefined
  /** Skip host-side capability probing (e.g. when launches run via a custom spawnTransport). */
  skipCliProbe?: boolean | undefined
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
  quotaObservation?(observation: QuotaObservation): void
}

export interface CapabilitiesContext {
  cwd?: string | undefined
  probeEnv?: NodeJS.ProcessEnv | undefined
  skipCliProbe?: boolean | undefined
  cliHelp?: string | undefined
}

export interface OneshotCliAdapter {
  readonly kind: string
  readonly command: string
  readonly capabilities: AdapterCapabilities
  readonly supportsMcp?: boolean
  readonly acceptsPlainText?: boolean
  /** Resolve the effective executable name or path when profile.command is omitted. */
  resolveCommand?(profile: AdapterProfile, env?: NodeJS.ProcessEnv): string
  /** Additional local checks after cwd validation. Never launch a process or change caller options. */
  preflight?(input: PreflightInput): PreflightResult
  capabilitiesFor?(profile: AdapterProfile, sessionId?: string, context?: CapabilitiesContext): AdapterCapabilities
  buildInvocation(context: InvocationContext): CliInvocation
  /** A retry notification can be superseded by a definitive turn outcome. */
  isReconnectNotice?(record: Record<string, unknown>): boolean
  /** Return true for intermediate records. The driver verifies terminal envelopes. */
  readEvent?(record: Record<string, unknown>, sink: CliEventSink): boolean
  /** Parse a passive, non-sensitive quota or rate-limit observation from an official record or diagnostic. */
  parseQuotaObservation?(input: unknown, options?: QuotaObservationOptions): QuotaObservation | undefined
  checkHealth(profile: AdapterProfile, options?: HealthCheckOptions): Promise<HealthCheckResult>
  listModels?(profile: AdapterProfile, options?: ListModelsOptions): Promise<ListModelsResult>
  probeQuota?(profile: AdapterProfile, options?: QuotaProbeOptions): Promise<QuotaProbeResult>
}
