import { capabilities, flags, omitDisabled, option, toggle } from "./flags.js"
import { healthCheck } from "./health.js"
import { readMessage } from "./messages.js"
import type { OneshotCliAdapter } from "./types.js"

const permission = { "read-only": "plan", "workspace-write": "acceptEdits", "danger-full-access": "bypassPermissions" }

export const claudeAdapter: OneshotCliAdapter = {
  kind: "claude",
  command: "claude",
  capabilities: capabilities(["low", "medium", "high", "xhigh", "max"], true, true),
  supportsMcp: true,
  checkHealth: healthCheck("claude", ["auth", "status"]),
  readEvent: readMessage,
  buildInvocation({ profile, sandbox, model, effort, ephemeral, sessionId, turn, mcpServers, writeJson, isolated }) {
    const managed = ["-p", "--output-format", "stream-json", "--verbose", "--permission-mode", permission[sandbox]]
    if (isolated) managed.push("--strict-mcp-config", "--setting-sources", "")
    if (sessionId) managed.push("--resume", sessionId)
    if (model) managed.push("--model", model)
    if (effort) managed.push("--effort", effort)
    if (turn.outputSchema) managed.push("--json-schema", JSON.stringify(turn.outputSchema))
    if (ephemeral) managed.push("--no-session-persistence")
    if (mcpServers.length) {
      const servers = Object.fromEntries(mcpServers.map(({ name, ...server }) => [name, server]))
      managed.push("--mcp-config", writeJson("mcp", { mcpServers: servers }))
    }
    const extra = omitDisabled(profile.extraArgs, "--no-session-persistence", turn.ephemeral ?? profile.ephemeral)
    const args = flags(extra, managed, [
      toggle("-p", "--print"), option("--output-format"), toggle("--verbose"), option("--permission-mode"),
      option("-r", "--resume"), option("--model"), option("--effort"), option("--json-schema"),
      toggle("--no-session-persistence"),
    ])
    return { args, stdin: turn.prompt }
  },
}
