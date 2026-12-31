import { isObject } from "../core/errors.js"
import { UnsupportedCapabilityError } from "../core/index.js"
import { runListModelsCommand } from "./child.js"
import { applyToggles, capabilities, flags, flagValue, option, toggle } from "./flags.js"
import { healthCheck } from "./health.js"
import { firstString } from "./output.js"
import { mergeProbeEnv, probeCliHelpSync, stripAnsi } from "./probe.js"
import type { DiscoveredModel, InvocationContext, OneshotCliAdapter } from "./types.js"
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
