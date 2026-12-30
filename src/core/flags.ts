export function resolveFlag<T>(perCall: T | undefined, profile: T | undefined, cliDefault: T): T {
  if (perCall !== undefined) return perCall
  return profile !== undefined ? profile : cliDefault
}

export interface SingletonFlag {
  names: readonly [string, ...string[]]
  takesValue: boolean
}

/** Bind a literal before composing argv. A separate dash-prefixed token could become another option. */
export function flagValue(name: string, value: string): string[] {
  if (!value.startsWith("-")) return [name, value]
  // Short-option parsers can treat the equals sign itself as the first character of the value.
  return [/^-[^-]$/.test(name) ? name + value : name + "=" + value]
}

export function splitArgs(args: readonly string[] = []): [string[], string[]] {
  const i = args.indexOf("--")
  return i < 0 ? [args.slice(), []] : [args.slice(0, i), args.slice(i)]
}

function mergeFlags(
  extra: readonly string[],
  managed: readonly string[],
  flags: readonly SingletonFlag[],
  values: "raw" | "bind",
): string[] {
  const byName = new Map<string, SingletonFlag>()
  for (const flag of flags) {
    for (const name of flag.names) {
      if (byName.has(name)) throw new TypeError(`Ambiguous option ${name}`)
      byName.set(name, flag)
    }
  }

  function lookup(token: string) {
    const exact = byName.get(token.split("=", 1)[0]!)
    if (exact || values === "raw" || !/^-[^-]-/.test(token)) return exact
    const short = byName.get(token.slice(0, 2))
    return short?.takesValue ? short : undefined
  }

  const last = new Map<SingletonFlag, string[]>()
  function scan(args: readonly string[], override: boolean) {
    const chunks = []
    for (let i = 0; i < args.length; i++) {
      const token = args[i]!
      const flag = lookup(token)
      let chunk = [token]
      if (flag?.takesValue && flag.names.includes(token)) {
        const value = args[++i]
        if (value === undefined || lookup(value)) {
          throw new TypeError(`Missing value for ${token}`)
        }
        chunk = values === "raw" ? [token, value] : flagValue(token, value)
      }
      if (flag && override) last.set(flag, chunk)
      chunks.push({ flag, chunk })
    }
    return chunks
  }

  // Scan independently so a dangling profile option cannot consume the first managed argument.
  return [...scan(extra, false), ...scan(managed, true)].flatMap(({ flag, chunk }) =>
    flag && last.has(flag) && last.get(flag) !== chunk ? [] : chunk)
}

/** Last occurrence wins for declared options only. Repeatable options and the tail after -- are opaque. */
export function deduplicateFlags(args: readonly string[], flags: readonly SingletonFlag[]): string[] {
  const [before, tail] = splitArgs(args)
  return mergeFlags([], before, flags, "raw").concat(tail)
}

/** Replace only declared options supplied by managed argv. Preserve other profile entries and the opaque tail. */
export function composeFlags(
  extra: readonly string[] | undefined,
  managed: readonly string[],
  flags: readonly SingletonFlag[],
  positionals: readonly string[] = [],
): string[] {
  if (managed.includes("--")) throw new TypeError("Unexpected option terminator in managed flags")
  const [before, tail] = splitArgs(extra)
  if (!tail.length && positionals.length) tail.push("--")
  return mergeFlags(before, managed, flags, "bind").concat(tail, positionals)
}
