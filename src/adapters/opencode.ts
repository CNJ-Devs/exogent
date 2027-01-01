import { isObject } from "../core/errors.js"
import { parseCliEnvelopes, UnsupportedCapabilityError } from "../core/index.js"
import { runListModelsCommand } from "./child.js"
import { applyToggles, capabilities, flags, flagValue, option, toggle } from "./flags.js"
import { healthCheck } from "./health.js"
import { firstString } from "./output.js"
import { mergeProbeEnv, probeCliHelpSync, stripAnsi } from "./probe.js"
import {
  classifyQuotaDiagnostic, epochToIso, finiteNonNegative, isQuotaAborted, isUnknownSubcommandText,
  nonEmptyString, nowIso, prepareQuotaLaunch, probeQuotaHelpAsync, quotaError, quotaUnavailable,
  quotaUnsupported, runQuotaCli, validateQuotaOptions,
} from "./quota.js"
import type {
  DiscoveredModel, InvocationContext, OneshotCliAdapter, QuotaProbeResult,
  QuotaUsageModel, QuotaUsageStats, QuotaUsageTokens,
} from "./types.js"
import { extractUsage } from "./usage.js"

interface OpenCodeRunCapabilities {
  isV1: boolean
  supportsAuto: boolean
  supportsStandalone: boolean
}

function opencodeRunCapabilities(context: InvocationContext): OpenCodeRunCapabilities {
  let help = context.cliHelp
  if (help === undefined && !context.skipCliProbe) {
    const command = context.profile.command ?? opencodeAdapter.command
    const env = context.probeEnv ?? mergeProbeEnv(process.env, context.profile.env)
    help = probeCliHelpSync(command, ["run", "--help"], {
      commandArgs: context.profile.commandArgs, env, cwd: context.cwd,
    })?.text
  }
  const hasHelp = help !== undefined && /(?:^|[\s,])--(?:format|agent|model|variant|auto|standalone|server|attach)\b/.test(help)
  if (!hasHelp) return { isV1: false, supportsAuto: true, supportsStandalone: true }
  const isV1 = /(?:^|[\s,])--variant\b/.test(help!)
  if (isV1) return { isV1: true, supportsAuto: false, supportsStandalone: false }
  return {
    isV1: false,
    supportsAuto: /(?:^|[\s,])--auto\b/.test(help!),
    supportsStandalone: /(?:^|[\s,])--standalone\b/.test(help!),
  }
}

export function parseOpenCodeModels(lines: readonly string[]): DiscoveredModel[] {
  const models: DiscoveredModel[] = []
  const seen = new Set<string>()
  for (const rawLine of lines) {
    const line = stripAnsi(rawLine).trim()
    if (!line || /\s/.test(line)) continue
    const match = /^([a-z0-9][a-z0-9._-]*)\/(\S+)$/i.exec(line)
    if (!match || seen.has(line)) continue
    seen.add(line)
    models.push({ id: line, provider: match[1]! })
  }
  return models
}

const opencodeStatsUnsupportedNote = "OpenCode CLI does not support the stats subcommand."
const opencodeStatsJsonUnsupportedNote = "OpenCode CLI stats command does not support --json output."

function parseOpenCodeTokens(raw: unknown): QuotaUsageTokens | undefined {
  if (!isObject(raw)) return undefined
  const input = finiteNonNegative(raw.input)
  const output = finiteNonNegative(raw.output)
  const reasoning = finiteNonNegative(raw.reasoning)
  const cache = isObject(raw.cache) ? raw.cache : undefined
  const cacheRead = finiteNonNegative(cache?.read ?? raw.cacheRead)
  const cacheWrite = finiteNonNegative(cache?.write ?? raw.cacheWrite)
  const explicitTotal = finiteNonNegative(raw.total)
  if (input === undefined && output === undefined && reasoning === undefined
    && cacheRead === undefined && cacheWrite === undefined && explicitTotal === undefined) {
    return undefined
  }
  const effectiveInput = input ?? 0
  const effectiveOutput = output ?? 0
  const total = explicitTotal ?? (effectiveInput + effectiveOutput + (reasoning ?? 0) + (cacheRead ?? 0) + (cacheWrite ?? 0))
  return {
    input: effectiveInput,
    output: effectiveOutput,
    ...(reasoning !== undefined && { reasoning }),
    ...(cacheRead !== undefined && { cacheRead }),
    ...(cacheWrite !== undefined && { cacheWrite }),
    total,
  }
}

export function parseOpenCodeUsageStats(
  payload: Record<string, unknown>,
  periodDays?: number,
  checkedAt = nowIso(),
): QuotaProbeResult | undefined {
  const hasStatsField = ["sessions", "prompts", "steps", "tokens", "cost", "models", "range", "activeDays"]
    .some(key => key in payload)
  if (!hasStatsField) return undefined

  const range = isObject(payload.range) ? payload.range : undefined
  const from = epochToIso(range?.from)
  const to = epochToIso(range?.to)
  const sessions = finiteNonNegative(payload.sessions)
  const prompts = finiteNonNegative(payload.prompts)
  const steps = finiteNonNegative(payload.steps)
  const activeDays = finiteNonNegative(payload.activeDays)
  const costUsd = finiteNonNegative(payload.cost ?? payload.costUsd)
  const tokens = parseOpenCodeTokens(payload.tokens)

  let models: QuotaUsageModel[] | undefined
  if (Array.isArray(payload.models)) {
    models = []
    for (const rawModel of payload.models) {
      if (!isObject(rawModel)) continue
      const nested = isObject(rawModel.model) ? rawModel.model : undefined
      const id = nonEmptyString(nested?.id) ?? nonEmptyString(rawModel.id) ?? nonEmptyString(rawModel.model)
      if (!id) continue
      const provider = nonEmptyString(nested?.providerID)
        ?? nonEmptyString(nested?.provider)
        ?? nonEmptyString(rawModel.providerID)
        ?? nonEmptyString(rawModel.provider)
      const variant = nonEmptyString(nested?.variant) ?? nonEmptyString(rawModel.variant)
      const modelSteps = finiteNonNegative(rawModel.steps)
      const modelCost = finiteNonNegative(rawModel.cost ?? rawModel.costUsd)
      const modelTokens = parseOpenCodeTokens(rawModel.tokens)
      models.push({
        id,
        ...(provider !== undefined && { provider }),
        ...(variant !== undefined && { variant }),
        ...(modelSteps !== undefined && { steps: modelSteps }),
        ...(modelCost !== undefined && { costUsd: modelCost }),
        ...(modelTokens !== undefined && { tokens: modelTokens }),
      })
    }
  }

  const usageStats: QuotaUsageStats = {
    ...(periodDays !== undefined && { periodDays }),
    ...(from !== undefined && { from }),
    ...(to !== undefined && { to }),
    ...(sessions !== undefined && { sessions }),
    ...(prompts !== undefined && { prompts }),
    ...(steps !== undefined && { steps }),
    ...(activeDays !== undefined && { activeDays }),
    ...(costUsd !== undefined && { costUsd }),
    ...(tokens !== undefined && { tokens }),
    ...(models !== undefined && { models }),
  }

  return {
    adapter: "opencode",
    status: "ok",
    kind: "usage_stats",
    checkedAt,
    windows: [],
    usageStats,
  }
}

export const opencodeAdapter: OneshotCliAdapter = {
  kind: "opencode",
  command: "opencode",
  capabilities: capabilities(["minimal", "low", "medium", "high", "xhigh", "max"]),
  checkHealth: healthCheck("opencode", ["auth", "list"], "opencode", {
    async afterAuth({ command, cwd, profile, options, auth, result, probe, probeEnv, evaluate }) {
      if (!result.available
        || (!/\b0 credentials?\b/i.test(auth.text) && !/\bno authenticated integrations?\b/i.test(auth.text))) {
        return result
      }
      const modelsArgs = ["models"]
      if (!options.spawnTransport) {
        const help = probeCliHelpSync(command, ["models", "--help"], {
          commandArgs: profile.commandArgs, env: probeEnv(), cwd,
        })
        if (help && /(?:^|[\s,])--standalone\b/.test(help.text)) modelsArgs.push("--standalone")
      }
      const models = await probe("models", modelsArgs, modelsArgs.includes("--standalone") ? 10_000 : 5000)
      if (models.exitCode !== 0 || models.stopped) return evaluate(models)
      if (!/^(?!opencode\/)\S+\/\S+/m.test(models.text)) {
        return { status: "needs_auth", available: false, message: "No provider configured." }
      }
      return result
    },
  }),
  listModels(profile, options = {}) {
    return runListModelsCommand(
      "opencode",
      profile,
      options,
      (commandEnv, cwd) => {
        const command = profile.command ?? opencodeAdapter.command
        const args = ["models"]
        if (!options.spawnTransport) {
          const help = probeCliHelpSync(command, ["models", "--help"], {
            commandArgs: profile.commandArgs, env: commandEnv, cwd,
          })
          if (help && /(?:^|[\s,])--standalone\b/.test(help.text)) args.push("--standalone")
        }
        return { command, args }
      },
      parseOpenCodeModels,
    )
  },
  async probeQuota(profile, options = {}) {
    validateQuotaOptions(options)
    const checkedAt = nowIso()
    if (isQuotaAborted(options)) return quotaError("opencode", "usage_stats", "Quota probe cancelled.", checkedAt)
    const days = options.days ?? 7
    const launch = prepareQuotaLaunch("opencode", opencodeAdapter.command, profile, options)
    if (!launch) return quotaUnavailable("opencode", "usage_stats", "CLI unavailable.", checkedAt)

    const helpOutcome = await probeQuotaHelpAsync(launch, ["stats", "--help"], options)
    if (helpOutcome.status === "aborted") {
      return quotaError("opencode", "usage_stats", "Quota probe cancelled.", checkedAt)
    }
    if (helpOutcome.status === "timed_out") {
      return quotaUnavailable("opencode", "usage_stats", "Quota probe timed out.", checkedAt)
    }
    if (helpOutcome.status === "unavailable") {
      return quotaUnavailable("opencode", "usage_stats", "CLI unavailable.", checkedAt)
    }
    if (helpOutcome.status === "failed") {
      return classifyQuotaDiagnostic("opencode", "usage_stats", helpOutcome.text, checkedAt)
    }
    const help = helpOutcome.status === "ok" ? helpOutcome.text : undefined
    if (help !== undefined) {
      if (isUnknownSubcommandText(help)) {
        return quotaUnsupported("opencode", opencodeStatsUnsupportedNote, checkedAt)
      }
      const isStatsHelp = /\bopencode\s+stats\b/i.test(help)
        || /\busage statistics\b/i.test(help)
        || /(?:^|[\s,])--days\b/.test(help)
      if (!isStatsHelp) return quotaUnsupported("opencode", opencodeStatsUnsupportedNote, checkedAt)
      if (!/(?:^|[\s,])--json\b/.test(help)) {
        return quotaUnsupported("opencode", opencodeStatsJsonUnsupportedNote, checkedAt)
      }
    }

    const useDays = help === undefined || /(?:^|[\s,])--days\b/.test(help)
    const args = ["stats"]
    if (useDays) args.push("--days", String(days))
    args.push("--json")
    if (options.isolation !== undefined && help !== undefined && /(?:^|[\s,])--standalone\b/.test(help)) {
      args.push("--standalone")
    }

    const exit = await runQuotaCli(launch, args, options)
    if (exit.aborted) return quotaError("opencode", "usage_stats", "Quota probe cancelled.", checkedAt)
    if (exit.timedOut) return quotaUnavailable("opencode", "usage_stats", "Quota probe timed out.", checkedAt)
    if (exit.missingExecutable) return quotaUnavailable("opencode", "usage_stats", "CLI unavailable.", checkedAt)

    const payload = parseCliEnvelopes(exit.stdout).at(-1)
    if (payload) {
      if (exit.exitCode === 0) {
        const parsed = parseOpenCodeUsageStats(payload, useDays ? days : undefined, checkedAt)
        if (parsed) return parsed
      }
      return classifyQuotaDiagnostic(
        "opencode", "usage_stats", payload, checkedAt, opencodeStatsUnsupportedNote,
        exit.exitCode === 0 ? "Invalid executor response." : undefined,
      )
    }

    const combined = stripAnsi(exit.stdout + "\n" + exit.stderr).trim()
    if (exit.exitCode === 0) {
      return quotaError("opencode", "usage_stats", "Invalid executor response.", checkedAt)
    }
    return classifyQuotaDiagnostic("opencode", "usage_stats", combined, checkedAt, opencodeStatsUnsupportedNote)
  },
  buildInvocation(context) {
    const { profile, sessionId, model, sandbox, effort, turn, isolated } = context
    const caps = opencodeRunCapabilities(context)
    if (caps.isV1) {
      const managed = ["--format", "json", "--agent", sandbox === "read-only" ? "plan" : "build"]
      if (sessionId) managed.push(...flagValue("--session", sessionId))
      if (model) managed.push(...flagValue("--model", model))
      if (effort) managed.push(...flagValue("--variant", effort))
      const args = flags(profile.extraArgs, managed, [
        option("--format"), option("--agent"), option("-s", "--session"), option("-m", "--model"), option("--variant"),
      ], [turn.prompt])
      return { args: ["run", ...args] }
    }

    if (effort && (!model || !model.split("#", 1)[0]?.trim())) {
      throw new UnsupportedCapabilityError(
        "OpenCode v2 requires --model provider/model#variant when effort is requested (no standalone --variant flag).",
      )
    }
    const managed = ["--format", "json", "--agent", sandbox === "read-only" ? "plan" : "build"]
    if (sandbox !== "read-only" && caps.supportsAuto) managed.push("--auto")
    if (isolated && caps.supportsStandalone) managed.push("--standalone")
    if (sessionId) managed.push(...flagValue("--session", sessionId))
    if (model) {
      const hashIndex = model.indexOf("#")
      const effectiveModel = effort
        ? `${hashIndex >= 0 ? model.slice(0, hashIndex) : model}#${effort}`
        : model
      managed.push(...flagValue("--model", effectiveModel))
    }
    const composed = flags(profile.extraArgs, managed, [
      option("--format"), option("--agent"), toggle("--auto"), toggle("--standalone"),
      option("-s", "--session"), option("-m", "--model"),
    ], [turn.prompt])
    const args = applyToggles(composed, sandbox === "read-only" ? false : undefined, "--auto")
    return { args: ["run", ...args] }
  },
  readEvent(record, sink) {
    const part = isObject(record.part) ? record.part : {}
    if (record.type === "text" && typeof part.text === "string") {
      sink.resultPart(part.text)
      return true
    }
    if (record.type === "tool_use") {
      const state = isObject(part.state) ? part.state.status : undefined
      const phase = state === "error" ? "failed" : state === "completed" ? "completed" : "started"
      sink.tool(firstString(part.callID, part.id) ?? "", firstString(part.tool) ?? "", phase)
      return true
    }
    if (record.type === "step_finish") {
      if (part.reason === "error") sink.fail(part.error ?? part.message)
      const usage = extractUsage(record)
      if (usage.kind === "step") sink.addUsage(usage.metrics)
      return true
    }
    return false
  },
}
