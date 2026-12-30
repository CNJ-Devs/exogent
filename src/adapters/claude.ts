import { applyToggles, capabilities, flags, flagValue, option, outputFormat, toggle } from "./flags.js"
import { healthCheck } from "./health.js"
import { readMessage } from "./messages.js"
import type { CreateSessionInput, OneshotCliAdapter } from "./types.js"

const permission = { "read-only": "plan", "workspace-write": "acceptEdits", "danger-full-access": "bypassPermissions" }
const streamSwitches = ["--verbose", "--include-partial-messages", "--include-hook-events",
  "--forward-subagent-text", "--replay-user-messages"]

/** Stream sessions select and pin their own conversation. Caller flags cannot select another one. */
export function claudeStreamArgs(input: CreateSessionInput, args: readonly string[], mcpPath?: string): string[] {
  if (args.some(arg => /^(?:--|-(?:c|r)|--(?:continue|resume|fork-session|session-id|no-session-persistence|json-schema|permission-prompts))(?:=|$)/.test(arg))) {
    throw new TypeError("Conflicting Claude session arguments")
  }
  const managed = ["-p", "--input-format", "stream-json", "--output-format", "stream-json", "--verbose",
    "--permission-prompt-tool", "stdio"]
  const sandbox = input.profile.sandbox ?? input.sandbox
  const model = input.profile.model ?? input.model
  if (sandbox) managed.push("--permission-mode", permission[sandbox])
  if (model) managed.push(...flagValue("--model", model))
  if (input.sessionId) managed.push(...flagValue("--resume", input.sessionId))
  if (input.isolation) managed.push("--strict-mcp-config", "--setting-sources", "")
  if (mcpPath) managed.push(...flagValue("--mcp-config", mcpPath))
  return flags(args, managed, [
    toggle("-p", "--print"), option("--input-format"), option("--output-format"), toggle("--verbose"),
    option("--permission-prompt-tool"), option("--permission-mode"), option("--model"),
  ])
}

export const claudeAdapter: OneshotCliAdapter = {
  kind: "claude",
  command: "claude",
  capabilities: capabilities(["low", "medium", "high", "xhigh", "max"], true, true),
  supportsMcp: true,
  checkHealth: healthCheck("claude", ["auth", "status"]),
  readEvent: readMessage,
  buildInvocation({ profile, sandbox, model, effort, ephemeral, sessionId, turn, mcpServers, writeJson, isolated }) {
    const format = outputFormat(profile)
    const managed = ["-p", "--output-format", format]
    if (format === "stream-json") managed.push("--verbose")
    managed.push("--permission-mode", permission[sandbox])
    if (isolated) managed.push("--strict-mcp-config", "--setting-sources", "")
    if (sessionId) managed.push(...flagValue("--resume", sessionId))
    if (model) managed.push(...flagValue("--model", model))
    if (effort) managed.push(...flagValue("--effort", effort))
    if (turn.outputSchema) managed.push("--json-schema", JSON.stringify(turn.outputSchema))
    if (ephemeral) managed.push("--no-session-persistence")
    if (mcpServers.length) {
      const servers = Object.fromEntries(mcpServers.map(({ name, ...server }) => [name, server]))
      managed.push(...flagValue("--mcp-config", writeJson("mcp", { mcpServers: servers })))
    }
    const composed = flags(profile.extraArgs, managed, [
      toggle("-p", "--print"), option("--output-format"), ...streamSwitches.map(name => toggle(name)), option("--permission-mode"),
      option("-r", "--resume"), option("--model"), option("--effort"), option("--json-schema"),
      toggle("--no-session-persistence"), toggle("--strict-mcp-config"), option("--setting-sources"),
    ])
    const persistenceArgs = applyToggles(composed, turn.ephemeral ?? profile.ephemeral, "--no-session-persistence")
    const args = applyToggles(persistenceArgs, format === "stream-json", ...streamSwitches)
    return { args, stdin: turn.prompt }
  },
}
