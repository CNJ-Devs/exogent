import { UnsupportedCapabilityError } from "../core/index.js"
import { runListModelsCommand } from "./child.js"
import { capabilities, flags, flagValue, option, outputFormat, splitArgs, toggle } from "./flags.js"
import { healthCheck } from "./health.js"
import { readMessage } from "./messages.js"
import { mergeProbeEnv, probeCliHelpSync, stripAnsi } from "./probe.js"
import type { DiscoveredModel, InvocationContext, OneshotCliAdapter } from "./types.js"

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
