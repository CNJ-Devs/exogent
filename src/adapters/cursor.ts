import { isObject } from "../core/errors.js"
import { parseCliEnvelope, parseCliEnvelopes, UnsupportedCapabilityError } from "../core/index.js"
import { runListModelsCommand } from "./child.js"
import { applyToggles, capabilities, flags, flagValue, option, outputFormat, toggle } from "./flags.js"
import { healthCheck } from "./health.js"
import { readMessage } from "./messages.js"
import { firstString } from "./output.js"
import { mergeProbeEnv, probeCliHelpSync, resolveExecutablePath, stripAnsi, stripZeroWidth } from "./probe.js"
import {
  boundDiagnosticText, clampPercent, classifyQuotaDiagnostic, complementPercent, epochToIso, formatBalance,
  isQuotaAborted, isUnknownSubcommandText, MAX_PASSIVE_DIAGNOSTIC_CHARS, msToIsoUtc, nonEmptyString,
  normalizeIsoTimestamp, nowIso, parseRelativeResetFromText, parseTimestampMs, parseUtcDateTimeFromText,
  parseUtilizationPercent, prepareQuotaLaunch, probeQuotaHelpAsync, quotaError, quotaUnavailable,
  quotaUnsupported, redactSensitiveTextForModelScan, resolveObservedAt, roundPercent, runQuotaCli,
  sanitizeModelIdentifier, slugifyWindowId, truncateAtTokenBoundary, validateQuotaOptions,
} from "./quota.js"
import type {
  AdapterProfile, CapabilitiesContext, DiscoveredModel, InvocationContext, OneshotCliAdapter,
  QuotaCredits, QuotaObservation, QuotaObservationOptions, QuotaProbeResult, QuotaWindow,
} from "./types.js"

const cursorApiKeyEnvVars = ["CURSOR_API_KEY", "GROK_BUILD_API_KEY", "XAI_API_KEY"] as const
const cursorCommandFallbacks = ["cursor-agent", "agent", "grok"] as const
const defaultUnifiedCursorEfforts = ["low", "medium", "high", "xhigh"] as const
const noLoginPattern = /\b(?:not (?:logged in|authenticated)|(?:log ?in|sign in) required|please (?:run \/?login|log ?in|sign in))\b/i
const rejectedAuthPattern = /\b(?:http\s*40[13]|401|403|invalid (?:api )?(?:key|token|credentials?)|api key (?:is )?(?:invalid|expired|revoked|rejected)|bad (?:api )?key|authentication failed|auth(?:entication)? (?:error|rejected|denied)|failed to authenticate|unauthorized|unauthenticated|forbidden|access denied|permission denied|not authorized|revoked|expired)\b/i
const statusLinePattern = /^(?:available models|default model:|you are logged in|loading\b|fetching\b|tip:|usage:|error:|warning:|[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏])/i

interface CursorCliCapabilities {
  hasHelp: boolean
  isUnified: boolean
  permissionModeChoices: readonly string[] | undefined
  supportsCwd: boolean
  supportsForce: boolean
  supportsTrust: boolean
  supportsIncludePartialMessages: boolean
  supportsStreamPartialOutput: boolean
  effortFlag: "--reasoning-effort" | "--effort" | undefined
  supportedEfforts: readonly string[]
}

export function resolveCursorCommand(profile: AdapterProfile, env: NodeJS.ProcessEnv = process.env): string {
  if (profile.command !== undefined) return profile.command
  const merged = mergeProbeEnv(env, profile.env)
  for (const candidate of cursorCommandFallbacks) {
    if (resolveExecutablePath(candidate, merged)) return candidate
  }
  return "cursor-agent"
}

function hasCursorApiKey(env: Record<string, string | undefined>): boolean {
  return cursorApiKeyEnvVars.some(key => {
    const value = env[key]
    return typeof value === "string" && value.trim().length > 0
  })
}

function isUnauthenticatedSessionOnly(text: string, payload: Record<string, unknown> | undefined): boolean {
  if (rejectedAuthPattern.test(text)) return false
  if (payload?.loggedIn === false || payload?.authenticated === false) {
    return typeof payload.error !== "string" && typeof payload.code !== "string"
  }
  return noLoginPattern.test(text)
}

function parseOptionChoices(help: string, optionName: string): string[] | undefined {
  const escaped = optionName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
  const block = new RegExp(
    `(?:^|\\n)\\s*(?:-\\w,\\s*)?${escaped}\\b[\\s\\S]*?(?=\\n\\s*(?:-\\w|--[a-zA-Z0-9])|\\n\\s*\\n|$)`,
  ).exec(help)
  if (!block) return undefined
  const choicesMatch = /(?:\[possible values:\s*([^\]]+)\]|\(choices:\s*([^)]+)\))/i.exec(block[0])
  const rawChoices = choicesMatch?.[1] ?? choicesMatch?.[2]
  if (!rawChoices) return undefined
  const choices = [...rawChoices.matchAll(/"([^"]+)"|'([^']+)'|([a-zA-Z0-9_-]+)/g)]
    .map(match => match[1] ?? match[2] ?? match[3]!)
    .filter(Boolean)
  return choices.length ? choices : undefined
}

function parseCursorHelp(help: string | undefined): CursorCliCapabilities {
  const hasHelp = help !== undefined && /(?:^|[\s,])--(?:output-format|sandbox|workspace|permission-mode|cwd)\b/.test(help)
  if (!hasHelp) {
    return {
      hasHelp: false,
      isUnified: false,
      permissionModeChoices: undefined,
      supportsCwd: false,
      supportsForce: true,
      supportsTrust: true,
      supportsIncludePartialMessages: false,
      supportsStreamPartialOutput: true,
      effortFlag: undefined,
      supportedEfforts: [],
    }
  }
  const isUnified = /(?:^|[\s,])--permission-mode\b/.test(help)
  const supportsReasoningEffort = /(?:^|[\s,])--reasoning-effort\b/.test(help)
  const supportsEffort = /(?:^|[\s,])--effort\b/.test(help)
  const effortFlag = supportsReasoningEffort ? "--reasoning-effort" : supportsEffort ? "--effort" : undefined
  const parsedEfforts = effortFlag ? parseOptionChoices(help, effortFlag) : undefined
  return {
    hasHelp: true,
    isUnified,
    permissionModeChoices: isUnified ? parseOptionChoices(help, "--permission-mode") : undefined,
    supportsCwd: /(?:^|[\s,])--cwd\b/.test(help),
    supportsForce: /(?:^|[\s,])(?:-f|--force)\b/.test(help),
    supportsTrust: /(?:^|[\s,])--trust\b/.test(help),
    supportsIncludePartialMessages: /(?:^|[\s,])--include-partial-messages\b/.test(help),
    supportsStreamPartialOutput: /(?:^|[\s,])--stream-partial-output\b/.test(help),
    effortFlag,
    supportedEfforts: effortFlag ? (parsedEfforts ?? defaultUnifiedCursorEfforts) : [],
  }
}

function probeCursorCapabilities(profile: AdapterProfile, context: CapabilitiesContext = {}): CursorCliCapabilities {
  let help = context.cliHelp
  if (help === undefined && !context.skipCliProbe) {
    const env = context.probeEnv ?? mergeProbeEnv(process.env, profile.env)
    const command = resolveCursorCommand(profile, env)
    help = probeCliHelpSync(command, ["--help"], {
      commandArgs: profile.commandArgs, env, cwd: context.cwd,
    })?.text
  }
  return parseCursorHelp(help)
}

function cursorCapabilities(context: InvocationContext): CursorCliCapabilities {
  return probeCursorCapabilities(context.profile, {
    cwd: context.cwd,
    probeEnv: context.probeEnv,
    skipCliProbe: context.skipCliProbe,
    cliHelp: context.cliHelp,
  })
}

export function parseCursorModels(lines: readonly string[]): DiscoveredModel[] {
  const models: DiscoveredModel[] = []
  const seen = new Set<string>()
  for (const rawLine of lines) {
    const line = stripZeroWidth(stripAnsi(rawLine)).trim()
    if (!line || statusLinePattern.test(line)) continue

    let id: string
    let rawLabel = ""
    let isDefault = false

    const bullet = /^([*-])\s+(\S+)(?:\s+(.*))?$/.exec(line)
    if (bullet) {
      const marker = bullet[1]!
      id = bullet[2]!
      const rest = (bullet[3] ?? "").trim()
      if (id.endsWith(":")) continue
      isDefault = marker === "*"
      if (rest.startsWith("- ")) {
        rawLabel = rest.slice(2).trim()
      } else if (rest) {
        if (!/^(?:\((?:default|current)\)\s*)+$/i.test(rest)) continue
        rawLabel = rest
      }
    } else {
      const sep = line.indexOf(" - ")
      if (sep <= 0) continue
      id = line.slice(0, sep).trim()
      rawLabel = line.slice(sep + 3).trim()
    }

    if (!id || !/^[a-z0-9][a-z0-9._:/[\]=,-]*$/i.test(id) || seen.has(id)) continue
    seen.add(id)
    if (/\(default\)/i.test(rawLabel)) isDefault = true
    const label = rawLabel
      .replace(/\s*\((?:default|current)\)\s*/gi, " ")
      .replace(/\s+/g, " ")
      .trim()
    models.push({
      id,
      ...(label ? { label } : {}),
      ...(isDefault ? { default: true } : {}),
    })
  }
  return models
}

const cursorUsageUnsupportedNote = "Cursor CLI does not support the usage subcommand."

const cursorNonErrorTypes = new Set([
  "assistant", "user", "system", "thinking", "stream_event", "tool_call", "tool_use",
  "tool_result", "tool_event", "progress", "turn.started", "turn_started",
  "turn.completed", "turn_completed", "thread.started", "step_start",
])
const cursorErrorTypePattern = /^(?:error|rate_limit_event|quota_limit|turn[._]failed)$/i
const cursorErrorMarkerPattern = /^(?:error(?:[_-].*)?|failed|failure|rejected|limited|quota_exhausted|rate_limit(?:_exceeded)?|3p_limit(?:_reached)?|third_party_(?:model_)?(?:limit|cap|quota)(?:_(?:reached|exceeded|exhausted|hit))?)$/i
const cursor3pLimitCodePattern = /^(?:3p|third[_-]?party)[_-]?(?:model[_-]?)?(?:limit|cap|quota|rate[_-]?limit)(?:[_-]?(?:reached|exceeded|exhausted|hit))?$/i
const cursorLimitCodePattern = /^(?:429|quota_exhausted|rate_limit(?:_exceeded)?|limit_reached)$/i
const cursorNonQuotaErrorCodePattern = /^(?:401|403|502|503|504|needs_auth|permission_denied|transient_network|model_unsupported|context_overflow|unauthorized|forbidden|timeout|timed_out)$/i
const cursorNonQuotaErrorTextPattern = /\b(?:http[ \t]*40[13]|401[ \t]+unauthorized|403[ \t]+forbidden|unauthorized|unauthenticated|forbidden|access[ \t]+denied|permission[ \t]+denied|invalid[ \t]+api[ \t]+key|authentication[ \t]+(?:failed|required)|not[ \t]+(?:logged[ \t]+in|authenticated)|network[ \t]+(?:error|timeout|failure)|timed?[ \t]*out|econnrefused|econnreset|enotfound|etimedout|connection[ \t]+(?:reset|refused|closed|failed)|socket[ \t]+hang[ \t]+up)\b/i
const cursor3pPoolPattern = /^(?:3p|third[_ -]?party|external[_ -]?models?|claude[_ -]?(?:and[_ -]?)?gpt)$/i
const cursor3pTextPattern = /\b(?:3p|third[- ]party)\b/i
const cursor3pProviderOrModelPattern = /\b(?:claude(?:-[a-z0-9][a-z0-9.-]*)?|anthropic|gpt-(?:4o|[0-9][a-z0-9.-]*)|chatgpt-4o(?:-latest)?|openai|gemini(?:-[a-z0-9][a-z0-9.-]*)?|o[1-9](?:-[a-z0-9][a-z0-9.-]*)?)\b/i
const cursorFirstPartyOnlyPattern = /\b(?:grok(?:-[a-z0-9._-]+)?|cursor[ \t]+(?:pro|business|enterprise|team|plan))\b/i
const cursorQuotaLimitTextPattern = /\b(?:rate[ \t]+limit(?:ed|s?[ \t]+(?:reached|exceeded|exhausted|hit))|too[ \t]+many[ \t]+requests|http[ \t]*429|(?:quota|usage[ \t]+limit|model[ \t]+(?:limit|cap|quota)|(?:3p|third[- ]party)[ \t]+(?:[a-z0-9._()-]+[ \t]+){0,3}(?:limit|cap|quota|allowance)|limit|cap|allowance)[ \t]+(?:reached|exceeded|exhausted|hit)|(?:reached|exceeded|exhausted|hit)[ \t]+(?:your[ \t]+|the[ \t]+)?(?:[a-z0-9._()-]+[ \t]+){0,4}(?:limit|cap|quota|allowance))\b/i

interface ExtractedCursorDiagnostic {
  texts: string[]
  codes: string[]
  rawPool?: unknown
  rawModel?: unknown
  rawResetsAt?: unknown
  rawRetryAfter?: unknown
  rawWindow?: unknown
  rawUsedPercent?: unknown
  rawRemainingPercent?: unknown
  rawUtilization?: unknown
}

function clipCursorRawText(value: string): string {
  const capped = truncateAtTokenBoundary(value, MAX_PASSIVE_DIAGNOSTIC_CHARS)
  return stripZeroWidth(stripAnsi(capped)).trim()
}

function collectCursorErrorFields(obj: Record<string, unknown>, out: ExtractedCursorDiagnostic, depth = 0): void {
  if (depth > 3) return
  for (const key of ["message", "detail", "result", "response", "reason"] as const) {
    const val = obj[key]
    if (typeof val === "string") {
      const cleaned = clipCursorRawText(val)
      if (cleaned) out.texts.push(cleaned)
    }
  }
  for (const key of ["code", "subtype", "status", "statusCode", "status_code"] as const) {
    const val = obj[key]
    if (typeof val === "string" && val.trim()) out.codes.push(val.trim())
    else if (typeof val === "number" && Number.isFinite(val)) out.codes.push(String(val))
  }
  for (const key of ["pool", "quotaPool", "quota_pool", "limitPool", "limit_pool", "bucket", "tier"] as const) {
    if (out.rawPool === undefined && obj[key] !== undefined && obj[key] !== null) out.rawPool = obj[key]
  }
  for (const key of ["model", "modelId", "model_id"] as const) {
    if (out.rawModel === undefined && obj[key] !== undefined && obj[key] !== null) out.rawModel = obj[key]
  }
  for (const key of ["resetsAt", "resets_at", "resetAt", "reset_at"] as const) {
    if (out.rawResetsAt === undefined && obj[key] !== undefined && obj[key] !== null) out.rawResetsAt = obj[key]
  }
  for (const key of ["retryAfterSeconds", "retry_after_seconds", "retryAfter", "retry_after"] as const) {
    if (out.rawRetryAfter === undefined && obj[key] !== undefined && obj[key] !== null) out.rawRetryAfter = obj[key]
  }
  for (const key of ["window", "period"] as const) {
    if (out.rawWindow === undefined && obj[key] !== undefined && obj[key] !== null) out.rawWindow = obj[key]
  }
  for (const key of ["usedPercent", "used_percent"] as const) {
    if (out.rawUsedPercent === undefined && obj[key] !== undefined && obj[key] !== null) out.rawUsedPercent = obj[key]
  }
  for (const key of ["remainingPercent", "remaining_percent"] as const) {
    if (out.rawRemainingPercent === undefined && obj[key] !== undefined && obj[key] !== null) {
      out.rawRemainingPercent = obj[key]
    }
  }
  if (out.rawUtilization === undefined && obj.utilization !== undefined && obj.utilization !== null) {
    out.rawUtilization = obj.utilization
  }

  for (const key of ["error", "data"] as const) {
    const nested = obj[key]
    if (typeof nested === "string") {
      const cleaned = clipCursorRawText(nested)
      if (cleaned) out.texts.push(cleaned)
    } else if (isObject(nested)) {
      collectCursorErrorFields(nested, out, depth + 1)
    }
  }
  if (Array.isArray(obj.errors)) {
    for (const item of obj.errors.slice(0, 4)) {
      if (typeof item === "string") {
        const cleaned = clipCursorRawText(item)
        if (cleaned) out.texts.push(cleaned)
      } else if (isObject(item)) collectCursorErrorFields(item, out, depth + 1)
    }
  }
}

function isCursorErrorEnvelope(envelope: Record<string, unknown>): boolean {
  const type = typeof envelope.type === "string" ? envelope.type.trim().toLowerCase() : ""
  if (cursorNonErrorTypes.has(type)) return false
  if (envelope.is_error === false || envelope.isError === false || envelope.ok === true || envelope.success === true) {
    return false
  }
  if (cursorErrorTypePattern.test(type)) return true
  if (envelope.is_error === true || envelope.isError === true || envelope.ok === false || envelope.success === false) {
    return true
  }
  if (envelope.error !== undefined && envelope.error !== null && envelope.error !== false && envelope.error !== "") {
    return true
  }
  if (Array.isArray(envelope.errors) && envelope.errors.length > 0) return true
  for (const key of ["subtype", "status", "code", "statusCode", "status_code"] as const) {
    const val = envelope[key]
    if (typeof val === "number" && (val === 429 || (val >= 400 && val < 600))) return true
    if (typeof val === "string" && (cursorErrorMarkerPattern.test(val.trim()) || /^[45]\d\d$/.test(val.trim()))) {
      return true
    }
  }
  return false
}

function parseCursorRetryAfter(value: unknown, observedAt: string): string | undefined {
  if (typeof value === "number") {
    if (!Number.isFinite(value) || value <= 0) return undefined
    if (value >= 946_684_800) return normalizeIsoTimestamp(value)
    if (value > 366 * 86_400) return undefined
    const baseMs = parseTimestampMs(observedAt)
    if (baseMs === undefined) return undefined
    return msToIsoUtc(baseMs + value * 1000)
  }
  if (typeof value === "string") {
    const trimmed = value.trim()
    if (!trimmed || trimmed.length > 64) return undefined
    if (/^[0-9]{1,13}(?:\.[0-9]{1,6})?$/.test(trimmed)) return parseCursorRetryAfter(Number(trimmed), observedAt)
    return normalizeIsoTimestamp(trimmed) ?? parseRelativeResetFromText(`retry after ${trimmed}`, observedAt)
  }
  return undefined
}

function inferCursor3pWindow(rawWindow: unknown, text: string): string | undefined {
  const candidate = typeof rawWindow === "string" ? rawWindow.trim().toLowerCase() : ""
  if (candidate === "5h" || /^5[- _]?hour$/.test(candidate)) return "5h"
  if (candidate === "daily" || candidate === "day") return "daily"
  if (candidate === "weekly" || candidate === "7d" || /^7[- _]?day$/.test(candidate)) return "weekly"
  if (candidate === "monthly" || candidate === "month") return "monthly"
  if (/\b(?:5[- ]?hour|5h)\b/i.test(text)) return "5h"
  if (/\bdaily\b/i.test(text)) return "daily"
  if (/\b(?:weekly|7[- ]?day)\b/i.test(text)) return "weekly"
  if (/\bmonthly\b/i.test(text)) return "monthly"
  return undefined
}

function formatCursor3pWindowLabel(windowCadence: string | undefined, model: string | undefined): string {
  const prefix = windowCadence === "5h"
    ? "5-hour third-party model limit"
    : windowCadence
      ? `${windowCadence[0]!.toUpperCase()}${windowCadence.slice(1)} third-party model limit`
      : "Third-party model limit"
  return model ? `${prefix} (${model})` : prefix
}

function isFirstPartyGrokModel(model: string): boolean {
  return model === "grok" || model.startsWith("grok-") || model.startsWith("xai/") || model.startsWith("x-ai/")
}

function sanitizeCursor3pModel(value: unknown, allowBareFamily = true): string | undefined {
  const cleaned = sanitizeModelIdentifier(value, allowBareFamily)
  if (!cleaned || isFirstPartyGrokModel(cleaned)) return undefined
  return cleaned
}

function splitCursorDiagnosticClauses(text: string): string[] {
  return text
    .split(/(?:\.(?=\s|$)|[!?;\r\n])+/)
    .map(clause => boundDiagnosticText(clause))
    .filter(Boolean)
}

function extractCursor3pModelFromText(text: string): string | undefined {
  const redacted = redactSensitiveTextForModelScan(text)
  if (!redacted) return undefined
  for (const rawToken of redacted.split(/[ \t,;]+/)) {
    if (!rawToken || rawToken.includes("@")) continue
    const unwrapped = rawToken.replace(/^[("'`[]+/, "")
    const candidate = /^model[:=]/i.test(unwrapped) ? unwrapped.slice(6) : unwrapped
    if (candidate.includes("=") || candidate.includes(":")) continue
    const cleaned = sanitizeCursor3pModel(candidate, false)
    if (cleaned) return cleaned
  }
  return undefined
}

function extractCursor3pModel(rawModel: unknown, clauses: readonly string[], fullText: string): string | undefined {
  const fromField = sanitizeCursor3pModel(rawModel, true)
  if (fromField) return fromField
  for (const text of [...clauses, fullText]) {
    if (!text) continue
    const found = extractCursor3pModelFromText(text)
    if (found) return found
  }
  return undefined
}

/**
 * Parse a passive, non-sensitive third-party (3P) model/pool quota-limit observation from
 * official Cursor / Grok Build error envelopes or diagnostic stderr output.
 */
export function parseCursorQuotaLimitObservation(
  input: unknown,
  options?: QuotaObservationOptions,
): QuotaObservation | undefined {
  const observedAt = resolveObservedAt(options)
  let envelope: Record<string, unknown> | undefined
  let plainText: string | undefined

  if (typeof input === "string") {
    const trimmed = input.trimStart()
    if (!trimmed) return undefined
    if (trimmed.startsWith("{")) {
      const parsed = parseCliEnvelope(trimmed)
      if (!parsed) return undefined
      envelope = parsed
    } else {
      const cleaned = clipCursorRawText(input)
      if (!cleaned) return undefined
      if (cleaned.startsWith("{")) {
        const parsed = parseCliEnvelope(cleaned)
        if (!parsed) return undefined
        envelope = parsed
      } else {
        plainText = cleaned
      }
    }
  } else if (isObject(input)) {
    envelope = input
  } else {
    return undefined
  }

  const extracted: ExtractedCursorDiagnostic = { texts: [], codes: [] }
  if (envelope) {
    if (!isCursorErrorEnvelope(envelope)) return undefined
    collectCursorErrorFields(envelope, extracted)
  } else if (plainText) {
    extracted.texts.push(plainText)
  }

  const rawJoined = extracted.texts.join("\n").trim()
  const rawCapped = truncateAtTokenBoundary(rawJoined, MAX_PASSIVE_DIAGNOSTIC_CHARS)
  const combinedText = boundDiagnosticText(rawCapped)
  const redactedFullText = redactSensitiveTextForModelScan(rawCapped)
  const textWithoutContextLimit = redactedFullText.replace(/\bcontext[ \t]+(?:window|length|token)[ \t]+limit\b/gi, " ")

  // Reject auth, permission, and network/timeout errors before checking 3P quota patterns.
  if (extracted.codes.some(code => cursorNonQuotaErrorCodePattern.test(code))) return undefined
  if (cursorNonQuotaErrorTextPattern.test(combinedText)) return undefined

  const has3pCode = extracted.codes.some(code => cursor3pLimitCodePattern.test(code))
  const hasLimitCode = has3pCode || extracted.codes.some(code => cursorLimitCodePattern.test(code))
  const rawPoolStr = typeof extracted.rawPool === "string" ? extracted.rawPool.trim() : ""
  const has3pPool = Boolean(rawPoolStr && cursor3pPoolPattern.test(rawPoolStr))
  const structured3pModel = sanitizeCursor3pModel(extracted.rawModel)
  const hasStructured3p = has3pCode || has3pPool || structured3pModel !== undefined

  // Redact full bounded text BEFORE splitting clauses so punctuation inside emails (e.g. '!' in local-part)
  // can never detach a model-shaped username fragment from its '@domain' context.
  const clauses = splitCursorDiagnosticClauses(redactedFullText)
  const matchingClauses = clauses.filter(clause => {
    const cleaned = clause.replace(/\bcontext[ \t]+(?:window|length|token)[ \t]+limit\b/gi, " ")
    if (!cursorQuotaLimitTextPattern.test(cleaned)) return false
    const clauseHas3pWord = cursor3pTextPattern.test(cleaned)
    if (clauseHas3pWord) return true
    if (cursorFirstPartyOnlyPattern.test(cleaned)) return false
    return cursor3pProviderOrModelPattern.test(cleaned)
  })

  const hasLimitText = cursorQuotaLimitTextPattern.test(textWithoutContextLimit)
  const matchedViaStructured = hasStructured3p && (hasLimitCode || hasLimitText)
  const matchedViaClause = matchingClauses.length > 0
  if (!matchedViaStructured && !matchedViaClause) return undefined

  const model = extractCursor3pModel(
    extracted.rawModel,
    matchingClauses,
    hasStructured3p ? redactedFullText : "",
  )

  // Fail closed when structured numeric/timestamp fields are explicitly present but invalid.
  let resetsAt: string | undefined
  if (extracted.rawResetsAt !== undefined) {
    resetsAt = normalizeIsoTimestamp(extracted.rawResetsAt)
    if (resetsAt === undefined) return undefined
  }
  if (extracted.rawRetryAfter !== undefined) {
    const parsedRetry = parseCursorRetryAfter(extracted.rawRetryAfter, observedAt)
    if (parsedRetry === undefined) return undefined
    resetsAt ??= parsedRetry
  }

  let usedPercent: number | undefined
  if (extracted.rawUsedPercent !== undefined) {
    usedPercent = parseUtilizationPercent(extracted.rawUsedPercent, "percent")
    if (usedPercent === undefined) return undefined
  }
  if (extracted.rawRemainingPercent !== undefined) {
    const rem = parseUtilizationPercent(extracted.rawRemainingPercent, "percent")
    if (rem === undefined) return undefined
    usedPercent ??= complementPercent(rem)
  }
  if (extracted.rawUtilization !== undefined) {
    const pct = parseUtilizationPercent(extracted.rawUtilization, "auto")
    if (pct === undefined) return undefined
    usedPercent ??= pct
  }

  resetsAt ??= parseUtcDateTimeFromText(combinedText) ?? parseRelativeResetFromText(combinedText, observedAt)
  const finalUsedPercent = usedPercent ?? 100
  const finalRemainingPercent = complementPercent(finalUsedPercent)
  const windowCadence = inferCursor3pWindow(extracted.rawWindow, combinedText)
  const windowId = slugifyWindowId("third-party", model, windowCadence)
  const note = model
    ? `Third-party model quota limit reached for ${model}.`
    : "Third-party model quota limit reached."

  return {
    provider: "cursor",
    source: "cursor_3p_limit",
    observedAt,
    status: "limited",
    limited: true,
    pool: "third_party",
    ...(model !== undefined && { model }),
    ...(resetsAt !== undefined && { resetsAt }),
    windows: [
      {
        id: windowId,
        label: formatCursor3pWindowLabel(windowCadence, model),
        group: "Third-party models",
        ...(windowCadence !== undefined && { window: windowCadence }),
        usedPercent: finalUsedPercent,
        remainingPercent: finalRemainingPercent,
        ...(resetsAt !== undefined && { resetsAt }),
      },
    ],
    note,
  }
}

function parseCursorUsageHelp(help: string): { supported: boolean; supportsJson: boolean } {
  if (isUnknownSubcommandText(help)) return { supported: false, supportsJson: false }
  const looksTopLevel = /(?:^|[\s,])--(?:output-format|sandbox|workspace|permission-mode)\b/.test(help)
    && !/usage:\s*\S+\s+usage\b/i.test(help)
  if (looksTopLevel) return { supported: false, supportsJson: false }
  const confirmsUsage = /usage:\s*\S+\s+usage\b/i.test(help)
    || /\busage limit\b/i.test(help)
    || /(?:^|[\s,])--json\b/.test(help)
  if (!confirmsUsage) return { supported: false, supportsJson: false }
  return { supported: true, supportsJson: /(?:^|[\s,])--json\b/.test(help) }
}

function formatCursorPeriodLabel(period: string | undefined): string {
  if (!period) return "Usage limit"
  const lower = period.toLowerCase()
  if (lower === "5h") return "5-hour limit"
  return `${lower[0]!.toUpperCase()}${lower.slice(1)} limit`
}

export function parseCursorQuotaJson(
  payload: Record<string, unknown>,
  checkedAt = nowIso(),
): QuotaProbeResult | undefined {
  const status = nonEmptyString(payload.status)?.toLowerCase()
  if (status && status !== "ok" && status !== "success") return undefined

  const plan = nonEmptyString(payload.plan)
  const rawUsed = clampPercent(payload.usedPercent)
  const rawRemaining = clampPercent(payload.remainingPercent)
  const period = nonEmptyString(payload.period)?.toLowerCase()
  const resetsAt = epochToIso(payload.resetsAt)

  let credits: QuotaCredits | undefined
  if (isObject(payload.payAsYouGo)) {
    const mode = nonEmptyString(payload.payAsYouGo.mode)?.toLowerCase()
    if (mode === "enabled" || mode === "unlimited") {
      const balance = formatBalance(payload.payAsYouGo.balance)
      credits = {
        hasCredits: true,
        unlimited: mode === "unlimited",
        ...(balance !== undefined && { balance }),
      }
    }
  }

  const windows: QuotaWindow[] = []
  let rawExhausted = false
  if (rawUsed !== undefined || rawRemaining !== undefined) {
    const usedPercent = rawUsed !== undefined
      ? roundPercent(rawUsed)
      : complementPercent(roundPercent(rawRemaining!))
    const remainingPercent = complementPercent(usedPercent)
    rawExhausted = rawUsed !== undefined ? rawUsed >= 100 : rawRemaining! <= 0
    const windowKey = period ?? "monthly"
    windows.push({
      id: windowKey,
      label: formatCursorPeriodLabel(period ?? "monthly"),
      window: windowKey,
      usedPercent,
      remainingPercent,
      ...(resetsAt !== undefined && { resetsAt }),
    })
  }

  if (!windows.length) {
    if (plan !== undefined && payload.partialFailure == null) {
      return {
        adapter: "cursor",
        status: "ok",
        kind: "plan_only",
        checkedAt,
        plan,
        windows: [],
        ...(credits !== undefined && { credits }),
      }
    }
    return undefined
  }

  return {
    adapter: "cursor",
    status: "ok",
    kind: "quota",
    checkedAt,
    ...(plan !== undefined && { plan }),
    exhausted: rawExhausted,
    windows,
    ...(credits !== undefined && { credits }),
  }
}

export function parseCursorQuotaText(rawText: string, checkedAt = nowIso()): QuotaProbeResult | undefined {
  const clean = stripZeroWidth(stripAnsi(rawText))
  const plan = nonEmptyString(/^\s*Plan:\s*(.+?)\s*$/im.exec(clean)?.[1])
  const resetsAt = nonEmptyString(/^\s*(?:Next\s+reset|Resets(?:\s+at)?):\s*(.+?)\s*$/im.exec(clean)?.[1])
  const limitMatch = /^\s*(Monthly|Weekly|Daily|Hourly|5[- ]?hour|Usage)\s+limit:\s*(\d+(?:\.\d+)?)\s*%(?:\s*(used|remaining))?/im.exec(clean)

  const windows: QuotaWindow[] = []
  let rawExhausted = false
  if (limitMatch) {
    const rawPeriod = limitMatch[1]!.toLowerCase()
    const period = /^5[- ]?hour$/.test(rawPeriod) ? "5h" : rawPeriod
    const rawNum = Number(limitMatch[2])
    if (Number.isFinite(rawNum)) {
      const pct = roundPercent(rawNum)
      const isRemaining = limitMatch[3]?.toLowerCase() === "remaining"
      const usedPercent = isRemaining ? complementPercent(pct) : pct
      const remainingPercent = isRemaining ? pct : complementPercent(pct)
      rawExhausted = isRemaining ? rawNum <= 0 : rawNum >= 100
      windows.push({
        id: period,
        label: formatCursorPeriodLabel(period),
        window: period,
        usedPercent,
        remainingPercent,
        ...(resetsAt !== undefined && { resetsAt }),
      })
    }
  }

  if (!windows.length) {
    if (!plan) return undefined
    return { adapter: "cursor", status: "ok", kind: "plan_only", checkedAt, plan, windows: [] }
  }

  return {
    adapter: "cursor",
    status: "ok",
    kind: "quota",
    checkedAt,
    ...(plan !== undefined && { plan }),
    exhausted: rawExhausted,
    windows,
  }
}

export const cursorAdapter: OneshotCliAdapter = {
  kind: "cursor",
  command: "cursor-agent",
  // Unified grok 2.0 rejects --json-schema under Cursor-managed login, so outputSchema stays false.
  capabilities: capabilities(),
  resolveCommand: resolveCursorCommand,
  parseQuotaObservation: parseCursorQuotaLimitObservation,
  capabilitiesFor(profile, _sessionId, context) {
    const caps = probeCursorCapabilities(profile, context)
    return caps.supportedEfforts.length ? capabilities(caps.supportedEfforts) : cursorAdapter.capabilities
  },
  checkHealth: healthCheck("cursor-agent", ["status"], "cursor", {
    resolveCommand: resolveCursorCommand,
    afterAuth({ auth, result, probeEnv }) {
      // Cursor / Grok CLI accepts CURSOR_API_KEY, GROK_BUILD_API_KEY, and XAI_API_KEY without an
      // interactive OAuth session, but explicit credential/key rejections must remain needs_auth.
      if (result.status === "needs_auth" && isUnauthenticatedSessionOnly(auth.text, auth.payload)) {
        if (hasCursorApiKey(probeEnv())) return { status: "ready", available: true }
      }
      return result
    },
  }),
  listModels(profile, options = {}) {
    return runListModelsCommand(
      "cursor",
      profile,
      options,
      commandEnv => ({
        command: options.spawnTransport
          ? (profile.command ?? cursorAdapter.command)
          : resolveCursorCommand(profile, commandEnv),
        args: ["models"],
      }),
      parseCursorModels,
    )
  },
  async probeQuota(profile, options = {}) {
    validateQuotaOptions(options)
    const checkedAt = nowIso()
    if (isQuotaAborted(options)) return quotaError("cursor", "quota", "Quota probe cancelled.", checkedAt)
    const launch = prepareQuotaLaunch("cursor", cursorAdapter.command, profile, options, resolveCursorCommand)
    if (!launch) return quotaUnavailable("cursor", "quota", "CLI unavailable.", checkedAt)

    const helpOutcome = await probeQuotaHelpAsync(launch, ["usage", "--help"], options)
    if (helpOutcome.status === "aborted") {
      return quotaError("cursor", "quota", "Quota probe cancelled.", checkedAt)
    }
    if (helpOutcome.status === "timed_out") {
      return quotaUnavailable("cursor", "quota", "Quota probe timed out.", checkedAt)
    }
    if (helpOutcome.status === "unavailable") {
      return quotaUnavailable("cursor", "quota", "CLI unavailable.", checkedAt)
    }
    if (helpOutcome.status === "failed") {
      return classifyQuotaDiagnostic("cursor", "quota", helpOutcome.text, checkedAt)
    }
    let supportsJson = true
    if (helpOutcome.status === "ok") {
      const caps = parseCursorUsageHelp(helpOutcome.text)
      if (!caps.supported) return quotaUnsupported("cursor", cursorUsageUnsupportedNote, checkedAt)
      supportsJson = caps.supportsJson
    }

    const args = supportsJson ? ["usage", "--json"] : ["usage"]
    const exit = await runQuotaCli(launch, args, options)
    if (exit.aborted) return quotaError("cursor", "quota", "Quota probe cancelled.", checkedAt)
    if (exit.timedOut) return quotaUnavailable("cursor", "quota", "Quota probe timed out.", checkedAt)
    if (exit.missingExecutable) return quotaUnavailable("cursor", "quota", "CLI unavailable.", checkedAt)

    const payload = parseCliEnvelopes(exit.stdout).at(-1)
    if (payload) {
      const parsed = parseCursorQuotaJson(payload, checkedAt)
      if (parsed) return parsed
      return classifyQuotaDiagnostic(
        "cursor", "quota", payload, checkedAt, cursorUsageUnsupportedNote,
        exit.exitCode === 0 ? "Invalid executor response." : undefined,
      )
    }

    if (exit.exitCode === 0) {
      const parsedText = parseCursorQuotaText(exit.stdout, checkedAt)
      if (parsedText) return parsedText
    }

    const combined = stripAnsi(exit.stdout + "\n" + exit.stderr).trim()
    if (exit.exitCode !== 0 && /\b(?:background service|daemon|leader)\b.*\b(?:not running|unavailable|failed|connect)\b/i.test(combined)) {
      return quotaUnavailable("cursor", "quota", "Cursor background service unavailable.", checkedAt)
    }
    if (exit.exitCode === 0) {
      return quotaError("cursor", "quota", "Invalid executor response.", checkedAt)
    }
    return classifyQuotaDiagnostic("cursor", "quota", combined, checkedAt, cursorUsageUnsupportedNote)
  },
  buildInvocation(context) {
    const { profile, model, effort, cwd, sandbox, sessionId, turn } = context
    const format = outputFormat(profile)
    const caps = cursorCapabilities(context)
    const managed = ["-p", "--output-format", format, ...flagValue(caps.supportsCwd ? "--cwd" : "--workspace", cwd)]
    if (sessionId) managed.push(...flagValue("--resume", sessionId))
    if (model) managed.push(...flagValue("--model", model))
    if (effort && caps.effortFlag) managed.push(...flagValue(caps.effortFlag, effort))

    if (caps.isUnified) {
      if (sandbox === "read-only") {
        managed.push("--permission-mode", "plan", "--sandbox", "enabled")
      } else if (sandbox === "danger-full-access") {
        managed.push("--permission-mode", "bypassPermissions", "--sandbox", "disabled")
      } else {
        if (caps.permissionModeChoices && !caps.permissionModeChoices.includes("auto")) {
          throw new UnsupportedCapabilityError(
            "Cursor CLI does not support --permission-mode auto for headless workspace-write; upgrade Cursor/Grok CLI or explicitly choose read-only or danger-full-access.",
          )
        }
        managed.push("--permission-mode", "auto", "--sandbox", "enabled")
      }
      if (format === "stream-json" && caps.supportsIncludePartialMessages) {
        managed.push("--include-partial-messages")
      }
    } else {
      if (sandbox === "read-only") managed.push("--mode", "plan")
      managed.push("--sandbox", sandbox === "danger-full-access" ? "disabled" : "enabled")
      if (sandbox !== "read-only" && caps.supportsForce) managed.push("--force")
      if (caps.supportsTrust) managed.push("--trust")
    }

    const composed = flags(profile.extraArgs, managed, [
      toggle("-p", "--print", "--single"),
      option("--output-format"),
      option("--cwd", "--workspace"),
      option("-r", "--resume"),
      option("-m", "--model"),
      option("--reasoning-effort", "--effort"),
      option("--permission-mode", "--mode"),
      option("--sandbox"),
      toggle("-f", "--force", "--yolo"),
      toggle("--always-approve"),
      toggle("--trust"),
      toggle("--include-partial-messages"),
      toggle("--stream-partial-output"),
    ], [turn.prompt])

    let args = applyToggles(
      composed,
      sandbox === "read-only" ? false : undefined,
      "-f", "--force", "--yolo", "--always-approve",
    )
    args = applyToggles(args, undefined, "--trust")
    if (caps.isUnified) {
      args = applyToggles(
        args,
        format === "stream-json" && caps.supportsIncludePartialMessages ? undefined : false,
        "--include-partial-messages",
      )
      args = applyToggles(
        args,
        format === "stream-json" && caps.supportsStreamPartialOutput ? undefined : false,
        "--stream-partial-output",
      )
    } else {
      args = applyToggles(args, format === "stream-json" ? undefined : false, "--stream-partial-output")
      args = applyToggles(
        args,
        format === "stream-json" && (!caps.hasHelp || caps.supportsIncludePartialMessages) ? undefined : false,
        "--include-partial-messages",
      )
    }
    return { args }
  },
  readEvent(record, sink) {
    if (record.type === "thinking") return true
    if (record.type === "tool_call") {
      const call = isObject(record.tool_call) ? record.tool_call : {}
      const name = firstString(record.name, Object.keys(call)[0]) ?? ""
      const failed = record.subtype === "failed" || record.is_error || record.error
      const phase = record.subtype === "started" ? "started" : failed ? "failed" : "completed"
      sink.tool(firstString(record.call_id, record.id) ?? "", name, phase)
      return true
    }
    // Unified grok 2.0 --include-partial-messages streams assistant text deltas with timestamp_ms
    // before emitting the assembled assistant message without timestamp_ms.
    if (record.type === "assistant" && typeof record.timestamp_ms === "number" && isObject(record.message)) {
      const { content } = record.message
      if (typeof content === "string") {
        sink.delta(content)
        return true
      }
      if (Array.isArray(content)) {
        for (const block of content) {
          if (!isObject(block)) continue
          if (block.type === "text" && typeof block.text === "string") sink.delta(block.text)
          if (block.type === "tool_use") sink.tool(firstString(block.id) ?? "", firstString(block.name) ?? "", "started")
          if (block.type === "tool_result") {
            sink.tool(firstString(block.tool_use_id) ?? "", firstString(block.name) ?? "", block.is_error ? "failed" : "completed")
          }
        }
        return true
      }
    }
    if (readMessage(record, sink)) return true
    if (sink.quotaObservation) {
      const observation = parseCursorQuotaLimitObservation(record)
      if (observation) sink.quotaObservation(observation)
    }
    return false
  },
}
