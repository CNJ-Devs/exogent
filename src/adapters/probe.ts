import { spawnSync, type ChildProcessWithoutNullStreams } from "node:child_process"
import { createHash } from "node:crypto"
import { accessSync, constants, realpathSync, statSync } from "node:fs"
import { delimiter, extname, isAbsolute, join, resolve } from "node:path"
import { spawnProcessGroup, stopProcessGroup, type SpawnSpec } from "../process/index.js"

const ansiPattern = /\x1b(?:\[[0-9;?]*[ -/]*[@-~]|\][^\x07\x1b]*(?:\x07|\x1b\\)|[@-Z\\-_])/g
const zeroWidthPattern = /[\u200B-\u200D\uFEFF]/g
const helpMaxBuffer = 512 * 1024
const defaultHelpTimeoutMs = 3000
const defaultFailureBackoffMs = 30_000
const helpStopGraceMs = 200
const maxCacheEntries = 256

export interface ProbeCliHelpOptions {
  commandArgs?: readonly string[] | undefined
  env?: NodeJS.ProcessEnv | undefined
  cwd?: string | undefined
  timeoutMs?: number | undefined
  /** When false, generic non-zero runtime errors (non-usage stderr) are neither cached nor treated as help output. */
  cacheNonZero?: boolean | undefined
}

export interface ProbeCliHelpAsyncOptions extends ProbeCliHelpOptions {
  /** Optional abort signal to cancel the help probe and reap its process group. */
  signal?: AbortSignal | undefined
  /** Bounded negative-cache backoff TTL in milliseconds (defaults to 30000; 0 disables negative caching). */
  failureBackoffMs?: number | undefined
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

export type ProbeCliHelpAsyncOutcome =
  | ProbeCliHelpOutcome
  | { status: "aborted" }

interface PositiveCacheEntry {
  commandPath: string
  text: string
  /** True when the cached output came from a non-zero exit that did not match usage/help patterns. */
  nonUsageNonZero: boolean
}

type NegativeHelpOutcome =
  | { status: "timed_out" }
  | { status: "unavailable" }
  | { status: "empty_failure" }
  | { status: "failed"; text: string }

interface NegativeCacheEntry {
  outcome: NegativeHelpOutcome
  recordedAt: number
  backoffMs: number
  /** Timeout budget that produced a `timed_out` entry; larger budgets bypass shorter timeout backoff. */
  timeoutMs?: number
}

interface RawAsyncProbeResult {
  commandPath: string
  kind: "exited" | "timed_out" | "aborted" | "unavailable"
  exitCode: number | null
  signalCode: NodeJS.Signals | null
  text: string
}

interface AsyncProbeWaiter {
  settled: boolean
  cacheNonZero: boolean
  failureBackoffMs: number
  timeoutMs: number
  cleanup(): void
  resolve(outcome: ProbeCliHelpAsyncOutcome): void
}

interface InFlightHelpProbe {
  epoch: number
  attempt: number
  waiters: Set<AsyncProbeWaiter>
  done: Promise<RawAsyncProbeResult>
  stop(reason: "aborted" | "timed_out"): void
  abortedByWaiters: boolean
}

const usageOrHelpOutputPattern = /\b(?:usage:|options:|flags:|commands:|unknown (?:sub)?command|unrecognized (?:sub)?command|invalid (?:sub)?command|no such (?:sub)?command|unknown (?:option|flag)|unrecognized arguments?|unsupported (?:option|flag))\b/i

const helpCache = new Map<string, PositiveCacheEntry>()
const negativeHelpCache = new Map<string, NegativeCacheEntry>()
const inFlightHelpProbes = new Map<string, InFlightHelpProbe>()
const latestKeyAttempt = new Map<string, number>()
let helpCacheEpoch = 0
let helpAttemptSeq = 0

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

function safeStatSync(path: string) {
  if (!path || path.includes("\0")) return undefined
  try {
    return statSync(path, { throwIfNoEntry: false })
  } catch {
    return undefined
  }
}

function tryResolveExecutable(candidate: string, isWin: boolean): string | undefined {
  const stat = safeStatSync(candidate)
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

function canonicalCwd(cwd: string | undefined): string | undefined {
  const raw = cwd ?? process.cwd()
  const stat = safeStatSync(raw)
  if (!stat?.isDirectory()) return undefined
  try {
    return realpathSync.native(raw)
  } catch {
    return resolve(raw)
  }
}

function envFingerprint(env: NodeJS.ProcessEnv): string {
  const isWin = process.platform === "win32"
  const normalized = new Map<string, string>()
  for (const [key, value] of Object.entries(env)) {
    if (value === undefined) continue
    normalized.set(isWin ? key.toUpperCase() : key, value)
  }
  const entries = [...normalized.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
  const hash = createHash("sha256")
  for (const [key, value] of entries) {
    hash.update(`${key.length}:${key}=${value.length}:${value}\0`)
  }
  return hash.digest("hex")
}

function cacheKeyFor(
  commandPath: string,
  commandArgs: readonly string[],
  helpArgs: readonly string[],
  effectiveCwd: string,
  envHash: string,
): string | undefined {
  const stat = safeStatSync(commandPath)
  if (!stat?.isFile()) return undefined
  let arg0Key = ""
  const firstArg = commandArgs[0]
  if (firstArg && !firstArg.includes("\0")) {
    const argPath = isAbsolute(firstArg) ? firstArg : resolve(effectiveCwd, firstArg)
    const argStat = safeStatSync(argPath)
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
    effectiveCwd,
    envHash,
    JSON.stringify(commandArgs),
    JSON.stringify(helpArgs),
  ].join("\0")
}

function nextKeyAttempt(key: string): number {
  const attempt = ++helpAttemptSeq
  if (latestKeyAttempt.has(key)) latestKeyAttempt.delete(key)
  else if (latestKeyAttempt.size >= maxCacheEntries * 4) {
    const oldest = latestKeyAttempt.keys().next().value
    if (oldest !== undefined) latestKeyAttempt.delete(oldest)
  }
  latestKeyAttempt.set(key, attempt)
  return attempt
}

function isLatestAttempt(key: string, epoch: number, attempt: number): boolean {
  return epoch === helpCacheEpoch && latestKeyAttempt.get(key) === attempt
}

function resolveFailureBackoffMs(value: number | undefined): number {
  if (value === undefined) return defaultFailureBackoffMs
  return Number.isFinite(value) && value >= 0 ? value : defaultFailureBackoffMs
}

function cloneNegativeOutcome(outcome: NegativeHelpOutcome): NegativeHelpOutcome {
  return outcome.status === "failed"
    ? { status: "failed", text: outcome.text }
    : { status: outcome.status }
}

function getPositiveCache(key: string, cacheNonZero: boolean): ProbeCliHelpResult | undefined {
  const entry = helpCache.get(key)
  if (!entry) return undefined
  // Never satisfy a strict (`cacheNonZero: false`) probe with a cached non-usage non-zero output.
  if (entry.nonUsageNonZero && !cacheNonZero) return undefined
  return { commandPath: entry.commandPath, text: entry.text }
}

function getNegativeCache(
  key: string,
  cacheNonZero: boolean,
  requestedBackoffMs: number,
  requestedTimeoutMs: number,
): NegativeHelpOutcome | undefined {
  if (requestedBackoffMs <= 0) return undefined
  const entry = negativeHelpCache.get(key)
  if (!entry) return undefined
  const now = Date.now()
  const effectiveBackoffMs = Math.min(entry.backoffMs, requestedBackoffMs)
  // Expire after the bounded backoff window, or immediately if the wall clock stepped backward.
  if (now < entry.recordedAt || now - entry.recordedAt >= effectiveBackoffMs) {
    if (now < entry.recordedAt || now - entry.recordedAt >= entry.backoffMs) {
      negativeHelpCache.delete(key)
    }
    return undefined
  }
  // Strict non-zero runtime failures (`status: "failed"`) apply only when `cacheNonZero === false`.
  if (entry.outcome.status === "failed" && cacheNonZero) return undefined
  // A shorter timeout backoff must not suppress a caller requesting a strictly larger timeout budget.
  if (
    entry.outcome.status === "timed_out"
    && entry.timeoutMs !== undefined
    && requestedTimeoutMs > entry.timeoutMs
  ) {
    return undefined
  }
  return cloneNegativeOutcome(entry.outcome)
}

function setNegativeCache(
  key: string,
  outcome: NegativeHelpOutcome,
  backoffMs: number,
  timeoutMs?: number,
): void {
  if (backoffMs <= 0) return
  if (negativeHelpCache.has(key)) negativeHelpCache.delete(key)
  else if (negativeHelpCache.size >= maxCacheEntries) {
    const oldest = negativeHelpCache.keys().next().value
    if (oldest !== undefined) negativeHelpCache.delete(oldest)
  }
  negativeHelpCache.set(key, {
    outcome: cloneNegativeOutcome(outcome),
    recordedAt: Date.now(),
    backoffMs,
    ...(outcome.status === "timed_out" && timeoutMs !== undefined && { timeoutMs }),
  })
}

function setPositiveCache(key: string, entry: PositiveCacheEntry): void {
  // Only genuine exit-0 or recognized usage/help output clears strict failure backoff.
  if (!entry.nonUsageNonZero) negativeHelpCache.delete(key)
  if (helpCache.has(key)) helpCache.delete(key)
  else if (helpCache.size >= maxCacheEntries) {
    const oldest = helpCache.keys().next().value
    if (oldest !== undefined) helpCache.delete(oldest)
  }
  helpCache.set(key, {
    commandPath: entry.commandPath,
    text: entry.text,
    nonUsageNonZero: entry.nonUsageNonZero,
  })
}

function isNonUsageNonZero(exitCode: number | null, text: string): boolean {
  return exitCode !== 0 && !usageOrHelpOutputPattern.test(text)
}

function classifyHelpExit(
  commandPath: string,
  exitCode: number | null,
  signalCode: NodeJS.Signals | null,
  text: string,
  cacheNonZero: boolean,
): ProbeCliHelpOutcome {
  if (signalCode) return { status: "unavailable" }
  // Treat an empty non-zero exit (e.g. unknown probe) as unprobed instead of caching an empty failure.
  if (exitCode !== 0 && !text.trim()) return { status: "empty_failure" }
  // Never permanently cache transient non-zero runtime errors (e.g. ENOSPC) when strict help probing is requested.
  if (exitCode !== 0 && !cacheNonZero && !usageOrHelpOutputPattern.test(text)) {
    return { status: "failed", text }
  }
  return { status: "ok", commandPath, text }
}

/** Run a bounded, cached CLI help probe and distinguish timeouts/unavailability from empty failures. */
export function probeCliHelpOutcomeSync(
  command: string,
  helpArgs: readonly string[],
  options: ProbeCliHelpOptions = {},
): ProbeCliHelpOutcome {
  const effectiveCwd = canonicalCwd(options.cwd)
  if (!effectiveCwd) return { status: "unavailable" }
  const env = options.env ?? process.env
  const commandPath = resolveExecutablePath(command, env, effectiveCwd)
  if (!commandPath) return { status: "unavailable" }
  const commandArgs = options.commandArgs ?? []
  const cacheNonZero = options.cacheNonZero !== false
  const key = cacheKeyFor(commandPath, commandArgs, helpArgs, effectiveCwd, envFingerprint(env))
  if (!key) return { status: "unavailable" }
  const cached = getPositiveCache(key, cacheNonZero)
  if (cached) return { status: "ok", ...cached }

  const epoch = helpCacheEpoch
  const attempt = nextKeyAttempt(key)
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
  const combined = [result.stdout ?? "", result.stderr ?? ""].filter(Boolean).join("\n")
  const text = stripAnsi(combined)
  const outcome = classifyHelpExit(commandPath, result.status, result.signal, text, cacheNonZero)
  if (outcome.status !== "ok") return outcome

  if (isLatestAttempt(key, epoch, attempt)) {
    setPositiveCache(key, {
      commandPath: outcome.commandPath,
      text: outcome.text,
      nonUsageNonZero: isNonUsageNonZero(result.status, text),
    })
  }
  return { status: "ok", commandPath: outcome.commandPath, text: outcome.text }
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

function runHelpProbeProcess(
  commandPath: string,
  args: readonly string[],
  env: NodeJS.ProcessEnv | undefined,
  cwd: string,
): { done: Promise<RawAsyncProbeResult>; stop(reason: "aborted" | "timed_out"): void } {
  let child: ChildProcessWithoutNullStreams
  try {
    child = spawnProcessGroup({
      command: commandPath,
      args,
      cwd,
      ...(env !== undefined && { clearEnv: true, envOverrides: env }),
    })
  } catch {
    return {
      done: Promise.resolve({
        commandPath,
        kind: "unavailable",
        exitCode: null,
        signalCode: null,
        text: "",
      }),
      stop() {},
    }
  }

  let settled = false
  let stopReason: "aborted" | "timed_out" | undefined
  let stopping: Promise<void> | undefined
  const stdoutChunks: Buffer[] = []
  const stderrChunks: Buffer[] = []
  let stdoutBytes = 0
  let stderrBytes = 0

  let resolveDone!: (result: RawAsyncProbeResult) => void
  const done = new Promise<RawAsyncProbeResult>(resolve => {
    resolveDone = resolve
  })

  const finish = (result: RawAsyncProbeResult) => {
    if (settled) return
    settled = true
    resolveDone(result)
  }

  const stop = (reason: "aborted" | "timed_out") => {
    if (settled || stopReason) return
    stopReason = reason
    stopping ??= stopProcessGroup(child, helpStopGraceMs)
      .catch(() => {})
      .finally(() => {
        child.stdin.destroy()
        child.stdout.destroy()
        child.stderr.destroy()
        finish({
          commandPath,
          kind: reason,
          exitCode: null,
          signalCode: null,
          text: "",
        })
      })
  }

  child.stdin.on("error", () => {})
  child.stdin.end()

  child.stdout.on("data", (chunk: Buffer) => {
    if (stdoutBytes >= helpMaxBuffer) return
    const remaining = helpMaxBuffer - stdoutBytes
    const take = chunk.length <= remaining ? chunk : chunk.subarray(0, remaining)
    stdoutChunks.push(take)
    stdoutBytes += take.length
  })
  child.stdout.on("error", () => {})

  child.stderr.on("data", (chunk: Buffer) => {
    if (stderrBytes >= helpMaxBuffer) return
    const remaining = helpMaxBuffer - stderrBytes
    const take = chunk.length <= remaining ? chunk : chunk.subarray(0, remaining)
    stderrChunks.push(take)
    stderrBytes += take.length
  })
  child.stderr.on("error", () => {})

  child.once("error", () => {
    if (stopReason) return
    finish({
      commandPath,
      kind: "unavailable",
      exitCode: null,
      signalCode: null,
      text: "",
    })
  })

  child.once("close", (code, signal) => {
    if (stopReason) return
    const stdout = Buffer.concat(stdoutChunks).toString("utf8")
    const stderr = Buffer.concat(stderrChunks).toString("utf8")
    const combined = [stdout, stderr].filter(Boolean).join("\n")
    finish({
      commandPath,
      kind: "exited",
      exitCode: code,
      signalCode: signal,
      text: stripAnsi(combined),
    })
  })

  return { done, stop }
}

/** Run a non-blocking, process-group-isolated CLI help probe with bounded failure backoff and AbortSignal support. */
export async function probeCliHelpOutcomeAsync(
  command: string,
  helpArgs: readonly string[],
  options: ProbeCliHelpAsyncOptions = {},
): Promise<ProbeCliHelpAsyncOutcome> {
  if (options.signal?.aborted) return { status: "aborted" }

  const effectiveCwd = canonicalCwd(options.cwd)
  if (!effectiveCwd) return { status: "unavailable" }
  const env = options.env ?? process.env
  const commandPath = resolveExecutablePath(command, env, effectiveCwd)
  if (!commandPath) return { status: "unavailable" }
  const commandArgs = options.commandArgs ?? []
  const cacheNonZero = options.cacheNonZero !== false
  const key = cacheKeyFor(commandPath, commandArgs, helpArgs, effectiveCwd, envFingerprint(env))
  if (!key) return { status: "unavailable" }

  const cached = getPositiveCache(key, cacheNonZero)
  if (cached) return { status: "ok", ...cached }

  const timeoutMs = options.timeoutMs !== undefined && options.timeoutMs > 0
    ? options.timeoutMs
    : defaultHelpTimeoutMs
  const failureBackoffMs = resolveFailureBackoffMs(options.failureBackoffMs)
  const negCached = getNegativeCache(key, cacheNonZero, failureBackoffMs, timeoutMs)
  if (negCached) return negCached

  let entry = inFlightHelpProbes.get(key)
  if (!entry) {
    const epoch = helpCacheEpoch
    const attempt = nextKeyAttempt(key)
    const running = runHelpProbeProcess(commandPath, [...commandArgs, ...helpArgs], options.env, effectiveCwd)
    const created: InFlightHelpProbe = {
      epoch,
      attempt,
      waiters: new Set(),
      done: running.done,
      stop: running.stop,
      abortedByWaiters: false,
    }
    inFlightHelpProbes.set(key, created)
    entry = created

    void created.done.then(raw => {
      if (inFlightHelpProbes.get(key) === created) inFlightHelpProbes.delete(key)
      const activeWaiters = [...created.waiters]
      created.waiters.clear()
      for (const waiter of activeWaiters) {
        waiter.settled = true
        waiter.cleanup()
      }

      if (raw.kind === "aborted" || created.abortedByWaiters) {
        for (const waiter of activeWaiters) waiter.resolve({ status: "aborted" })
        return
      }
      if (raw.kind === "timed_out") {
        const maxBackoff = activeWaiters.reduce((max, waiter) => Math.max(max, waiter.failureBackoffMs), 0)
        const maxTimeout = activeWaiters.reduce((max, waiter) => Math.max(max, waiter.timeoutMs), 0)
        if (isLatestAttempt(key, created.epoch, created.attempt)) {
          setNegativeCache(key, { status: "timed_out" }, maxBackoff, maxTimeout > 0 ? maxTimeout : undefined)
        }
        for (const waiter of activeWaiters) waiter.resolve({ status: "timed_out" })
        return
      }
      if (raw.kind === "unavailable") {
        const maxBackoff = activeWaiters.reduce((max, waiter) => Math.max(max, waiter.failureBackoffMs), 0)
        if (isLatestAttempt(key, created.epoch, created.attempt)) {
          setNegativeCache(key, { status: "unavailable" }, maxBackoff)
        }
        for (const waiter of activeWaiters) waiter.resolve({ status: "unavailable" })
        return
      }

      let positiveEntry: PositiveCacheEntry | undefined
      let negativeOutcome: NegativeHelpOutcome | undefined
      let maxNegativeBackoff = 0
      const resolved: Array<{ waiter: AsyncProbeWaiter; outcome: ProbeCliHelpOutcome }> = []

      for (const waiter of activeWaiters) {
        const outcome = classifyHelpExit(raw.commandPath, raw.exitCode, raw.signalCode, raw.text, waiter.cacheNonZero)
        resolved.push({ waiter, outcome })
        if (outcome.status === "ok") {
          positiveEntry ??= {
            commandPath: outcome.commandPath,
            text: outcome.text,
            nonUsageNonZero: isNonUsageNonZero(raw.exitCode, raw.text),
          }
        } else {
          negativeOutcome ??= cloneNegativeOutcome(outcome)
          maxNegativeBackoff = Math.max(maxNegativeBackoff, waiter.failureBackoffMs)
        }
      }

      if (isLatestAttempt(key, created.epoch, created.attempt)) {
        if (positiveEntry) setPositiveCache(key, positiveEntry)
        if (negativeOutcome && (!positiveEntry || positiveEntry.nonUsageNonZero)) {
          setNegativeCache(key, negativeOutcome, maxNegativeBackoff)
        }
      }

      for (const { waiter, outcome } of resolved) {
        waiter.resolve(
          outcome.status === "ok"
            ? { status: "ok", commandPath: outcome.commandPath, text: outcome.text }
            : cloneNegativeOutcome(outcome),
        )
      }
    })
  }

  const activeEntry = entry
  return new Promise<ProbeCliHelpAsyncOutcome>(resolve => {
    let timer: ReturnType<typeof setTimeout> | undefined

    const onAbort = () => {
      leave("aborted")
    }

    const waiter: AsyncProbeWaiter = {
      settled: false,
      cacheNonZero,
      failureBackoffMs,
      timeoutMs,
      cleanup() {
        if (timer !== undefined) {
          clearTimeout(timer)
          timer = undefined
        }
        options.signal?.removeEventListener("abort", onAbort)
      },
      resolve,
    }

    const leave = (reason: "aborted" | "timed_out") => {
      if (waiter.settled) return
      waiter.settled = true
      waiter.cleanup()
      activeEntry.waiters.delete(waiter)

      if (activeEntry.waiters.size === 0) {
        if (inFlightHelpProbes.get(key) === activeEntry) inFlightHelpProbes.delete(key)
        if (reason === "aborted") activeEntry.abortedByWaiters = true
        activeEntry.stop(reason)
        void activeEntry.done.then(raw => {
          if (
            reason === "timed_out"
            && raw.kind === "timed_out"
            && !activeEntry.abortedByWaiters
            && isLatestAttempt(key, activeEntry.epoch, activeEntry.attempt)
          ) {
            setNegativeCache(key, { status: "timed_out" }, failureBackoffMs, timeoutMs)
          }
          resolve({ status: reason })
        })
        return
      }

      resolve({ status: reason })
    }

    activeEntry.waiters.add(waiter)
    timer = setTimeout(() => leave("timed_out"), timeoutMs)
    options.signal?.addEventListener("abort", onAbort, { once: true })
  })
}

/** Run a non-blocking, cached CLI help probe. Returns undefined when absent, timed out, aborted, or failing. */
export async function probeCliHelpAsync(
  command: string,
  helpArgs: readonly string[],
  options: ProbeCliHelpAsyncOptions = {},
): Promise<ProbeCliHelpResult | undefined> {
  const outcome = await probeCliHelpOutcomeAsync(command, helpArgs, options)
  return outcome.status === "ok" ? { commandPath: outcome.commandPath, text: outcome.text } : undefined
}

export function clearCliHelpCache(): void {
  helpCacheEpoch++
  helpCache.clear()
  negativeHelpCache.clear()
  inFlightHelpProbes.clear()
  latestKeyAttempt.clear()
}
