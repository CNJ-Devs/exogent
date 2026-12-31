import { parseCliEnvelopes, UnsupportedCapabilityError } from "../core/index.js"
import { applyToggles, capabilities, flags, flagValue, option, outputFormat, toggle } from "./flags.js"
import { healthCheck } from "./health.js"
import { readMessage } from "./messages.js"
import { mergeProbeEnv, probeCliHelpSync, stripAnsi } from "./probe.js"
import {
  classifyQuotaDiagnostic, isQuotaAborted, nonEmptyString, nowIso, prepareQuotaLaunch, quotaError,
  quotaNeedsAuth, quotaUnavailable, runQuotaCli, validateQuotaOptions,
} from "./quota.js"
import type { CreateSessionInput, InvocationContext, OneshotCliAdapter, QuotaProbeResult } from "./types.js"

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
  readEvent: readMessage,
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
