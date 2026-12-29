export function resolveFlag<T>(perCall: T | undefined, profile: T | undefined, cliDefault: T): T {
  if (perCall !== undefined) return perCall
  return profile !== undefined ? profile : cliDefault
}

export interface SingletonFlag {
  names: readonly [string, ...string[]]
  takesValue: boolean
}

/** Last occurrence wins for declared options only. Repeatable options and the tail after -- are opaque. */
export function deduplicateFlags(args: readonly string[], flags: readonly SingletonFlag[]): string[] {
  const byName = new Map<string, SingletonFlag>()
  for (const flag of flags) {
    for (const name of flag.names) {
      if (byName.has(name)) throw new TypeError(`Ambiguous option ${name}`)
      byName.set(name, flag)
    }
  }

  const last = new Map<SingletonFlag, number>()
  const chunks: string[][] = []
  for (let i = 0; i < args.length; i++) {
    const token = args[i]!
    if (token === "--") {
      chunks.push(args.slice(i))
      break
    }
    const equals = token.indexOf("=")
    const flag = byName.get(equals < 0 ? token : token.slice(0, equals))
    const chunk = [token]
    if (flag) {
      if (flag.takesValue && equals < 0) {
        const value = args[++i]
        if (value === undefined || value === "--" || byName.has(value.split("=", 1)[0]!)) {
          throw new TypeError(`Missing value for ${token}`)
        }
        chunk.push(value)
      }
      const previous = last.get(flag)
      if (previous !== undefined) chunks[previous] = []
      last.set(flag, chunks.length)
    }
    chunks.push(chunk)
  }
  return chunks.flat()
}
