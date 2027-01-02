import { classifyCliError } from "../core/index.js"
import { recognizeCliError } from "../core/errors.js"
import { replacementEnvironment } from "../process/environment.js"
import type { SpawnSpec } from "../process/index.js"
import { launchEnvironment, runCli } from "./child.js"
import {
  mergeProbeEnv, probeCliHelpOutcomeAsync, probeCliHelpOutcomeSync, resolveExecutablePath, stripAnsi,
} from "./probe.js"
import type { AdapterProfile, QuotaProbeKind, QuotaProbeOptions, QuotaProbeResult } from "./types.js"

export const DEFAULT_QUOTA_TIMEOUT_MS = 15_000
const quotaOutputLimit = 512 * 1024
const unknownCommandPattern = /\b(?:unknown|unrecognized|invalid)\s+(?:sub)?command\b|\bno such (?:sub)?command\b|\bunknown command\b/i

export interface PreparedQuotaLaunch {
  command: string
  commandArgs: readonly string[]
  cwd: string
  commandEnv: NodeJS.ProcessEnv
  spawnEnv: Pick<SpawnSpec, "clearEnv" | "envOverrides">
}

export interface QuotaCliRunResult {
  exitCode: number | null
  stdout: string
  stderr: string
  timedOut: boolean
  aborted: boolean
  missingExecutable: boolean
}

export type QuotaHelpProbeOutcome =
  | { status: "ok"; text: string }
  | { status: "skipped" }
  | { status: "timed_out" }
  | { status: "unavailable" }
  | { status: "failed"; text: string }

export type QuotaHelpProbeAsyncOutcome =
  | QuotaHelpProbeOutcome
  | { status: "aborted" }

export function nowIso(): string {
  return new Date().toISOString()
}

export function isQuotaAborted(options: QuotaProbeOptions = {}): boolean {
  return Boolean(options.signal?.aborted)
}

export function validateQuotaOptions(options: QuotaProbeOptions = {}): void {
  if (options.timeoutMs !== undefined) {
    if (!Number.isInteger(options.timeoutMs) || options.timeoutMs <= 0 || options.timeoutMs > 0x7fffffff) {
      throw new RangeError("Invalid timeoutMs")
    }
  }
  if (options.days !== undefined) {
    if (!Number.isInteger(options.days) || options.days < 0 || options.days > 0x7fffffff) {
      throw new RangeError("Invalid days")
    }
  }
}

export function formatBalance(value: unknown): string | undefined {
  if (typeof value === "number") {
    return Number.isFinite(value) ? String(value) : undefined
  }
  if (typeof value === "string") return nonEmptyString(value)
  return undefined
}

export function clampPercent(value: unknown): number | undefined {
  if (typeof value !== "number" || !Number.isFinite(value)) return undefined
  return Math.min(100, Math.max(0, value))
}

export function roundPercent(value: number): number {
  const clamped = Math.min(100, Math.max(0, value))
  const rounded = Math.round(clamped * 10) / 10
  return Object.is(rounded, -0) ? 0 : rounded
}

export function complementPercent(percent: number): number {
  return roundPercent(100 - percent)
}

export function finiteNonNegative(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined
}

export function nonEmptyString(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined
  const trimmed = value.trim()
  return trimmed ? trimmed : undefined
}

export function epochToIso(value: unknown): string | undefined {
  if (typeof value === "string") return nonEmptyString(value)
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) return undefined
  const ms = value >= 1e12 ? value : value * 1000
  const date = new Date(ms)
  return Number.isNaN(date.getTime()) ? undefined : date.toISOString()
}

export function formatWindowDuration(minutes: unknown): { window: string; label: string } | undefined {
  if (typeof minutes !== "number" || !Number.isFinite(minutes) || minutes <= 0) return undefined
  const mins = Math.round(minutes)
  if (mins === 300) return { window: "5h", label: "5-hour limit" }
  if (mins === 1440) return { window: "daily", label: "Daily limit" }
  if (mins === 10080) return { window: "weekly", label: "Weekly limit" }
  if (mins === 43200) return { window: "monthly", label: "Monthly limit" }
  if (mins % 10080 === 0) {
    const weeks = mins / 10080
    return { window: `${weeks}w`, label: `${weeks}-week limit` }
  }
  if (mins % 1440 === 0) {
    const days = mins / 1440
    return { window: `${days}d`, label: `${days}-day limit` }
  }
  if (mins % 60 === 0) {
    const hours = mins / 60
    return { window: `${hours}h`, label: `${hours}-hour limit` }
  }
  return { window: `${mins}m`, label: `${mins}-minute limit` }
}

export function slugifyWindowId(...parts: (string | undefined)[]): string {
  const joined = parts
    .filter((part): part is string => typeof part === "string" && part.trim().length > 0)
    .join("-")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
  return joined || "quota"
}

export function isUnknownSubcommandText(text: string): boolean {
  return unknownCommandPattern.test(text)
}

export function quotaUnsupported(adapter: string, note: string, checkedAt = nowIso()): QuotaProbeResult {
  return { adapter, status: "unsupported", kind: "unsupported", checkedAt, windows: [], note }
}

export function quotaUnavailable(
  adapter: string,
  kind: QuotaProbeKind,
  error = "CLI unavailable.",
  checkedAt = nowIso(),
): QuotaProbeResult {
  return { adapter, status: "unavailable", kind, checkedAt, windows: [], error }
}

export function quotaNeedsAuth(
  adapter: string,
  kind: QuotaProbeKind,
  error = "Authentication required.",
  checkedAt = nowIso(),
): QuotaProbeResult {
  return { adapter, status: "needs_auth", kind, checkedAt, windows: [], error }
}

export function quotaError(
  adapter: string,
  kind: QuotaProbeKind,
  error = "Executor process failed.",
  checkedAt = nowIso(),
): QuotaProbeResult {
  return { adapter, status: "error", kind, checkedAt, windows: [], error }
}

export function classifyQuotaDiagnostic(
  adapter: string,
  kind: QuotaProbeKind,
  diagnostic: unknown,
  checkedAt = nowIso(),
  unsupportedNote?: string,
  fallbackError?: string,
): QuotaProbeResult {
  const text = typeof diagnostic === "string" ? stripAnsi(diagnostic) : ""
  if (unsupportedNote && text && isUnknownSubcommandText(text)) {
    return quotaUnsupported(adapter, unsupportedNote, checkedAt)
  }
  const recognized = recognizeCliError(diagnostic)
  if (recognized) {
    if (recognized.code === "needs_auth") return quotaNeedsAuth(adapter, kind, recognized.message, checkedAt)
    if (recognized.code === "transient_network") return quotaUnavailable(adapter, kind, recognized.message, checkedAt)
    if (recognized.code === "unsupported_capability") {
      return quotaUnsupported(adapter, unsupportedNote ?? recognized.message, checkedAt)
    }
    return quotaError(adapter, kind, recognized.message, checkedAt)
  }
  return quotaError(adapter, kind, fallbackError ?? classifyCliError(diagnostic).message, checkedAt)
}

export function prepareQuotaLaunch(
  kind: string,
  defaultCommand: string,
  profile: AdapterProfile,
  options: QuotaProbeOptions,
  resolveCommand?: (profile: AdapterProfile, env?: NodeJS.ProcessEnv) => string,
): PreparedQuotaLaunch | undefined {
  if (profile.command === "") return undefined
  const environment = launchEnvironment(kind, profile, options)
  const cwd = environment.profileDir ?? process.cwd()
  const prepared = environment.prepare()
  const useCustomBase = options.isolation === undefined && options.probeEnv !== undefined
  const commandEnv = environment.clearEnv
    ? mergeProbeEnv(process.env, prepared.envOverrides, true)
    : mergeProbeEnv(useCustomBase ? options.probeEnv : process.env, prepared.envOverrides, false)

  // Never probe host PATH to rewrite the command when a custom spawnTransport owns execution.
  const command = profile.command
    ?? (options.spawnTransport ? defaultCommand : (resolveCommand?.(profile, commandEnv) ?? defaultCommand))
  if (!command) return undefined

  if (!options.spawnTransport && !resolveExecutablePath(command, commandEnv, cwd)) {
    return undefined
  }

  const spawnEnv: Pick<SpawnSpec, "clearEnv" | "envOverrides"> = useCustomBase
    ? { clearEnv: true, envOverrides: replacementEnvironment({ ...commandEnv }) }
    : prepared

  return {
    command,
    commandArgs: profile.commandArgs ?? [],
    cwd,
    commandEnv,
    spawnEnv,
  }
}

export function probeQuotaHelp(
  launch: PreparedQuotaLaunch,
  helpArgs: readonly string[],
  options: QuotaProbeOptions,
): QuotaHelpProbeOutcome {
  if (options.cliHelp !== undefined) return { status: "ok", text: options.cliHelp }
  if (options.skipCliProbe || options.spawnTransport) return { status: "skipped" }
  const timeoutMs = Math.max(1, Math.min(options.timeoutMs ?? DEFAULT_QUOTA_TIMEOUT_MS, 3000))
  const outcome = probeCliHelpOutcomeSync(launch.command, helpArgs, {
    commandArgs: launch.commandArgs,
    env: launch.commandEnv,
    cwd: launch.cwd,
    timeoutMs,
    cacheNonZero: false,
  })
  if (outcome.status === "ok") return { status: "ok", text: outcome.text }
  if (outcome.status === "timed_out") return { status: "timed_out" }
  if (outcome.status === "failed") return { status: "failed", text: outcome.text }
  return { status: "unavailable" }
}

export async function probeQuotaHelpAsync(
  launch: PreparedQuotaLaunch,
  helpArgs: readonly string[],
  options: QuotaProbeOptions,
): Promise<QuotaHelpProbeAsyncOutcome> {
  if (options.signal?.aborted) return { status: "aborted" }
  if (options.cliHelp !== undefined) return { status: "ok", text: options.cliHelp }
  if (options.skipCliProbe || options.spawnTransport) return { status: "skipped" }
  const timeoutMs = Math.max(1, Math.min(options.timeoutMs ?? DEFAULT_QUOTA_TIMEOUT_MS, 3000))
  const outcome = await probeCliHelpOutcomeAsync(launch.command, helpArgs, {
    commandArgs: launch.commandArgs,
    env: launch.commandEnv,
    cwd: launch.cwd,
    timeoutMs,
    cacheNonZero: false,
    ...(options.signal !== undefined && { signal: options.signal }),
  })
  if (outcome.status === "ok") return { status: "ok", text: outcome.text }
  if (outcome.status === "aborted") return { status: "aborted" }
  if (outcome.status === "timed_out") return { status: "timed_out" }
  if (outcome.status === "failed") return { status: "failed", text: outcome.text }
  return { status: "unavailable" }
}

export async function runQuotaCli(
  launch: PreparedQuotaLaunch,
  args: readonly string[],
  options: QuotaProbeOptions,
  defaultTimeoutMs = DEFAULT_QUOTA_TIMEOUT_MS,
): Promise<QuotaCliRunResult> {
  if (options.signal?.aborted) {
    return { exitCode: null, stdout: "", stderr: "", timedOut: false, aborted: true, missingExecutable: false }
  }
  const timeoutMs = options.timeoutMs ?? defaultTimeoutMs
  const lines: string[] = []
  let collectedBytes = 0
  try {
    const exit = await runCli(
      {
        command: launch.command,
        args: [...launch.commandArgs, ...args],
        cwd: launch.cwd,
        ...launch.spawnEnv,
      },
      {
        timeoutMs,
        ...(options.signal !== undefined && { signal: options.signal }),
        transport: options.spawnTransport,
        line(line) {
          if (collectedBytes >= quotaOutputLimit) return
          collectedBytes += line.length + 1
          lines.push(line)
        },
      },
    )
    const aborted = Boolean(options.signal?.aborted)
    const timedOut = !aborted && exit.stopped
    const missingExecutable = exit.exitCode === null && !exit.stopped && /\bENOENT\b/.test(exit.stderr)
    return {
      exitCode: exit.exitCode,
      stdout: lines.join("\n"),
      stderr: exit.stderr,
      timedOut,
      aborted,
      missingExecutable,
    }
  } catch (reason) {
    const code = (reason as NodeJS.ErrnoException | undefined)?.code
    if (code === "ENOENT") {
      return { exitCode: null, stdout: "", stderr: "", timedOut: false, aborted: false, missingExecutable: true }
    }
    return {
      exitCode: null,
      stdout: "",
      stderr: reason instanceof Error ? reason.message : String(reason),
      timedOut: false,
      aborted: Boolean(options.signal?.aborted),
      missingExecutable: false,
    }
  }
}
