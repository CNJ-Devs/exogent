import { classifyCliError } from "../core/index.js"
import { recognizeCliError } from "../core/errors.js"
import { replacementEnvironment } from "../process/environment.js"
import type { SpawnSpec } from "../process/index.js"
import { launchEnvironment, runCli } from "./child.js"
import {
  mergeProbeEnv, probeCliHelpOutcomeAsync, probeCliHelpOutcomeSync, resolveExecutablePath, stripAnsi,
} from "./probe.js"
import type {
  AdapterProfile, QuotaObservationOptions, QuotaProbeKind, QuotaProbeOptions, QuotaProbeResult,
} from "./types.js"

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

const MIN_UNIX_EPOCH_SECONDS = 946_684_800 // 2000-01-01T00:00:00.000Z
const MAX_UNIX_EPOCH_MS = 253_402_300_799_999 // 9999-12-31T23:59:59.999Z
const MAX_RELATIVE_RESET_SECONDS = 366 * 86_400
export const MAX_PASSIVE_DIAGNOSTIC_CHARS = 16_384

const ISO_TIMESTAMP_PATTERN = /^([0-9]{4})-([0-9]{2})-([0-9]{2})[T ]([0-9]{2}):([0-9]{2})(?::([0-9]{2})(?:\.([0-9]{1,9}))?)?[ \t]*(Z|UTC|GMT|[+-][0-9]{2}:?[0-9]{2})$/i
const ISO_IN_TEXT_PATTERN = /\b([0-9]{4}-[0-9]{2}-[0-9]{2}[T ][0-9]{2}:[0-9]{2}(?::[0-9]{2}(?:\.[0-9]{1,9})?)?[ \t]*(?:Z|UTC|GMT|[+-][0-9]{2}:?[0-9]{2}))\b/i
const MONTH_NAMES: Readonly<Record<string, number>> = {
  jan: 1, january: 1,
  feb: 2, february: 2,
  mar: 3, march: 3,
  apr: 4, april: 4,
  may: 5,
  jun: 6, june: 6,
  jul: 7, july: 7,
  aug: 8, august: 8,
  sep: 9, sept: 9, september: 9,
  oct: 10, october: 10,
  nov: 11, november: 11,
  dec: 12, december: 12,
}
const NAMED_MONTH_UTC_PATTERN = /\b(jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|jun(?:e)?|jul(?:y)?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)[ \t]+([0-9]{1,2})(?:,[ \t]*|[ \t]+)([0-9]{4})(?:,[ \t]*|[ \t]+)(?:at[ \t]+)?([0-9]{1,2}):([0-9]{2})(?::([0-9]{2}))?(?:[ \t]*(am|pm))?[ \t]*(utc|gmt)\b/i
const DAY_MONTH_UTC_PATTERN = /\b([0-9]{1,2})[ \t]+(jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|jun(?:e)?|jul(?:y)?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)[ \t]+([0-9]{4})(?:,[ \t]*|[ \t]+)(?:at[ \t]+)?([0-9]{1,2}):([0-9]{2})(?::([0-9]{2}))?(?:[ \t]*(am|pm))?[ \t]*(utc|gmt)\b/i
const RESET_DURATION_CUE_PATTERN = /\b(?:resets?[ \t]+in|try[ \t]+again[ \t]+in|retry[ \t]+(?:in|after)|available[ \t]+(?:again[ \t]+)?in|wait(?:[ \t]+for)?|back[ \t]+in)[ \t]+(?:about[ \t]+|approximately[ \t]+)?([^\r\n.;]{1,128})/i
const DURATION_TOKEN_PATTERN = /^(?:(?:,[ \t]*and|and|,)[ \t]+)?([0-9]{1,9})[ \t]*(days?|d|hours?|hrs?|h|minutes?|mins?|m|seconds?|secs?|s)(?![a-z])[ \t]*/i
const MODEL_PROVIDER_PREFIX = "(?:(?:anthropic|openai|google|xai|x-ai|deepseek|mistral|qwen|meta)\\/)?"
const STRICT_VERSIONED_MODEL_BODY = [
  "claude-(?:[0-9]{1,2}(?:[.-][0-9]{1,2})*-(?:opus|sonnet|haiku|instant)|(?:opus|sonnet|haiku)(?:-[0-9]{1,2}(?:[.-][0-9]{1,2})*)?)(?:-(?:latest|preview|thinking|fast|max|v[0-9]{1,2}|20[2-9][0-9][0-9]{4}))*",
  "gpt-(?:4o|[0-9]{1,2}(?:[.-][0-9]{1,2})*)(?:-(?:o|4o|turbo|mini|nano|pro|codex|chat|audio|realtime|search|preview|latest|max|high|low|medium|astra|20[2-9][0-9](?:-[0-9]{2}-[0-9]{2})?))*",
  "chatgpt-4o(?:-latest)?",
  "o[1-9](?:-(?:mini|pro|preview|high|low|medium|deep-research|20[2-9][0-9]-[0-9]{2}-[0-9]{2}))*",
  "gemini-[0-9]{1,2}(?:[.-][0-9]{1,2})*-(?:pro|flash|ultra|nano)(?:-(?:lite|exp|preview|latest|thinking|[0-9]{3}|[0-9]{2}-[0-9]{2}|20[2-9][0-9][0-9]{4}))*",
  "grok-(?:[0-9]{1,2}(?:[.-][0-9]{1,2})*|code)(?:-(?:mini|fast|code|beta|vision|latest|build|heavy|[0-9]{1,4}))*",
  "deepseek-(?:r[0-9]{1,2}|v[0-9]{1,2}(?:\\.[0-9]{1,2})*|chat|coder|reasoner)(?:-(?:distill|lite|pro|flash|free|[0-9]{4}))*",
  "qwen[0-9]{1,2}(?:[.-][0-9]{1,2})*(?:-(?:coder|max|plus|turbo|instruct|thinking|[0-9]{1,3}b))*",
  "llama-[0-9]{1,2}(?:[.-][0-9]{1,2})*(?:-(?:[0-9]{1,3}b|instruct|chat|versatile|instant|scout|maverick))*",
  "mistral-(?:small|medium|large|nemo|codestral)(?:-(?:latest|[0-9]{4}))*",
  "mixtral-[0-9]{1,2}x[0-9]{1,2}b(?:-(?:instruct|v[0-9]{1,2}(?:\\.[0-9]{1,2})*))*",
  "composer-[0-9]{1,2}(?:[.-][0-9]{1,2})*",
].join("|")
const ALLOWLISTED_MODEL_ID_PATTERN = new RegExp(`^${MODEL_PROVIDER_PREFIX}(?:${STRICT_VERSIONED_MODEL_BODY}|sonnet|opus|haiku)$`, "i")
const ALLOWLISTED_TEXT_MODEL_ID_PATTERN = new RegExp(`^${MODEL_PROVIDER_PREFIX}(?:${STRICT_VERSIONED_MODEL_BODY})$`, "i")

const REDACT_AUTH_SCHEME_PATTERN = /\bauthorization(?:[ \t]+(?:[:=][ \t]*)?|[:=][ \t]*)(?:bearer|basic|token)(?:[ \t]+(?:[:=][ \t]*)?|[:=][ \t]*)\S+/gi
const REDACT_CREDENTIAL_PAIR_PATTERN = /\b(?:authorization|bearer|x-api-key|api[_-]?key|access[_-]?token|refresh[_-]?token|id[_-]?token|auth[_-]?token|secret|password|passwd|cookie|session[_-]?id)(?:[ \t]+(?:[:=][ \t]*)?|[:=][ \t]*)\S+/gi
const REDACT_ASSIGNED_TOKEN_PATTERN = /\btoken[ \t]*[:=][ \t]*\S+/gi

export function truncateAtTokenBoundary(text: string, maxChars = MAX_PASSIVE_DIAGNOSTIC_CHARS): string {
  if (text.length <= maxChars) return text
  if (/\s/.test(text[maxChars]!)) return text.slice(0, maxChars)
  let cut = maxChars
  while (cut > 0 && !/\s/.test(text[cut - 1]!)) cut--
  return text.slice(0, cut)
}

export function boundDiagnosticText(text: string): string {
  return truncateAtTokenBoundary(text, MAX_PASSIVE_DIAGNOSTIC_CHARS).replace(/[ \t]+/g, " ").trim()
}

export function redactSensitiveTextForModelScan(text: string): string {
  // Single-pass O(N) token scan removes any email ('@') or URL ('://') token without regex backtracking,
  // preserving line breaks for subsequent clause splitting.
  const withoutEmailsAndUrls = boundDiagnosticText(text).replace(/\S+/g, token =>
    token.includes("@") || token.includes("://") ? " " : token,
  )
  return withoutEmailsAndUrls
    .replace(REDACT_AUTH_SCHEME_PATTERN, " ")
    .replace(REDACT_CREDENTIAL_PAIR_PATTERN, " ")
    .replace(REDACT_ASSIGNED_TOKEN_PATTERN, " ")
    .replace(/[ \t]+/g, " ")
    .trim()
}

function isLeapYear(year: number): boolean {
  return (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0
}

function daysInMonth(year: number, month: number): number {
  if (month === 2) return isLeapYear(year) ? 29 : 28
  if (month === 4 || month === 6 || month === 9 || month === 11) return 30
  return 31
}

function buildValidatedUtcMs(
  year: number,
  month: number,
  day: number,
  hour: number,
  minute: number,
  second: number,
  millisecond: number,
  offsetMinutes = 0,
): number | undefined {
  if (year < 2000 || year > 9999) return undefined
  if (month < 1 || month > 12) return undefined
  if (day < 1 || day > daysInMonth(year, month)) return undefined
  if (hour < 0 || hour > 23 || minute < 0 || minute > 59 || second < 0 || second > 59) return undefined
  if (millisecond < 0 || millisecond > 999) return undefined
  const ms = Date.UTC(year, month - 1, day, hour, minute, second, millisecond) - offsetMinutes * 60_000
  if (!Number.isFinite(ms) || ms < MIN_UNIX_EPOCH_SECONDS * 1000 || ms > MAX_UNIX_EPOCH_MS) return undefined
  return ms
}

export function msToIsoUtc(ms: number): string | undefined {
  if (!Number.isFinite(ms)) return undefined
  const rounded = Math.floor(ms + 0.5)
  if (rounded < MIN_UNIX_EPOCH_SECONDS * 1000 || rounded > MAX_UNIX_EPOCH_MS) return undefined
  const date = new Date(rounded)
  return Number.isNaN(date.getTime()) ? undefined : date.toISOString()
}

export function resolveObservedAt(options?: QuotaObservationOptions): string {
  return nonEmptyString(options?.observedAt) ?? nowIso()
}

export function parseTimestampMs(value: unknown): number | undefined {
  if (typeof value === "number") {
    if (!Number.isFinite(value) || value < MIN_UNIX_EPOCH_SECONDS) return undefined
    const ms = value >= 1e12 ? value : value * 1000
    const rounded = Math.floor(ms + 0.5)
    return rounded >= MIN_UNIX_EPOCH_SECONDS * 1000 && rounded <= MAX_UNIX_EPOCH_MS ? rounded : undefined
  }
  if (typeof value !== "string") return undefined
  const trimmed = value.trim()
  if (!trimmed || trimmed.length > 64) return undefined
  if (/^[0-9]{10,13}$/.test(trimmed)) {
    return parseTimestampMs(Number(trimmed))
  }
  const match = ISO_TIMESTAMP_PATTERN.exec(trimmed)
  if (!match) return undefined
  const year = Number(match[1])
  const month = Number(match[2])
  const day = Number(match[3])
  const hour = Number(match[4])
  const minute = Number(match[5])
  const second = match[6] ? Number(match[6]) : 0
  const frac = match[7] ? Number(match[7].slice(0, 3).padEnd(3, "0")) : 0
  const tz = match[8]!.toUpperCase()
  let offsetMinutes = 0
  if (tz !== "Z" && tz !== "UTC" && tz !== "GMT") {
    const sign = tz[0] === "-" ? -1 : 1
    const digits = tz.slice(1).replace(":", "")
    const tzHours = Number(digits.slice(0, 2))
    const tzMins = Number(digits.slice(2, 4))
    if (tzHours > 23 || tzMins > 59) return undefined
    offsetMinutes = sign * (tzHours * 60 + tzMins)
  }
  return buildValidatedUtcMs(year, month, day, hour, minute, second, frac, offsetMinutes)
}

export function normalizeIsoTimestamp(value: unknown): string | undefined {
  const ms = parseTimestampMs(value)
  return ms === undefined ? undefined : msToIsoUtc(ms)
}

function parseUtcNamedDateMatch(
  monthName: string,
  dayStr: string,
  yearStr: string,
  hourStr: string,
  minuteStr: string,
  secondStr: string | undefined,
  ampm: string | undefined,
): string | undefined {
  const month = MONTH_NAMES[monthName.toLowerCase()]
  if (!month) return undefined
  const day = Number(dayStr)
  const year = Number(yearStr)
  let hour = Number(hourStr)
  const minute = Number(minuteStr)
  const second = secondStr ? Number(secondStr) : 0
  if (ampm) {
    if (hour < 1 || hour > 12) return undefined
    const meridiem = ampm.toLowerCase()
    if (meridiem === "am") hour = hour === 12 ? 0 : hour
    else hour = hour === 12 ? 12 : hour + 12
  }
  const ms = buildValidatedUtcMs(year, month, day, hour, minute, second, 0, 0)
  return ms === undefined ? undefined : msToIsoUtc(ms)
}

export function parseUtcDateTimeFromText(text: string): string | undefined {
  const bounded = boundDiagnosticText(text)
  const isoMatch = ISO_IN_TEXT_PATTERN.exec(bounded)
  if (isoMatch) {
    const parsed = normalizeIsoTimestamp(isoMatch[1])
    if (parsed) return parsed
  }
  const mdy = NAMED_MONTH_UTC_PATTERN.exec(bounded)
  if (mdy) {
    const parsed = parseUtcNamedDateMatch(mdy[1]!, mdy[2]!, mdy[3]!, mdy[4]!, mdy[5]!, mdy[6], mdy[7])
    if (parsed) return parsed
  }
  const dmy = DAY_MONTH_UTC_PATTERN.exec(bounded)
  if (dmy) {
    const parsed = parseUtcNamedDateMatch(dmy[2]!, dmy[1]!, dmy[3]!, dmy[4]!, dmy[5]!, dmy[6], dmy[7])
    if (parsed) return parsed
  }
  return undefined
}

export function parseRelativeResetFromText(text: string, observedAt: string): string | undefined {
  const baseMs = parseTimestampMs(observedAt)
  if (baseMs === undefined) return undefined
  const cue = RESET_DURATION_CUE_PATTERN.exec(boundDiagnosticText(text))
  if (!cue) return undefined
  let remainder = cue[1]!.trim()
  let totalSeconds = 0
  let matchedAny = false
  while (remainder) {
    const token = DURATION_TOKEN_PATTERN.exec(remainder)
    if (!token) break
    const amount = Number(token[1])
    const unit = token[2]!.toLowerCase()
    if (!Number.isSafeInteger(amount) || amount < 0) return undefined
    if (unit.startsWith("d")) totalSeconds += amount * 86_400
    else if (unit.startsWith("h")) totalSeconds += amount * 3_600
    else if (unit.startsWith("m")) totalSeconds += amount * 60
    else totalSeconds += amount
    matchedAny = true
    remainder = remainder.slice(token[0].length)
  }
  if (!matchedAny || totalSeconds <= 0 || totalSeconds > MAX_RELATIVE_RESET_SECONDS) return undefined
  return msToIsoUtc(baseMs + totalSeconds * 1000)
}

export function parseUtilizationPercent(
  value: unknown,
  scale: "auto" | "ratio" | "percent" = "auto",
): number | undefined {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) return undefined
  if (scale === "ratio") {
    return value <= 1 ? roundPercent(value * 100) : undefined
  }
  if (scale === "percent") {
    return value <= 100 ? roundPercent(value) : undefined
  }
  if (value <= 1) return roundPercent(value * 100)
  if (value <= 100) return roundPercent(value)
  return undefined
}

export function sanitizeModelIdentifier(value: unknown, allowBareFamily = true): string | undefined {
  const text = nonEmptyString(value)
  if (!text || text.length > 80) return undefined
  const cleaned = text.replace(/^[("'`[]+|[.,;:!?)`'"\]]+$/g, "")
  if (!cleaned || cleaned.length > 64 || cleaned.includes("_")) return undefined
  const pattern = allowBareFamily ? ALLOWLISTED_MODEL_ID_PATTERN : ALLOWLISTED_TEXT_MODEL_ID_PATTERN
  if (!pattern.test(cleaned)) return undefined
  return cleaned.toLowerCase()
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
