import { deduplicateFlags, UnsupportedCapabilityError } from "../core/index.js"
import { capabilities, flagValue, splitArgs } from "./flags.js"
import { healthCheck } from "./health.js"
import { readMessage } from "./messages.js"
import { quotaUnsupported, validateQuotaOptions } from "./quota.js"
import type { AdapterProfile, OneshotCliAdapter } from "./types.js"

const efforts = ["low", "medium", "high", "xhigh", "max", "ultra", "persistent"]

function template(profile: AdapterProfile, sessionId?: string): readonly string[] {
  const args = sessionId ? profile.resumeArgs ?? profile.runArgs : profile.runArgs
  const { singletonFlags, extraArgs } = profile
  if (!singletonFlags) return [...args ?? [], ...extraArgs ?? []]
  const base = deduplicateFlags(args ?? [], singletonFlags)
  return extraArgs?.length ? deduplicateFlags([...base, ...extraArgs], singletonFlags) : base
}

function has(args: readonly string[], key: string): boolean {
  const placeholder = new RegExp("\\{\\{\\s*" + key + "\\s*\\}\\}")
  return args.some(arg => placeholder.test(arg))
}

export const customAdapter: OneshotCliAdapter = {
  kind: "custom",
  command: "",
  capabilities: capabilities(efforts, true),
  acceptsPlainText: true,
  capabilitiesFor(profile, sessionId) {
    const args = template(profile, sessionId)
    return capabilities(has(args, "effort") ? profile.supportedEfforts ?? efforts : [], has(args, "schema_file"))
  },
  checkHealth: healthCheck(""),
  async listModels() {
    return { supported: false, models: [], reason: "Custom adapters do not define a standard model listing command." }
  },
  async probeQuota(_profile, options = {}) {
    validateQuotaOptions(options)
    return quotaUnsupported("custom", "Custom adapters do not define a standard quota command.")
  },
  readEvent: readMessage,
  buildInvocation({ profile, model, effort, cwd, sessionId, turn, writeJson }) {
    const args = template(profile, sessionId)
    if (sessionId && !has(args, "session_id")) throw new UnsupportedCapabilityError("session_id")
    const values = {
      cwd, model, effort, session_id: sessionId, prompt: turn.prompt,
      schema_file: turn.outputSchema && writeJson("schema", turn.outputSchema),
    }
    const pattern = /\{\{\s*(prompt|session_id|model|effort|cwd|schema_file)\s*\}\}/g
    const expand = (arg: string) => arg.replace(pattern, (_, key: keyof typeof values) => values[key] ?? "")
    const options = new Set(profile.singletonFlags?.filter(flag => flag.takesValue).flatMap(flag => flag.names))
    const [before, tail] = splitArgs(args)
    const expanded: string[] = []
    for (let i = 0; i < before.length; i++) {
      const token = before[i]!
      if (options.has(token)) expanded.push(...flagValue(token, expand(before[++i]!)))
      else expanded.push(expand(token))
    }
    return {
      args: expanded.concat(tail.map(expand)),
      ...(!has(args, "prompt") && { stdin: turn.prompt }),
    }
  },
}
