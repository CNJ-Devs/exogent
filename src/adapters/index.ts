import { antigravityAdapter } from "./antigravity.js"
import { claudeAdapter, parseClaudeRateLimitEvent } from "./claude.js"
import { codexAdapter } from "./codex.js"
import { cursorAdapter, parseCursorQuotaLimitObservation } from "./cursor.js"
import { customAdapter } from "./custom.js"
import { opencodeAdapter } from "./opencode.js"
import { quotaUnsupported, validateQuotaOptions } from "./quota.js"
import { preflightWorkspace } from "./runtime.js"
import type {
  AdapterProfile, ListModelsOptions, ListModelsResult, OneshotCliAdapter,
  PreflightInput, PreflightResult, QuotaObservation, QuotaObservationOptions,
  QuotaProbeOptions, QuotaProbeResult,
} from "./types.js"

export * from "./types.js"
export { extractUsage, readUsage } from "./usage.js"
export { composeFlags, flagValue, parseCliEnvelope, parseCliEnvelopes } from "../core/index.js"
export { createOneshotSession } from "./runtime.js"
export {
  clearCliHelpCache, probeCliHelpAsync, probeCliHelpOutcomeAsync, probeCliHelpOutcomeSync, probeCliHelpSync,
  resolveExecutablePath, stripAnsi, stripZeroWidth,
  type ProbeCliHelpAsyncOptions, type ProbeCliHelpAsyncOutcome, type ProbeCliHelpOptions,
  type ProbeCliHelpOutcome, type ProbeCliHelpResult,
} from "./probe.js"
export {
  antigravityAdapter, claudeAdapter, codexAdapter, cursorAdapter, customAdapter, opencodeAdapter,
  parseClaudeRateLimitEvent, parseCursorQuotaLimitObservation,
}

const builtins = [codexAdapter, antigravityAdapter, claudeAdapter, opencodeAdapter, cursorAdapter, customAdapter]

export function getBuiltinAdapter(kind: string): OneshotCliAdapter {
  const adapter = builtins.find(candidate => candidate.kind === kind)
  if (!adapter) throw new RangeError("Unknown adapter: " + kind)
  return adapter
}

/** Check the local workspace before dispatch. Session creation and CLI health probes remain independent. */
export function preflight(adapterOrKind: OneshotCliAdapter | string, input: PreflightInput): PreflightResult {
  const adapter = typeof adapterOrKind === "string" ? getBuiltinAdapter(adapterOrKind) : adapterOrKind
  return preflightWorkspace(adapter, input)
}

/** Query dynamic model availability from an adapter CLI without fabricating static catalogs. */
export async function listModels(
  adapterOrKind: OneshotCliAdapter | string,
  profile: AdapterProfile = {},
  options: ListModelsOptions = {},
): Promise<ListModelsResult> {
  const adapter = typeof adapterOrKind === "string" ? getBuiltinAdapter(adapterOrKind) : adapterOrKind
  if (!adapter.listModels) {
    return { supported: false, models: [], reason: `Adapter ${adapter.kind} does not support model discovery.` }
  }
  return adapter.listModels(profile, options)
}

/** Probe subscription quota or usage telemetry using official read-only CLI commands or RPCs. */
export async function probeQuota(
  adapterOrKind: OneshotCliAdapter | string,
  profile: AdapterProfile = {},
  options: QuotaProbeOptions = {},
): Promise<QuotaProbeResult> {
  validateQuotaOptions(options)
  const adapter = typeof adapterOrKind === "string" ? getBuiltinAdapter(adapterOrKind) : adapterOrKind
  if (!adapter.probeQuota) {
    return quotaUnsupported(adapter.kind, `Adapter ${adapter.kind} does not support quota probing.`)
  }
  return adapter.probeQuota(profile, options)
}

/** Parse a passive, non-sensitive quota observation for an adapter or provider name without spawning a CLI. */
export function parsePassiveQuotaObservation(
  adapterOrKind: OneshotCliAdapter | string,
  input: unknown,
  options?: QuotaObservationOptions,
): QuotaObservation | undefined {
  const adapter = typeof adapterOrKind === "string"
    ? builtins.find(candidate => candidate.kind === adapterOrKind)
    : adapterOrKind
  return adapter?.parseQuotaObservation?.(input, options)
}

export function createAdapterRegistry(): Map<string, OneshotCliAdapter> {
  return new Map(builtins.map(adapter => [adapter.kind, adapter]))
}
