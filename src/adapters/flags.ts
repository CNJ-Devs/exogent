import type { AdapterCapabilities } from "../contracts/index.js"
import { deduplicateFlags, type SingletonFlag } from "../core/index.js"

export function capabilities(supportedEfforts: readonly string[] = [], outputSchema = false, ephemeral = false): AdapterCapabilities {
  return Object.freeze({
    oneshot: true, session: false, midTurnSteer: false, interactivePermission: false, nativeCancel: false,
    outputSchema, ephemeral, supportedEfforts: Object.freeze([...new Set(supportedEfforts)]),
  })
}

export const option = (...names: [string, ...string[]]): SingletonFlag => ({ names, takesValue: true })
export const toggle = (...names: [string, ...string[]]): SingletonFlag => ({ names, takesValue: false })

export function splitArgs(args: readonly string[] = []): [string[], string[]] {
  const i = args.indexOf("--")
  return i < 0 ? [args.slice(), []] : [args.slice(0, i), args.slice(i)]
}

export function omitDisabled(extra: readonly string[] | undefined, flag: string, enabled: boolean | undefined) {
  if (enabled !== false) return extra
  const [before, tail] = splitArgs(extra)
  return [...before.filter(arg => arg.split("=", 1)[0] !== flag), ...tail]
}

/** Place managed options before the opaque tail. Prompt bytes never enter option parsing. */
export function flags(
  extra: readonly string[] | undefined,
  managed: string[],
  singletons: SingletonFlag[],
  positionals: string[] = [],
): string[] {
  const [before, tail] = splitArgs(extra)
  return [
    ...deduplicateFlags([...before, ...managed], singletons),
    ...tail, ...(!tail.length && positionals.length ? ["--"] : []), ...positionals,
  ]
}
