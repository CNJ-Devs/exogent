import { isObject } from "../core/errors.js"
import { parseCliEnvelope, parseCliEnvelopes, UnsupportedCapabilityError } from "../core/index.js"
import { applyToggles, capabilities, flags, flagValue, option, outputFormat, toggle } from "./flags.js"
import { healthCheck } from "./health.js"
import { readMessage } from "./messages.js"
import { mergeProbeEnv, probeCliHelpSync, stripAnsi } from "./probe.js"
import {
  classifyQuotaDiagnostic, complementPercent, isQuotaAborted, nonEmptyString, normalizeIsoTimestamp, nowIso,
  parseTimestampMs, parseUtilizationPercent, prepareQuotaLaunch, quotaError, quotaNeedsAuth, quotaUnavailable,
  resolveObservedAt, runQuotaCli, sanitizeModelIdentifier, slugifyWindowId, validateQuotaOptions,
} from "./quota.js"
import type {
  CreateSessionInput, InvocationContext, OneshotCliAdapter, QuotaObservation, QuotaObservationOptions,
  QuotaObservationStatus, QuotaProbeResult, QuotaWindow,
} from "./types.js"

// Interactive stream-json sessions delegate non-edit approvals over --permission-prompt-tool stdio.
const streamPermission = { "read-only": "plan", "workspace-write": "acceptEdits", "danger-full-access": "bypassPermissions" } as const
const streamSwitches = ["--verbose", "--include-partial-messages", "--include-hook-events",
  "--forward-subagent-text", "--replay-user-messages"]

function parsePermissionModeChoices(help: string): string[] | undefined {
  const block = /(?:^|\n)\s*--permission-mode\b[\s\S]*?(?=\n\s*(?:-\w|--[a-zA-Z0-9])|\n\s*\n|$)/.exec(help)
  if (!block) return undefined
  const choicesMatch = /\(choices:\s*([^)]+)\)/i.exec(block[0])
  if (!choicesMatch) return undefined
  const choices = [...choicesMatch[1]!.matchAll(/"([^"]+)"|'([^']+)'|([a-zA-Z0-9_-]+)/g)]
    .map(match => match[1] ?? match[2] ?? match[3]!)
    .filter(Boolean)
  return choices.length ? choices : undefined
}

function headlessPermissionMode(context: InvocationContext): string {
  if (context.sandbox === "read-only") return "plan"
  if (context.sandbox === "danger-full-access") return "bypassPermissions"
  let help = context.cliHelp
  if (help === undefined && !context.skipCliProbe) {
    const command = context.profile.command ?? claudeAdapter.command
    const env = context.probeEnv ?? mergeProbeEnv(process.env, context.profile.env)
    help = probeCliHelpSync(command, ["--help"], {
      commandArgs: context.profile.commandArgs, env, cwd: context.cwd,
    })?.text
  }
  const choices = help !== undefined ? parsePermissionModeChoices(help) : undefined
  if (choices && !choices.includes("auto")) {
    throw new UnsupportedCapabilityError(
      "Claude CLI does not support --permission-mode auto for headless workspace-write; upgrade Claude Code CLI or explicitly choose read-only or danger-full-access.",
    )
  }
  return "auto"
}

/** Stream sessions select and pin their own conversation. Caller flags cannot select another one. */
export function claudeStreamArgs(input: CreateSessionInput, args: readonly string[], mcpPath?: string): string[] {
  if (args.some(arg => /^(?:--|-(?:c|r)|--(?:continue|resume|fork-session|session-id|no-session-persistence|json-schema|permission-prompts))(?:=|$)/.test(arg))) {
    throw new TypeError("Conflicting Claude session arguments")
  }
  const managed = ["-p", "--input-format", "stream-json", "--output-format", "stream-json", "--verbose",
    "--permission-prompt-tool", "stdio"]
  const sandbox = input.profile.sandbox ?? input.sandbox
  const model = input.profile.model ?? input.model
  if (sandbox) managed.push("--permission-mode", streamPermission[sandbox])
  if (model) managed.push(...flagValue("--model", model))
  if (input.sessionId) managed.push(...flagValue("--resume", input.sessionId))
  if (input.isolation) managed.push("--strict-mcp-config", "--setting-sources", "")
  if (mcpPath) managed.push(...flagValue("--mcp-config", mcpPath))
  return flags(args, managed, [
    toggle("-p", "--print"), option("--input-format"), option("--output-format"), toggle("--verbose"),
    option("--permission-prompt-tool"), option("--permission-mode"), option("--model"),
  ])
}

const claudePlanOnlyNote = "Claude CLI exposes subscription tier only; live usage percentage is unavailable via CLI."

const claudeModelFamilies = new Set(["sonnet", "opus", "haiku"])
const claudeMultiWindowKeyPattern = /^(?:five_hour|fiveHour|seven_day|sevenDay|overage)(?:_[a-z0-9]+|[A-Z][a-zA-Z0-9]*)?$/
const claudeSafeRateLimitTypePattern = /^[a-z0-9][a-z0-9_]{0,63}$/

interface ClaudeRateLimitDescriptor {
  pool: string
  id: string
  label: string
  window?: string
  group?: string
  model?: string
}

function titleCaseToken(token: string): string {
  const lower = token.toLowerCase()
  if (lower === "oauth") return "OAuth"
  if (lower === "api") return "API"
  return lower ? `${lower[0]!.toUpperCase()}${lower.slice(1)}` : ""
}

function formatClaudeGroupName(rawSuffix: string): string {
  return rawSuffix.split("_").filter(Boolean).map(titleCaseToken).join(" ")
}

function canonicalizeClaudeRateLimitType(raw: string): string {
  return raw
    .trim()
    .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
    .replace(/[\s-]+/g, "_")
    .replace(/_+/g, "_")
    .replace(/^_+|_+$/g, "")
    .toLowerCase()
}

function describeClaudeRateLimitType(raw: unknown): ClaudeRateLimitDescriptor | undefined {
  if (typeof raw !== "string") return undefined
  const normalized = canonicalizeClaudeRateLimitType(raw)
  if (!normalized || !claudeSafeRateLimitTypePattern.test(normalized)) return undefined

  if (normalized === "five_hour" || normalized === "5h" || normalized === "5_hour") {
    return { pool: "five_hour", id: "five-hour", label: "5-hour limit", window: "5h" }
  }
  if (normalized === "seven_day" || normalized === "7d" || normalized === "7_day" || normalized === "weekly") {
    return { pool: "seven_day", id: "seven-day", label: "7-day limit", window: "7d" }
  }
  if (normalized === "overage") {
    return { pool: "overage", id: "overage", label: "Overage limit", window: "overage" }
  }
  if (normalized.startsWith("seven_day_")) {
    const suffix = normalized.slice("seven_day_".length)
    const group = formatClaudeGroupName(suffix)
    return {
      pool: normalized,
      id: slugifyWindowId(normalized),
      label: group ? `7-day ${group} limit` : "7-day limit",
      window: "7d",
      ...(group && { group }),
      ...(claudeModelFamilies.has(suffix) && { model: suffix }),
    }
  }
  if (normalized.startsWith("five_hour_")) {
    const suffix = normalized.slice("five_hour_".length)
    const group = formatClaudeGroupName(suffix)
    return {
      pool: normalized,
      id: slugifyWindowId(normalized),
      label: group ? `5-hour ${group} limit` : "5-hour limit",
      window: "5h",
      ...(group && { group }),
      ...(claudeModelFamilies.has(suffix) && { model: suffix }),
    }
  }
  if (normalized === "daily") {
    return { pool: "daily", id: "daily", label: "Daily limit", window: "daily" }
  }
  if (normalized === "monthly") {
    return { pool: "monthly", id: "monthly", label: "Monthly limit", window: "monthly" }
  }
  if (normalized === "hourly" || normalized === "1h" || normalized === "one_hour") {
    return { pool: normalized, id: slugifyWindowId(normalized), label: "1-hour limit", window: "1h" }
  }
  const title = formatClaudeGroupName(normalized)
  return {
    pool: normalized,
    id: slugifyWindowId(normalized),
    label: title ? `${title} limit` : "Rate limit",
    window: normalized,
  }
}

function parseClaudeStatus(value: unknown): { ok: true; status?: QuotaObservationStatus } | { ok: false } {
  if (value === undefined || value === null) return { ok: true }
  if (typeof value !== "string") return { ok: false }
  const normalized = value.trim().toLowerCase()
  if (normalized === "allowed" || normalized === "ok") return { ok: true, status: "ok" }
  if (normalized === "allowed_warning" || normalized === "warning") return { ok: true, status: "warning" }
  if (normalized === "rejected" || normalized === "limited" || normalized === "rate_limited") {
    return { ok: true, status: "limited" }
  }
  return { ok: false }
}

function parseClaudeResetField(obj: Record<string, unknown>): { ok: true; resetsAt?: string } | { ok: false } {
  let resetsAt: string | undefined
  for (const key of ["resetsAt", "resets_at", "resetAt", "reset_at"] as const) {
    const raw = obj[key]
    if (raw === undefined || raw === null) continue
    const normalized = normalizeIsoTimestamp(raw)
    if (normalized === undefined) return { ok: false }
    resetsAt ??= normalized
  }
  return { ok: true, ...(resetsAt !== undefined && { resetsAt }) }
}

interface ParsedClaudeUtilization {
  ok: true
  usedPercent?: number
  remainingPercent?: number
  rawExhausted: boolean
}

function parseClaudeUtilization(obj: Record<string, unknown>): ParsedClaudeUtilization | { ok: false } {
  const usedPercentKeys = ["usedPercent", "used_percent", "utilizationPercent", "utilization_percent"] as const
  const remainingPercentKeys = ["remainingPercent", "remaining_percent"] as const
  const usedFractionKeys = ["usedFraction", "used_fraction", "utilizationRatio", "utilization_ratio"] as const
  const remainingFractionKeys = ["remainingFraction", "remaining_fraction"] as const

  let usedPercent: number | undefined
  let remainingPercent: number | undefined
  let rawExhausted = false

  for (const key of usedPercentKeys) {
    const raw = obj[key]
    if (raw === undefined || raw === null) continue
    const pct = parseUtilizationPercent(raw, "percent")
    if (pct === undefined) return { ok: false }
    if (usedPercent === undefined) {
      usedPercent = pct
      remainingPercent = complementPercent(pct)
      rawExhausted = (raw as number) >= 100
    }
  }
  for (const key of remainingPercentKeys) {
    const raw = obj[key]
    if (raw === undefined || raw === null) continue
    const pct = parseUtilizationPercent(raw, "percent")
    if (pct === undefined) return { ok: false }
    if (usedPercent === undefined) {
      remainingPercent = pct
      usedPercent = complementPercent(pct)
      rawExhausted = (raw as number) <= 0
    }
  }
  for (const key of usedFractionKeys) {
    const raw = obj[key]
    if (raw === undefined || raw === null) continue
    const pct = parseUtilizationPercent(raw, "ratio")
    if (pct === undefined) return { ok: false }
    if (usedPercent === undefined) {
      usedPercent = pct
      remainingPercent = complementPercent(pct)
      rawExhausted = (raw as number) >= 1
    }
  }
  for (const key of remainingFractionKeys) {
    const raw = obj[key]
    if (raw === undefined || raw === null) continue
    const pct = parseUtilizationPercent(raw, "ratio")
    if (pct === undefined) return { ok: false }
    if (usedPercent === undefined) {
      remainingPercent = pct
      usedPercent = complementPercent(pct)
      rawExhausted = (raw as number) <= 0
    }
  }
  const rawUtil = obj.utilization
  if (rawUtil !== undefined && rawUtil !== null) {
    const pct = parseUtilizationPercent(rawUtil, "auto")
    if (pct === undefined) return { ok: false }
    if (usedPercent === undefined) {
      usedPercent = pct
      remainingPercent = complementPercent(pct)
      const num = rawUtil as number
      rawExhausted = num <= 1 ? num >= 1 : num >= 100
    }
  }

  return {
    ok: true,
    ...(usedPercent !== undefined && { usedPercent, remainingPercent: remainingPercent! }),
    rawExhausted,
  }
}

function rawClaudeTypeField(obj: Record<string, unknown>): unknown {
  for (const key of ["rateLimitType", "rate_limit_type", "limitType", "limit_type", "window", "pool", "bucket"] as const) {
    if (obj[key] !== undefined && obj[key] !== null) return obj[key]
  }
  return undefined
}

function pickEarliestReset(resets: readonly string[]): string | undefined {
  let bestIso: string | undefined
  let bestMs: number | undefined
  for (const iso of resets) {
    const ms = parseTimestampMs(iso)
    if (ms === undefined) continue
    if (bestMs === undefined || ms < bestMs) {
      bestMs = ms
      bestIso = iso
    }
  }
  return bestIso
}

function mergeClaudeStatus(statuses: readonly QuotaObservationStatus[]): QuotaObservationStatus | undefined {
  if (statuses.includes("limited")) return "limited"
  if (statuses.includes("warning")) return "warning"
  if (statuses.includes("ok")) return "ok"
  return undefined
}

/** Parse a passive, non-sensitive quota observation from an official Claude Code `rate_limit_event` record. */
export function parseClaudeRateLimitEvent(
  record: unknown,
  options?: QuotaObservationOptions,
): QuotaObservation | undefined {
  const envelope = typeof record === "string"
    ? parseCliEnvelope(record)
    : isObject(record) ? record : undefined
  if (!envelope || envelope.type !== "rate_limit_event") return undefined

  const rawInfo = envelope.rate_limit_info ?? envelope.rateLimitInfo
  if (rawInfo !== undefined && rawInfo !== null && !isObject(rawInfo)) return undefined
  const info = isObject(rawInfo) ? rawInfo : envelope

  const topStatusResult = parseClaudeStatus(info.status ?? (info !== envelope ? envelope.status : undefined))
  if (!topStatusResult.ok) return undefined
  const topResetResult = parseClaudeResetField(info)
  if (!topResetResult.ok) return undefined

  const windows: QuotaWindow[] = []
  const windowStatuses: QuotaObservationStatus[] = []
  const limitedResets: string[] = []
  const allResets: string[] = []
  let anyExhausted = false
  let singleDescriptor: ClaudeRateLimitDescriptor | undefined
  let windowCount = 0

  const addWindow = (
    descriptor: ClaudeRateLimitDescriptor | undefined,
    util: ParsedClaudeUtilization,
    resetsAt: string | undefined,
    status: QuotaObservationStatus | undefined,
  ) => {
    const isLimited = status === "limited" || util.rawExhausted
    if (status) windowStatuses.push(status)
    if (util.rawExhausted) anyExhausted = true
    if (resetsAt) {
      allResets.push(resetsAt)
      if (isLimited) limitedResets.push(resetsAt)
    }
    if (!descriptor && util.usedPercent === undefined) return
    const desc = descriptor ?? { pool: "rate_limit", id: "rate-limit", label: "Rate limit" }
    windowCount++
    if (windowCount === 1) singleDescriptor = descriptor
    else singleDescriptor = undefined
    windows.push({
      id: desc.id,
      label: desc.label,
      ...(desc.group !== undefined && { group: desc.group }),
      ...(desc.window !== undefined && { window: desc.window }),
      ...(util.usedPercent !== undefined && {
        usedPercent: util.usedPercent,
        remainingPercent: util.remainingPercent!,
      }),
      ...(resetsAt !== undefined && { resetsAt }),
    })
  }

  let handledCollection = false

  if (info.windows !== undefined && info.windows !== null) {
    if (!Array.isArray(info.windows)) return undefined
    handledCollection = true
    for (const item of info.windows) {
      if (!isObject(item)) return undefined
      const rawType = rawClaudeTypeField(item) ?? item.id
      const desc = describeClaudeRateLimitType(rawType)
      if (!desc) return undefined
      const itemStatus = parseClaudeStatus(item.status)
      if (!itemStatus.ok) return undefined
      const itemReset = parseClaudeResetField(item)
      if (!itemReset.ok) return undefined
      const itemUtil = parseClaudeUtilization(item)
      if (!itemUtil.ok) return undefined
      if (itemUtil.usedPercent === undefined && itemReset.resetsAt === undefined && itemStatus.status === undefined) {
        return undefined
      }
      addWindow(desc, itemUtil, itemReset.resetsAt, itemStatus.status)
    }
  }

  for (const [key, value] of Object.entries(info)) {
    if (!claudeMultiWindowKeyPattern.test(key)) continue
    if (value === undefined || value === null) continue
    if (!isObject(value)) return undefined
    const desc = describeClaudeRateLimitType(key)
    if (!desc) return undefined
    handledCollection = true
    const itemStatus = parseClaudeStatus(value.status)
    if (!itemStatus.ok) return undefined
    const itemReset = parseClaudeResetField(value)
    if (!itemReset.ok) return undefined
    const itemUtil = parseClaudeUtilization(value)
    if (!itemUtil.ok) return undefined
    if (itemUtil.usedPercent === undefined && itemReset.resetsAt === undefined && itemStatus.status === undefined) {
      return undefined
    }
    addWindow(desc, itemUtil, itemReset.resetsAt, itemStatus.status)
  }

  const rawTopType = rawClaudeTypeField(info)
  let topDescriptor: ClaudeRateLimitDescriptor | undefined
  if (rawTopType !== undefined) {
    topDescriptor = describeClaudeRateLimitType(rawTopType)
    if (!topDescriptor) return undefined
  }

  const topUtil = parseClaudeUtilization(info)
  if (!topUtil.ok) return undefined

  if (!handledCollection) {
    if (
      topUtil.usedPercent === undefined
      && topResetResult.resetsAt === undefined
      && topStatusResult.status === undefined
    ) {
      return undefined
    }
    addWindow(topDescriptor, topUtil, topResetResult.resetsAt, topStatusResult.status)
  } else if (windows.length === 0) {
    return undefined
  }

  const status: QuotaObservationStatus = topStatusResult.status
    ?? mergeClaudeStatus(windowStatuses)
    ?? (anyExhausted ? "limited" : "ok")
  const limited = status === "limited"
  const resetsAt = topResetResult.resetsAt
    ?? (limited ? pickEarliestReset(limitedResets) : undefined)
    ?? pickEarliestReset(allResets)
  const pool = topDescriptor?.pool ?? singleDescriptor?.pool
  const explicitModel = sanitizeModelIdentifier(info.model) ?? sanitizeModelIdentifier(envelope.model)
  const model = explicitModel ?? topDescriptor?.model ?? singleDescriptor?.model

  return {
    provider: "claude",
    source: "claude_rate_limit_event",
    observedAt: resolveObservedAt(options),
    status,
    limited,
    ...(pool !== undefined && { pool }),
    ...(model !== undefined && { model }),
    ...(resetsAt !== undefined && { resetsAt }),
    windows,
  }
}

export function parseClaudeAuthQuota(
  payload: Record<string, unknown>,
  checkedAt = nowIso(),
): QuotaProbeResult | undefined {
  if (payload.loggedIn === false) {
    return quotaNeedsAuth("claude", "plan_only", "Authentication required.", checkedAt)
  }
  if (payload.loggedIn !== true) return undefined
  const plan = nonEmptyString(payload.planTier) ?? nonEmptyString(payload.subscriptionType)
  return {
    adapter: "claude",
    status: "ok",
    kind: "plan_only",
    checkedAt,
    ...(plan !== undefined && { plan }),
    windows: [],
    note: claudePlanOnlyNote,
  }
}

export const claudeAdapter: OneshotCliAdapter = {
  kind: "claude",
  command: "claude",
  capabilities: capabilities(["low", "medium", "high", "xhigh", "max"], true, true),
  supportsMcp: true,
  checkHealth: healthCheck("claude", ["auth", "status"]),
  parseQuotaObservation: parseClaudeRateLimitEvent,
  readEvent(record, sink) {
    if (record.type === "rate_limit_event") {
      const observation = parseClaudeRateLimitEvent(record)
      if (observation) sink.quotaObservation?.(observation)
      return true
    }
    return readMessage(record, sink)
  },
  async listModels() {
    return { supported: false, models: [], reason: "Claude Code CLI does not provide a model listing command." }
  },
  async probeQuota(profile, options = {}) {
    validateQuotaOptions(options)
    const checkedAt = nowIso()
    if (isQuotaAborted(options)) return quotaError("claude", "plan_only", "Quota probe cancelled.", checkedAt)
    const launch = prepareQuotaLaunch("claude", claudeAdapter.command, profile, options)
    if (!launch) return quotaUnavailable("claude", "plan_only", "CLI unavailable.", checkedAt)

    const exit = await runQuotaCli(launch, ["auth", "status"], options)
    if (exit.aborted) return quotaError("claude", "plan_only", "Quota probe cancelled.", checkedAt)
    if (exit.timedOut) return quotaUnavailable("claude", "plan_only", "Quota probe timed out.", checkedAt)
    if (exit.missingExecutable) return quotaUnavailable("claude", "plan_only", "CLI unavailable.", checkedAt)

    const payload = parseCliEnvelopes(exit.stdout).at(-1)
    if (payload) {
      if (exit.exitCode === 0 || payload.loggedIn === false) {
        const parsed = parseClaudeAuthQuota(payload, checkedAt)
        if (parsed) return parsed
      }
      return classifyQuotaDiagnostic(
        "claude", "plan_only", payload, checkedAt, undefined,
        exit.exitCode === 0 ? "Invalid executor response." : undefined,
      )
    }

    const combined = stripAnsi(exit.stdout + "\n" + exit.stderr).trim()
    if (exit.exitCode !== 0) {
      return classifyQuotaDiagnostic("claude", "plan_only", combined, checkedAt)
    }
    return quotaError("claude", "plan_only", "Invalid executor response.", checkedAt)
  },
  buildInvocation(context) {
    const { profile, model, effort, ephemeral, sessionId, turn, mcpServers, writeJson, isolated } = context
    const format = outputFormat(profile)
    const managed = ["-p", "--output-format", format]
    if (format === "stream-json") managed.push("--verbose")
    managed.push("--permission-mode", headlessPermissionMode(context))
    if (isolated) managed.push("--strict-mcp-config", "--setting-sources", "")
    if (sessionId) managed.push(...flagValue("--resume", sessionId))
    if (model) managed.push(...flagValue("--model", model))
    if (effort) managed.push(...flagValue("--effort", effort))
    if (turn.outputSchema) managed.push("--json-schema", JSON.stringify(turn.outputSchema))
    if (ephemeral) managed.push("--no-session-persistence")
    if (mcpServers.length) {
      const servers = Object.fromEntries(mcpServers.map(({ name, ...server }) => [name, server]))
      managed.push(...flagValue("--mcp-config", writeJson("mcp", { mcpServers: servers })))
    }
    const composed = flags(profile.extraArgs, managed, [
      toggle("-p", "--print"), option("--output-format"), ...streamSwitches.map(name => toggle(name)), option("--permission-mode"),
      option("-r", "--resume"), option("--model"), option("--effort"), option("--json-schema"),
      toggle("--no-session-persistence"), toggle("--strict-mcp-config"), option("--setting-sources"),
    ])
    const persistenceArgs = applyToggles(composed, turn.ephemeral ?? profile.ephemeral, "--no-session-persistence")
    const args = applyToggles(persistenceArgs, format === "stream-json", ...streamSwitches)
    return { args, stdin: turn.prompt }
  },
}
