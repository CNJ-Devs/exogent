import { deduplicateFlags, UnsupportedCapabilityError } from "../core/index.js"
import { capabilities } from "./flags.js"
import { healthCheck } from "./health.js"
import { readMessage } from "./messages.js"
import type { AdapterProfile, OneshotCliAdapter } from "./types.js"

const efforts = ["low", "medium", "high", "xhigh", "max", "ultra", "persistent"]

function template(profile: AdapterProfile, sessionId?: string): readonly string[] {
  const args = sessionId ? profile.resumeArgs ?? profile.runArgs : profile.runArgs
  const template = [...args ?? [], ...profile.extraArgs ?? []]
  return profile.singletonFlags ? deduplicateFlags(template, profile.singletonFlags) : template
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
  readEvent: readMessage,
  buildInvocation({ profile, model, effort, cwd, sessionId, turn, writeJson }) {
    const args = template(profile, sessionId)
    if (sessionId && !has(args, "session_id")) throw new UnsupportedCapabilityError("session_id")
    const values = {
      cwd, model, effort, session_id: sessionId, prompt: turn.prompt,
      schema_file: turn.outputSchema && writeJson("schema", turn.outputSchema),
    }
    const pattern = /\{\{\s*(prompt|session_id|model|effort|cwd|schema_file)\s*\}\}/g
    return {
      args: args.map(arg => arg.replace(pattern, (_, key: keyof typeof values) => values[key] ?? "")),
      ...(!has(args, "prompt") && { stdin: turn.prompt }),
    }
  },
}
