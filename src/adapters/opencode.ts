import { isObject } from "../core/errors.js"
import { capabilities, flags, option } from "./flags.js"
import { healthCheck } from "./health.js"
import { firstString } from "./output.js"
import type { OneshotCliAdapter } from "./types.js"
import { readUsage } from "./usage.js"

export const opencodeAdapter: OneshotCliAdapter = {
  kind: "opencode",
  command: "opencode",
  capabilities: capabilities(["minimal", "low", "medium", "high", "xhigh", "max"]),
  checkHealth: healthCheck("opencode", ["auth", "list"]),
  buildInvocation({ profile, sessionId, model, sandbox, effort, turn }) {
    const managed = ["--format", "json", "--agent", sandbox === "read-only" ? "plan" : "build"]
    if (sessionId) managed.push("--session", sessionId)
    if (model) managed.push("--model", model)
    if (effort) managed.push("--variant", effort)
    const args = flags(profile.extraArgs, managed, [
      option("--format"), option("--agent"), option("-s", "--session"), option("-m", "--model"), option("--variant"),
    ], [turn.prompt])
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
      const tokens = isObject(part.tokens) ? part.tokens : record.tokens
      if (isObject(tokens)) {
        sink.addUsage(readUsage({
          inputTokens: tokens.input, outputTokens: tokens.output, reasoningTokens: tokens.reasoning,
          cachedInputTokens: isObject(tokens.cache) ? tokens.cache.read : undefined,
        }))
      }
      return true
    }
    return false
  },
}
