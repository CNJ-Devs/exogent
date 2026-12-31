import { isObject } from "../core/errors.js"
import { UnsupportedCapabilityError } from "../core/index.js"
import { runListModelsCommand } from "./child.js"
import { applyToggles, capabilities, flags, flagValue, option, outputFormat, toggle } from "./flags.js"
import { healthCheck } from "./health.js"
import { readMessage } from "./messages.js"
import { firstString } from "./output.js"
import { mergeProbeEnv, probeCliHelpSync, resolveExecutablePath, stripAnsi, stripZeroWidth } from "./probe.js"
import type { AdapterProfile, CapabilitiesContext, DiscoveredModel, InvocationContext, OneshotCliAdapter } from "./types.js"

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

export const cursorAdapter: OneshotCliAdapter = {
  kind: "cursor",
  command: "cursor-agent",
  // Unified grok 2.0 rejects --json-schema under Cursor-managed login, so outputSchema stays false.
  capabilities: capabilities(),
  resolveCommand: resolveCursorCommand,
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
    return readMessage(record, sink)
  },
}
