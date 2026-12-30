import type { AdapterCapabilities } from "../contracts/index.js"
import { deduplicateFlags, type SingletonFlag } from "../core/index.js"
import { splitArgs } from "../core/flags.js"
import type { AdapterProfile } from "./types.js"

export { composeFlags as flags, flagValue } from "../core/index.js"
export { splitArgs }

export function capabilities(supportedEfforts: readonly string[] = [], outputSchema = false, ephemeral = false): AdapterCapabilities {
  return Object.freeze({
    oneshot: true, session: false, midTurnSteer: false, interactivePermission: false, nativeCancel: false,
    outputSchema, ephemeral, supportedEfforts: Object.freeze([...new Set(supportedEfforts)]),
  })
}

export const option = (...names: [string, ...string[]]): SingletonFlag => ({ names, takesValue: true })
export const toggle = (...names: [string, ...string[]]): SingletonFlag => ({ names, takesValue: false })

export function outputFormat(profile: AdapterProfile) {
  const format = profile.outputFormat ?? "stream-json"
  if (format !== "json" && format !== "stream-json") throw new TypeError("Invalid output format")
  return format
}

export function applyToggles(args: string[], enabled: boolean | undefined, ...names: string[]) {
  if (enabled === undefined) return deduplicateFlags(args, names.map(name => toggle(name)))
  if (enabled) return args
  const [before, tail] = splitArgs(args)
  return [...before.filter(arg => !names.includes(arg.split("=", 1)[0]!)), ...tail]
}
