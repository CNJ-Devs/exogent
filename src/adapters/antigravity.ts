import { isObject } from "../core/errors.js"
import { parseCliEnvelopes, UnsupportedCapabilityError } from "../core/index.js"
import { runListModelsCommand } from "./child.js"
import { capabilities, flags, flagValue, option, outputFormat, splitArgs, toggle } from "./flags.js"
import { healthCheck } from "./health.js"
import { readMessage } from "./messages.js"
import { mergeProbeEnv, probeCliHelpSync, stripAnsi } from "./probe.js"
import {
  classifyQuotaDiagnostic, complementPercent, isQuotaAborted, isUnknownSubcommandText,
  nonEmptyString, nowIso, prepareQuotaLaunch, probeQuotaHelpAsync, quotaError, quotaUnavailable,
  quotaUnsupported, roundPercent, runQuotaCli, slugifyWindowId, validateQuotaOptions,
} from "./quota.js"
import type { DiscoveredModel, InvocationContext, OneshotCliAdapter, QuotaProbeResult, QuotaWindow } from "./types.js"

const mode = { "read-only": "plan", "workspace-write": "auto", "danger-full-access": "auto" } as const
const embeddedTierPattern = /-(none|low|medium|high|xhigh|max)$/i
const statusLinePattern = /^(?:fetching|loading|available models|no models|usage:|error:|warning:|tip:|note:|info:)\b/i
const cleanModelIdPattern = /^[a-z0-9][a-z0-9._:/-]*[a-z0-9]$/i

function assertSandboxSupported(context: InvocationContext): void {
  let help = context.cliHelp
  if (help === undefined && !context.skipCliProbe) {
    const command = context.profile.command ?? antigravityAdapter.command
    const env = context.probeEnv ?? mergeProbeEnv(process.env, context.profile.env)
    help = probeCliHelpSync(command, ["--help"], {
      commandArgs: context.profile.commandArgs, env, cwd: context.cwd,
    })?.text
  }
  if (help === undefined || !/(?:^|[\s,])--mode\b/.test(help)) return
  if (!/(?:^|[\s,])--sandbox\b/.test(help)) {
    throw new UnsupportedCapabilityError(
      "Antigravity CLI does not support --sandbox for headless workspace-write; upgrade agy CLI or explicitly choose read-only or danger-full-access.",
    )
  }
}

function stripEffortExtra(extraArgs: readonly string[] | undefined): readonly string[] | undefined {
  if (!extraArgs?.length) return extraArgs
  const [before, tail] = splitArgs(extraArgs)
  // Validate missing operands before stripping raw --effort flags absorbed into the model suffix.
  const validated = flags(before, [], [option("--effort")])
  const cleaned: string[] = []
  for (let i = 0; i < validated.length; i++) {
    const token = validated[i]!
    if (token === "--effort") { i++; continue }
    if (token.startsWith("--effort=")) continue
    cleaned.push(token)
  }
  return cleaned.concat(tail)
}

export function parseAntigravityModels(lines: readonly string[]): DiscoveredModel[] {
  const models: DiscoveredModel[] = []
  const seen = new Set<string>()
  for (const rawLine of lines) {
    const line = stripAnsi(rawLine).trim()
    if (!line || statusLinePattern.test(line) || line.endsWith("...")) continue
    let id = ""
    let label = ""
    const tabIndex = line.indexOf("\t")
    if (tabIndex >= 0) {
      id = line.slice(0, tabIndex).trim()
      label = line.slice(tabIndex + 1).trim()
      if (!cleanModelIdPattern.test(id)) continue
    } else {
      const candidate = /^(\S+)(?:\s+(.+))?$/.exec(line)
      if (!candidate) continue
      const token = candidate[1]!
      const rest = candidate[2]?.trim() ?? ""
      // Whitespace-separated fallback requires a structured model ID (never prose like "Note:" or "1.").
      if (!cleanModelIdPattern.test(token) || !/[a-z]/i.test(token) || !/[-.:/]/.test(token)) continue
      id = token
      label = rest
    }
    if (!id || seen.has(id)) continue
    seen.add(id)
    const tier = embeddedTierPattern.exec(id)?.[1]?.toLowerCase()
    models.push({
      id,
      ...(label ? { label } : {}),
      ...(tier ? { efforts: [tier] } : {}),
    })
  }
  return models
}

const agyUsageUnsupportedNote = "Antigravity CLI does not support the usage subcommand."

function inferAntigravityWindow(label: string): string | undefined {
  if (/five\s*hour|\b5h\b/i.test(label)) return "5h"
  if (/weekly|\bweek\b/i.test(label)) return "weekly"
  if (/monthly|\bmonth\b/i.test(label)) return "monthly"
  if (/daily|\bday\b/i.test(label)) return "daily"
  return undefined
}

function isAntigravityExhausted(entries: readonly { group: string | undefined; rawExhausted: boolean }[]): boolean | undefined {
  if (!entries.length) return undefined
  const byGroup = new Map<string, boolean>()
  for (const entry of entries) {
    const key = entry.group ?? "__default__"
    byGroup.set(key, (byGroup.get(key) ?? false) || entry.rawExhausted)
  }
  return [...byGroup.values()].every(Boolean)
}

export function parseAntigravityQuotaText(rawText: string, checkedAt = nowIso()): QuotaProbeResult | undefined {
  const windows: QuotaWindow[] = []
  const exhaustionEntries: { group: string | undefined; rawExhausted: boolean }[] = []
  const seenIds = new Set<string>()
  for (const rawLine of rawText.split(/\r?\n/)) {
    const afterCr = rawLine.includes("\r") ? rawLine.slice(rawLine.lastIndexOf("\r") + 1) : rawLine
    const line = stripAnsi(afterCr).trim()
    if (!line || /^quota:?$/i.test(line) || /^(?:fetching|loading)\b/i.test(line)) continue

    const cols = line.includes("\t")
      ? line.split("\t").map(part => part.trim())
      : line.split(/\s{2,}/).map(part => part.trim())
    const pctIndex = cols.findIndex(col => /^(\d+(?:\.\d+)?)\s*%$/.test(col))
    if (pctIndex < 1 || pctIndex > 2) continue

    const match = /^(\d+(?:\.\d+)?)\s*%$/.exec(cols[pctIndex]!)
    if (!match) continue
    const group = pctIndex === 2 ? nonEmptyString(cols[0]) : undefined
    const label = nonEmptyString(cols[pctIndex - 1])
    if (!label) continue
    const resetsAt = nonEmptyString(cols[pctIndex + 1])

    const rawNum = Number(match[1])
    if (!Number.isFinite(rawNum)) continue
    const pct = roundPercent(rawNum)
    const isUsed = /\bused\b/i.test(label) && !/\bremaining\b/i.test(label)
    const remainingPercent = isUsed ? complementPercent(pct) : pct
    const usedPercent = isUsed ? pct : complementPercent(pct)
    const rawExhausted = isUsed ? rawNum >= 100 : rawNum <= 0
    const window = inferAntigravityWindow(label)
    const baseId = slugifyWindowId(group, window ?? label)
    let id = baseId
    let suffix = 2
    while (seenIds.has(id)) id = `${baseId}-${suffix++}`
    seenIds.add(id)

    windows.push({
      id,
      label,
      ...(group !== undefined && { group }),
      ...(window !== undefined && { window }),
      usedPercent,
      remainingPercent,
      ...(resetsAt !== undefined && { resetsAt }),
    })
    exhaustionEntries.push({ group, rawExhausted })
  }
  if (!windows.length) return undefined
  const exhausted = isAntigravityExhausted(exhaustionEntries)
  return {
    adapter: "antigravity",
    status: "ok",
    kind: "quota",
    checkedAt,
    ...(exhausted !== undefined && { exhausted }),
    windows,
  }
}

export function parseAntigravityQuotaJson(
  payload: Record<string, unknown>,
  checkedAt = nowIso(),
): QuotaProbeResult | undefined {
  if (typeof payload.status === "string" && payload.status.toUpperCase() === "ERROR") return undefined
  const command = isObject(payload.command) ? payload.command : undefined
  const data = command && isObject(command.data) ? command.data : undefined
  const hasGroups = data !== undefined && "groups" in data
  const groups = hasGroups && Array.isArray(data.groups) ? data.groups : undefined
  if (hasGroups && !groups) return undefined

  if (groups) {
    const windows: QuotaWindow[] = []
    const exhaustionEntries: { group: string | undefined; rawExhausted: boolean }[] = []
    let malformed = false
    for (const rawGroup of groups) {
      if (!isObject(rawGroup)) {
        malformed = true
        continue
      }
      if (rawGroup.buckets !== undefined && !Array.isArray(rawGroup.buckets)) {
        malformed = true
        continue
      }
      const groupName = nonEmptyString(rawGroup.name)
      const buckets = Array.isArray(rawGroup.buckets) ? rawGroup.buckets : []
      for (const rawBucket of buckets) {
        if (!isObject(rawBucket)) {
          malformed = true
          continue
        }
        const rawFraction = rawBucket.remaining_fraction
        if (typeof rawFraction !== "number" || !Number.isFinite(rawFraction)) {
          malformed = true
          continue
        }
        const clampedFraction = Math.min(1, Math.max(0, rawFraction))
        const remainingPercent = roundPercent(clampedFraction * 100)
        const usedPercent = complementPercent(remainingPercent)
        const window = nonEmptyString(rawBucket.window)
        const label = nonEmptyString(rawBucket.name) ?? window ?? nonEmptyString(rawBucket.id) ?? "Quota"
        const id = nonEmptyString(rawBucket.id) ?? slugifyWindowId(groupName, window ?? label)
        const resetsAt = nonEmptyString(rawBucket.reset_time)
        windows.push({
          id,
          label,
          ...(groupName !== undefined && { group: groupName }),
          ...(window !== undefined && { window }),
          usedPercent,
          remainingPercent,
          ...(resetsAt !== undefined && { resetsAt }),
        })
        exhaustionEntries.push({ group: groupName, rawExhausted: rawFraction <= 0 })
      }
    }
    if (malformed) return undefined
    const exhausted = isAntigravityExhausted(exhaustionEntries)
    return {
      adapter: "antigravity",
      status: "ok",
      kind: "quota",
      checkedAt,
      ...(exhausted !== undefined && { exhausted }),
      windows,
    }
  }

  if (typeof payload.response === "string") {
    return parseAntigravityQuotaText(payload.response, checkedAt)
  }
  return undefined
}

export const antigravityAdapter: OneshotCliAdapter = {
  kind: "antigravity",
  command: "agy",
  capabilities: capabilities(["none", "low", "medium", "high", "xhigh", "max"], true),
  checkHealth: healthCheck("agy", ["usage", "--json"], "antigravity"),
  readEvent: readMessage,
  listModels(profile, options = {}) {
    return runListModelsCommand(
      "antigravity",
      profile,
      options,
      () => ({ command: profile.command ?? antigravityAdapter.command, args: ["models"] }),
      parseAntigravityModels,
    )
  },
  async probeQuota(profile, options = {}) {
    validateQuotaOptions(options)
    const checkedAt = nowIso()
    if (isQuotaAborted(options)) return quotaError("antigravity", "quota", "Quota probe cancelled.", checkedAt)
    const launch = prepareQuotaLaunch("antigravity", antigravityAdapter.command, profile, options)
    if (!launch) return quotaUnavailable("antigravity", "quota", "CLI unavailable.", checkedAt)

    const helpOutcome = await probeQuotaHelpAsync(launch, ["usage", "--help"], options)
    if (helpOutcome.status === "aborted") {
      return quotaError("antigravity", "quota", "Quota probe cancelled.", checkedAt)
    }
    if (helpOutcome.status === "timed_out") {
      return quotaUnavailable("antigravity", "quota", "Quota probe timed out.", checkedAt)
    }
    if (helpOutcome.status === "unavailable") {
      return quotaUnavailable("antigravity", "quota", "CLI unavailable.", checkedAt)
    }
    if (helpOutcome.status === "failed") {
      return classifyQuotaDiagnostic("antigravity", "quota", helpOutcome.text, checkedAt)
    }
    let supportsJson = true
    if (helpOutcome.status === "ok") {
      const help = helpOutcome.text
      const looksTopLevel = /(?:^|[\s,])--mode\b/.test(help)
        && !/usage:\s*\S+\s+usage\b/i.test(help)
        && !/\baccount quota\b/i.test(help)
      if (isUnknownSubcommandText(help) || looksTopLevel) {
        return quotaUnsupported("antigravity", agyUsageUnsupportedNote, checkedAt)
      }
      supportsJson = /(?:^|[\s,])--json\b/.test(help)
    }
    const args = supportsJson ? ["usage", "--json"] : ["usage"]

    const exit = await runQuotaCli(launch, args, options)
    if (exit.aborted) return quotaError("antigravity", "quota", "Quota probe cancelled.", checkedAt)
    if (exit.timedOut) return quotaUnavailable("antigravity", "quota", "Quota probe timed out.", checkedAt)
    if (exit.missingExecutable) return quotaUnavailable("antigravity", "quota", "CLI unavailable.", checkedAt)

    const payload = parseCliEnvelopes(exit.stdout).at(-1)
    if (payload) {
      const parsed = parseAntigravityQuotaJson(payload, checkedAt)
      if (parsed) return parsed
      const isErrorEnvelope = typeof payload.status === "string" && payload.status.toUpperCase() === "ERROR"
      const hasQuotaGroups = isObject(payload.command) && isObject(payload.command.data) && "groups" in payload.command.data
      if (!isErrorEnvelope && hasQuotaGroups) {
        return quotaError("antigravity", "quota", "Invalid executor response.", checkedAt)
      }
      const diagnostic = payload.response ?? payload.message ?? payload.error ?? payload
      return classifyQuotaDiagnostic(
        "antigravity", "quota", diagnostic, checkedAt, agyUsageUnsupportedNote,
        exit.exitCode === 0 ? "Invalid executor response." : undefined,
      )
    }

    if (exit.exitCode === 0) {
      const parsedText = parseAntigravityQuotaText(exit.stdout, checkedAt)
      if (parsedText) return parsedText
    }

    const combined = stripAnsi(exit.stdout + "\n" + exit.stderr).trim()
    if (exit.exitCode === 0) {
      return quotaError("antigravity", "quota", "Invalid executor response.", checkedAt)
    }
    return classifyQuotaDiagnostic("antigravity", "quota", combined, checkedAt, agyUsageUnsupportedNote)
  },
  buildInvocation(context) {
    const { profile, sandbox, model, effort, sessionId, turn, writeJson, isolated } = context
    const managed = ["--mode", mode[sandbox], "--output-format", outputFormat(profile)]
    if (sandbox === "workspace-write") {
      assertSandboxSupported(context)
      managed.push("--sandbox")
    }
    if (isolated) managed.push("--no-server", "--disable-slash-commands")
    if (sessionId) managed.push(...flagValue("--resume", sessionId))
    if (model) managed.push(...flagValue("--model", model))

    // Live agy fails if --effort is passed alongside a model ID that embeds a reasoning tier suffix.
    const embeddedTier = model ? embeddedTierPattern.exec(model)?.[1]?.toLowerCase() : undefined
    let effectiveExtra = profile.extraArgs
    if (effort) {
      if (embeddedTier) {
        if (embeddedTier !== effort.toLowerCase()) {
          throw new UnsupportedCapabilityError(
            `effort=${effort} conflicts with Antigravity model ${model} (embedded tier ${embeddedTier})`,
          )
        }
        effectiveExtra = stripEffortExtra(profile.extraArgs)
      } else {
        managed.push(...flagValue("--effort", effort))
      }
    }

    if (turn.outputSchema) managed.push(...flagValue("--json-schema", writeJson("schema", turn.outputSchema)))
    managed.push("--print=" + turn.prompt)
    const args = flags(effectiveExtra, managed, [
      option("--mode"), toggle("--sandbox"), option("--output-format"), option("-r", "--resume", "--conversation"),
      option("--model"), option("--effort"), option("--json-schema"), option("-p", "--print", "--prompt"),
      toggle("--no-server"), toggle("--disable-slash-commands"),
    ])
    return { args: profile.antigravityCommand === "print" ? args : ["chat", ...args] }
  },
}
