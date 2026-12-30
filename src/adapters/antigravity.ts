import { capabilities, flags, flagValue, option, outputFormat, toggle } from "./flags.js"
import { healthCheck } from "./health.js"
import { readMessage } from "./messages.js"
import type { OneshotCliAdapter } from "./types.js"

const mode = { "read-only": "plan", "workspace-write": "accept-edits", "danger-full-access": "auto" }

export const antigravityAdapter: OneshotCliAdapter = {
  kind: "antigravity",
  command: "agy",
  capabilities: capabilities(["none", "low", "medium", "high", "xhigh", "max"], true),
  checkHealth: healthCheck("agy", ["usage", "--json"], "antigravity"),
  readEvent: readMessage,
  buildInvocation({ profile, sandbox, model, effort, sessionId, turn, writeJson, isolated }) {
    const managed = ["--mode", mode[sandbox], "--output-format", outputFormat(profile)]
    if (isolated) managed.push("--no-server", "--disable-slash-commands")
    if (sessionId) managed.push(...flagValue("--resume", sessionId))
    if (model) managed.push(...flagValue("--model", model))
    if (effort) managed.push(...flagValue("--effort", effort))
    if (turn.outputSchema) managed.push(...flagValue("--json-schema", writeJson("schema", turn.outputSchema)))
    managed.push("--print=" + turn.prompt)
    const args = flags(profile.extraArgs, managed, [
      option("--mode"), option("--output-format"), option("-r", "--resume", "--conversation"),
      option("--model"), option("--effort"), option("--json-schema"), option("-p", "--print", "--prompt"),
      toggle("--no-server"), toggle("--disable-slash-commands"),
    ])
    return { args: profile.antigravityCommand === "print" ? args : ["chat", ...args] }
  },
}
