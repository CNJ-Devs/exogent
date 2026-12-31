import { isObject } from "../core/errors.js"
import { prepareIsolatedProfile } from "../isolation/profile.js"
import { runListModelsCommand } from "./child.js"
import { applyToggles, capabilities, flags, flagValue, option, outputFormat, toggle } from "./flags.js"
import { healthCheck } from "./health.js"
import { readMessage } from "./messages.js"
import { firstString } from "./output.js"
import { mergeProbeEnv, probeCliHelpSync, resolveExecutablePath, stripAnsi, stripZeroWidth } from "./probe.js"
import type { AdapterProfile, DiscoveredModel, HealthCheckOptions, InvocationContext, OneshotCliAdapter } from "./types.js"

const cursorApiKeyEnvVars = ["CURSOR_API_KEY", "GROK_BUILD_API_KEY"] as const
const rejectedAuthPattern = /\b(?:401|invalid api key|unauthorized|unauthenticated|expired (?:token|credentials)|token (?:has )?expired)\b/i
const statusLinePattern = /^(?:available models|loading\b|fetching\b|tip:|usage:|error:|warning:|[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏])/i

export function resolveCursorCommand(profile: AdapterProfile, env: NodeJS.ProcessEnv = process.env): string {
  if (profile.command) return profile.command
  const merged = mergeProbeEnv(env, profile.env)
  if (resolveExecutablePath("cursor-agent", merged)) return "cursor-agent"
  if (resolveExecutablePath("agent", merged)) return "agent"
  return "cursor-agent"
}

function hasCursorApiKey(env: Record<string, string | undefined>): boolean {
  return cursorApiKeyEnvVars.some(key => {
    const value = env[key]
    return typeof value === "string" && value.trim().length > 0
  })
}

function cursorCapabilities(context: InvocationContext): { supportsForce: boolean; supportsTrust: boolean } {
  let help = context.cliHelp
  if (help === undefined && !context.skipCliProbe) {
    const env = context.probeEnv ?? mergeProbeEnv(process.env, context.profile.env)
    const command = resolveCursorCommand(context.profile, env)
    help = probeCliHelpSync(command, ["--help"], {
      commandArgs: context.profile.commandArgs, env, cwd: context.cwd,
    })?.text
  }
  const hasHelp = help !== undefined && /(?:^|[\s,])--(?:output-format|sandbox|workspace)\b/.test(help)
  if (!hasHelp) return { supportsForce: true, supportsTrust: true }
  return {
    supportsForce: /(?:^|[\s,])(?:-f|--force)\b/.test(help!),
    supportsTrust: /(?:^|[\s,])--trust\b/.test(help!),
  }
}

export function parseCursorModels(lines: readonly string[]): DiscoveredModel[] {
  const models: DiscoveredModel[] = []
  const seen = new Set<string>()
  for (const rawLine of lines) {
    const line = stripZeroWidth(stripAnsi(rawLine)).trim()
    if (!line || statusLinePattern.test(line)) continue
    const sep = line.indexOf(" - ")
    if (sep <= 0) continue
    const id = line.slice(0, sep).trim()
    if (!id || !/^[a-z0-9][a-z0-9._:/[\]=,-]*$/i.test(id) || seen.has(id)) continue
    seen.add(id)
    const rawLabel = line.slice(sep + 3).trim()
    const isDefault = /\(default\)/i.test(rawLabel)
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

const baseHealthCheck = healthCheck(resolveCursorCommand, ["status"], "cursor")

export const cursorAdapter: OneshotCliAdapter = {
  kind: "cursor",
  command: "cursor-agent",
  capabilities: capabilities(),
  resolveCommand: resolveCursorCommand,
  async checkHealth(profile: AdapterProfile, options: HealthCheckOptions = {}) {
    let authText = ""
    const result = await baseHealthCheck(profile, {
      ...options,
      onProbe(observation) {
        if (observation.phase === "auth") authText = stripAnsi(observation.stdout + "\n" + observation.stderr)
        options.onProbe?.(observation)
      },
    })
    // Cursor CLI accepts GROK_BUILD_API_KEY and CURSOR_API_KEY without an interactive OAuth session.
    if (result.status === "needs_auth" && !rejectedAuthPattern.test(authText)) {
      const overrides = { ...profile.env, ...options.envOverrides }
      let effectiveEnv: Record<string, string | undefined>
      try {
        effectiveEnv = options.isolation !== undefined
          ? prepareIsolatedProfile(options.isolation, "cursor", overrides).env
          : mergeProbeEnv(process.env, overrides)
      } catch {
        return { status: "unavailable", available: false, message: "CLI unavailable." }
      }
      if (hasCursorApiKey(effectiveEnv)) {
        return { status: "ready", available: true, ...(result.version && { version: result.version }) }
      }
    }
    return result
  },
  listModels(profile, options = {}) {
    return runListModelsCommand(
      "cursor",
      profile,
      options,
      commandEnv => ({ command: resolveCursorCommand(profile, commandEnv), args: ["models"] }),
      parseCursorModels,
    )
  },
  buildInvocation(context) {
    const { profile, model, cwd, sandbox, sessionId, turn } = context
    const format = outputFormat(profile)
    const { supportsForce, supportsTrust } = cursorCapabilities(context)
    const managed = ["-p", "--output-format", format, ...flagValue("--workspace", cwd)]
    if (sessionId) managed.push(...flagValue("--resume", sessionId))
    if (model) managed.push(...flagValue("--model", model))
    if (sandbox === "read-only") managed.push("--mode", "plan")
    managed.push("--sandbox", sandbox === "danger-full-access" ? "disabled" : "enabled")
    if (sandbox !== "read-only" && supportsForce) managed.push("--force")
    if (supportsTrust) managed.push("--trust")
    const composed = flags(profile.extraArgs, managed, [
      toggle("-p", "--print"), option("--output-format"), option("--workspace"), option("--resume"),
      option("--model"), option("--mode"), option("--sandbox"), toggle("-f", "--force", "--yolo"),
      toggle("--trust"), toggle("--stream-partial-output"),
    ], [turn.prompt])
    const safeArgs = applyToggles(composed, sandbox === "read-only" ? false : undefined, "-f", "--force", "--yolo")
    return { args: applyToggles(safeArgs, format === "stream-json", "--stream-partial-output") }
  },
  readEvent(record, sink) {
    if (record.type !== "tool_call") return readMessage(record, sink)
    const call = isObject(record.tool_call) ? record.tool_call : {}
    const name = firstString(record.name, Object.keys(call)[0]) ?? ""
    const failed = record.subtype === "failed" || record.is_error || record.error
    const phase = record.subtype === "started" ? "started" : failed ? "failed" : "completed"
    sink.tool(firstString(record.call_id, record.id) ?? "", name, phase)
    return true
  },
}
