import { antigravityAdapter } from "./antigravity.js"
import { claudeAdapter } from "./claude.js"
import { codexAdapter } from "./codex.js"
import { cursorAdapter } from "./cursor.js"
import { customAdapter } from "./custom.js"
import { opencodeAdapter } from "./opencode.js"
import { preflightWorkspace } from "./runtime.js"
import type { OneshotCliAdapter, PreflightInput, PreflightResult } from "./types.js"

export * from "./types.js"
export { extractUsage, readUsage } from "./usage.js"
export { composeFlags, flagValue, parseCliEnvelope, parseCliEnvelopes } from "../core/index.js"
export { createOneshotSession } from "./runtime.js"
export { antigravityAdapter, claudeAdapter, codexAdapter, cursorAdapter, customAdapter, opencodeAdapter }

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

export function createAdapterRegistry(): Map<string, OneshotCliAdapter> {
  return new Map(builtins.map(adapter => [adapter.kind, adapter]))
}
