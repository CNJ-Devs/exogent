import { antigravityAdapter } from "./antigravity.js"
import { claudeAdapter } from "./claude.js"
import { codexAdapter } from "./codex.js"
import { cursorAdapter } from "./cursor.js"
import { customAdapter } from "./custom.js"
import { opencodeAdapter } from "./opencode.js"
import type { OneshotCliAdapter } from "./types.js"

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

export function createAdapterRegistry(): Map<string, OneshotCliAdapter> {
  return new Map(builtins.map(adapter => [adapter.kind, adapter]))
}
