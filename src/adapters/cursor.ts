import { isObject } from "../core/errors.js"
import { applyToggles, capabilities, flags, flagValue, option, outputFormat, toggle } from "./flags.js"
import { healthCheck } from "./health.js"
import { readMessage } from "./messages.js"
import { firstString } from "./output.js"
import type { OneshotCliAdapter } from "./types.js"

export const cursorAdapter: OneshotCliAdapter = {
  kind: "cursor",
  command: "cursor-agent",
  capabilities: capabilities(),
  checkHealth: healthCheck("cursor-agent", ["status"], "cursor"),
  buildInvocation({ profile, model, cwd, sandbox, sessionId, turn }) {
    const format = outputFormat(profile)
    const managed = ["-p", "--output-format", format, ...flagValue("--workspace", cwd)]
    if (sessionId) managed.push(...flagValue("--resume", sessionId))
    if (model) managed.push(...flagValue("--model", model))
    if (sandbox === "read-only") managed.push("--mode", "plan")
    managed.push("--sandbox", sandbox === "danger-full-access" ? "disabled" : "enabled")
    const args = flags(profile.extraArgs, managed, [
      toggle("-p", "--print"), option("--output-format"), option("--workspace"), option("--resume"),
      option("--model"), option("--mode"), option("--sandbox"), toggle("--stream-partial-output"),
    ], [turn.prompt])
    return { args: applyToggles(args, format === "stream-json", "--stream-partial-output") }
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
