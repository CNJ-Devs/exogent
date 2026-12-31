import { spawnSync } from "node:child_process"
import { accessSync, constants, realpathSync, statSync } from "node:fs"
import { delimiter, extname, isAbsolute, join, resolve } from "node:path"
import type { SpawnSpec } from "../process/index.js"

const ansiPattern = /\x1b(?:\[[0-9;?]*[ -/]*[@-~]|\][^\x07\x1b]*(?:\x07|\x1b\\)|[@-Z\\-_])/g
const zeroWidthPattern = /[\u200B-\u200D\uFEFF]/g
const helpMaxBuffer = 512 * 1024
const defaultHelpTimeoutMs = 3000
const maxCacheEntries = 256

export interface ProbeCliHelpOptions {
  commandArgs?: readonly string[] | undefined
  env?: NodeJS.ProcessEnv | undefined
  cwd?: string | undefined
  timeoutMs?: number | undefined
  /** When false, generic non-zero runtime errors (non-usage stderr) are neither cached nor treated as help output. */
  cacheNonZero?: boolean | undefined
}

export interface ProbeCliHelpResult {
  commandPath: string
  text: string
}

export type ProbeCliHelpOutcome =
  | { status: "ok"; commandPath: string; text: string }
  | { status: "timed_out" }
  | { status: "unavailable" }
  | { status: "empty_failure" }
  | { status: "failed"; text: string }

const usageOrHelpOutputPattern = /\b(?:usage:|options:|flags:|commands:|unknown (?:sub)?command|unrecognized (?:sub)?command|invalid (?:sub)?command|no such (?:sub)?command|unknown (?:option|flag)|unrecognized arguments?|unsupported (?:option|flag))\b/i

const helpCache = new Map<string, ProbeCliHelpResult>()

export function stripAnsi(text: string): string {
  return text.replace(ansiPattern, "")
}

export function stripZeroWidth(text: string): string {
  return text.replace(zeroWidthPattern, "")
}

export function mergeProbeEnv(
  baseEnv: NodeJS.ProcessEnv = process.env,
  overrides?: SpawnSpec["envOverrides"],
  clearEnv = false,
): NodeJS.ProcessEnv {
  const result: NodeJS.ProcessEnv = clearEnv ? {} : { ...baseEnv }
  if (!overrides) return result
  for (const [key, value] of Object.entries(overrides)) {
    if (value === undefined) delete result[key]
    else result[key] = value
  }
  return result
}

function windowsExtensions(env: NodeJS.ProcessEnv): string[] {
  const raw = Object.entries(env).find(([key]) => key.toUpperCase() === "PATHEXT")?.[1] ?? ".COM;.EXE;.BAT;.CMD"
  return raw.split(";").map(ext => ext.trim()).filter(Boolean)
}

function tryResolveExecutable(candidate: string, isWin: boolean): string | undefined {
  const stat = statSync(candidate, { throwIfNoEntry: false })
  if (!stat?.isFile()) return undefined
  if (!isWin) {
    try {
      accessSync(candidate, constants.X_OK)
    } catch {
      return undefined
    }
  }
  try {
    return realpathSync.native(candidate)
  } catch {
    return resolve(candidate)
  }
}

function candidatePaths(base: string, isWin: boolean, extensions: readonly string[]): string[] {
  if (!isWin || extname(base)) return [base]
  return [base, ...extensions.map(ext => base + ext)]
}

/** Resolve an explicit path or PATH entry to a real executable path without spawning. */
export function resolveExecutablePath(
  command: string,
  env: NodeJS.ProcessEnv = process.env,
  cwd?: string,
): string | undefined {
  if (!command || !command.trim() || command.includes("\0")) return undefined
  const isWin = process.platform === "win32"
  const extensions = isWin ? windowsExtensions(env) : []
  if (command.includes("/") || command.includes("\\")) {
    const base = isAbsolute(command) ? command : resolve(cwd ?? process.cwd(), command)
    for (const candidate of candidatePaths(base, isWin, extensions)) {
      const resolved = tryResolveExecutable(candidate, isWin)
      if (resolved) return resolved
    }
    return undefined
  }
  const pathValue = isWin
    ? Object.entries(env).find(([key]) => key.toUpperCase() === "PATH")?.[1]
    : env.PATH
  if (!pathValue) return undefined
  for (const rawDir of pathValue.split(delimiter)) {
    const dir = isWin ? rawDir.replace(/^"+|"+$/g, "") : rawDir
    if (!dir) continue
    for (const candidate of candidatePaths(join(dir, command), isWin, extensions)) {
      const resolved = tryResolveExecutable(candidate, isWin)
      if (resolved) return resolved
    }
  }
  return undefined
}

function cacheKeyFor(
  commandPath: string,
  commandArgs: readonly string[],
  helpArgs: readonly string[],
  cwd?: string,
): string | undefined {
  const stat = statSync(commandPath, { throwIfNoEntry: false })
  if (!stat?.isFile()) return undefined
  let arg0Key = ""
  const firstArg = commandArgs[0]
  if (firstArg && !firstArg.includes("\0")) {
    const argPath = isAbsolute(firstArg) ? firstArg : resolve(cwd ?? process.cwd(), firstArg)
    const argStat = statSync(argPath, { throwIfNoEntry: false })
    if (argStat?.isFile()) {
      let argReal: string
      try {
        argReal = realpathSync.native(argPath)
      } catch {
        argReal = argPath
      }
      arg0Key = `${argReal}:${argStat.mtimeMs}:${argStat.size}`
    }
  }
  return [
    commandPath,
    String(stat.mtimeMs),
    String(stat.size),
    arg0Key,
    JSON.stringify(commandArgs),
    JSON.stringify(helpArgs),
  ].join("\0")
}

/** Run a bounded, cached CLI help probe and distinguish timeouts/unavailability from empty failures. */
export function probeCliHelpOutcomeSync(
  command: string,
  helpArgs: readonly string[],
  options: ProbeCliHelpOptions = {},
): ProbeCliHelpOutcome {
  const env = options.env ?? process.env
  const commandPath = resolveExecutablePath(command, env, options.cwd)
  if (!commandPath) return { status: "unavailable" }
  const commandArgs = options.commandArgs ?? []
  const key = cacheKeyFor(commandPath, commandArgs, helpArgs, options.cwd)
  if (!key) return { status: "unavailable" }
  const cached = helpCache.get(key)
  if (cached) return { status: "ok", ...cached }

  const timeout = options.timeoutMs !== undefined && options.timeoutMs > 0
    ? options.timeoutMs
    : defaultHelpTimeoutMs
  const result = spawnSync(commandPath, [...commandArgs, ...helpArgs], {
    encoding: "utf8",
    timeout,
    killSignal: "SIGKILL",
    maxBuffer: helpMaxBuffer,
    stdio: ["ignore", "pipe", "pipe"],
    env,
    ...(options.cwd !== undefined && { cwd: options.cwd }),
    windowsHide: true,
  })
  if (result.error) {
    const code = (result.error as NodeJS.ErrnoException).code
    return code === "ETIMEDOUT" ? { status: "timed_out" } : { status: "unavailable" }
  }
  if (result.signal) return { status: "unavailable" }
  const combined = [result.stdout ?? "", result.stderr ?? ""].filter(Boolean).join("\n")
  const text = stripAnsi(combined)
  // Treat an empty non-zero exit (e.g. unknown probe) as unprobed instead of caching an empty failure.
  if (result.status !== 0 && !text.trim()) return { status: "empty_failure" }
  // Never cache transient non-zero runtime errors (e.g. ENOSPC) when strict help probing is requested.
  if (result.status !== 0 && options.cacheNonZero === false && !usageOrHelpOutputPattern.test(text)) {
    return { status: "failed", text }
  }

  const entry: ProbeCliHelpResult = { commandPath, text }
  if (helpCache.size >= maxCacheEntries) {
    const oldest = helpCache.keys().next().value
    if (oldest !== undefined) helpCache.delete(oldest)
  }
  helpCache.set(key, entry)
  return { status: "ok", ...entry }
}

/** Run a bounded, cached CLI help probe. Returns undefined when the binary is absent or fails to spawn. */
export function probeCliHelpSync(
  command: string,
  helpArgs: readonly string[],
  options: ProbeCliHelpOptions = {},
): ProbeCliHelpResult | undefined {
  const outcome = probeCliHelpOutcomeSync(command, helpArgs, options)
  return outcome.status === "ok" ? { commandPath: outcome.commandPath, text: outcome.text } : undefined
}

export function clearCliHelpCache(): void {
  helpCache.clear()
}
