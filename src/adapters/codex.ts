import { lstatSync, realpathSync } from "node:fs"
import { dirname, join } from "node:path"
import type { AttachMcpServerSpec } from "../contracts/index.js"
import { isObject, untrustedWorkspace } from "../core/errors.js"
import { UnsupportedCapabilityError } from "../core/index.js"
import { applyToggles, capabilities, flags, flagValue, option, splitArgs, toggle } from "./flags.js"
import { healthCheck } from "./health.js"
import { firstString } from "./output.js"
import type { OneshotCliAdapter } from "./types.js"

function toml(value: string | readonly string[] | Record<string, string>): string {
  if (typeof value === "string") return JSON.stringify(value).replace(/\x7f/g, "\\u007F")
  if (Array.isArray(value)) return "[" + value.map(toml).join(", ") + "]"
  return "{ " + Object.entries(value).map(([key, entry]) => toml(key) + " = " + toml(entry)).join(", ") + " }"
}

function mcpConfig(server: AttachMcpServerSpec): string {
  // Codex splits the override path on dots before parsing the value as TOML.
  if (!/^[a-zA-Z0-9_-]+$/.test(server.name)) throw new UnsupportedCapabilityError("MCP server name")
  const fields = server.type === "stdio"
    ? { command: server.command, args: server.args, env: server.env }
    : { url: server.url, http_headers: server.headers }
  const entries = Object.entries(fields).flatMap(([key, value]) => value === undefined ? [] : [key + " = " + toml(value)])
  return "mcp_servers." + server.name + "={ " + entries.join(", ") + " }"
}

export function codexMcpArgs(servers: readonly AttachMcpServerSpec[]): string[] {
  return servers.flatMap(server => ["-c", mcpConfig(server)])
}

const singletons = [
  option("-m", "--model"), option("-s", "--sandbox"), toggle("--json"), toggle("--ephemeral"),
  option("--output-schema"), toggle("--ignore-user-config"),
]

function profileArgs(args?: readonly string[]) {
  const [before, tail] = splitArgs(args)
  // Bind option-like values and validate repeatable configs before applying managed overrides.
  return { extra: flags(before, [], [...singletons, option("-c", "--config")]), tail }
}

function hasGitMarker(cwd: string): boolean {
  let dir = realpathSync.native(cwd)
  while (true) {
    const marker = lstatSync(join(dir, ".git"), { throwIfNoEntry: false })
    if (marker?.isDirectory() || marker?.isFile()) return true
    const parent = dirname(dir)
    if (parent === dir) return false
    dir = parent
  }
}

// -c is repeatable. Only a managed effort overrides model_reasoning_effort entries.
function codexExtras(before: readonly string[], effort: string | undefined): readonly string[] {
  if (!effort) return before
  const result: string[] = []
  for (let i = 0; i < before.length; i++) {
    const token = before[i]!
    const pair = token === "-c" || token === "--config"
    const value = pair ? before[i + 1] : /^(?:--config=|-c=?)(.+)$/.exec(token)?.[1]
    if (value && /^\s*(?:"model_reasoning_effort"|'model_reasoning_effort'|model_reasoning_effort)\s*=/.test(value)) {
      if (pair) i++
    } else {
      result.push(token)
    }
  }
  return result
}

export const codexAdapter: OneshotCliAdapter = {
  kind: "codex",
  command: "codex",
  capabilities: capabilities(["low", "medium", "high", "xhigh", "ultra", "persistent"], true, true),
  supportsMcp: true,
  checkHealth: healthCheck("codex", ["login", "status"]),
  async listModels() {
    return { supported: false, models: [], reason: "Codex CLI does not provide a model listing command." }
  },
  preflight({ cwd, profile }) {
    try {
      if (profileArgs(profile?.extraArgs).extra.includes("--skip-git-repo-check")) return { ok: true }
    } catch {
      return { ok: false, error: { code: "unsupported_capability", message: "Check Codex option values.", retryable: false } }
    }
    try {
      if (hasGitMarker(cwd)) return { ok: true }
    } catch {
      return { ok: false, error: { code: "permission_denied", message: "Check access to the Git workspace.", retryable: false } }
    }
    return { ok: false, error: untrustedWorkspace() }
  },
  isReconnectNotice(record) {
    return record.type === "error" && typeof record.message === "string"
      && /^Reconnecting(?:\.\.\.|…)\s*\d+\/\d+\s*$/i.test(record.message)
      && Object.keys(record).every(key => key === "type" || key === "message")
  },
  buildInvocation({ profile, sandbox, model, effort, ephemeral, sessionId, turn, mcpServers, writeJson, isolated }) {
    const managed = ["--json"]
    if (isolated) managed.push("--ignore-user-config", "-c", 'cli_auth_credentials_store="file"', "-c", 'mcp_oauth_credentials_store="file"')
    if (model) managed.push(...flagValue("-m", model))
    if (effort) managed.push("-c", "model_reasoning_effort=" + toml(effort))
    if (turn.outputSchema) managed.push(...flagValue("--output-schema", writeJson("schema", turn.outputSchema)))
    if (ephemeral) managed.push("--ephemeral")
    managed.push(...codexMcpArgs(mcpServers))
    const { extra, tail } = profileArgs(profile.extraArgs)
    const composed = flags(codexExtras(extra, effort), [...managed, "-s", sandbox], singletons)
    const options = applyToggles(composed, turn.ephemeral ?? profile.ephemeral, "--ephemeral")
    if (!tail.length && sessionId?.startsWith("-")) tail.push("--")
    // -s belongs to exec and must precede the resume subcommand.
    const args = sessionId
      ? ["exec", ...options.splice(-2), "resume", ...options, ...tail, sessionId, "-"]
      : ["exec", ...options, ...tail, "-"]
    return { args, stdin: turn.prompt }
  },
  readEvent(record, sink) {
    if (!isObject(record.item) || typeof record.type !== "string" || !record.type.startsWith("item.")) return false
    const item = record.item
    const id = firstString(item.id, item.call_id)
    if (item.type === "agent_message" || item.type === "message") {
      if (typeof item.delta === "string") sink.delta(item.delta)
      else if (typeof item.text === "string" && item.text) sink.message(item.text, id)
    } else if (item.type === "reasoning" || item.type === "todo_list") {
      sink.progress(item.type === "reasoning" ? "Reasoning" : "Plan updated")
    } else if (id && record.type !== "item.updated") {
      const failed = item.status === "failed" || item.status === "error" || (typeof item.exit_code === "number" && item.exit_code !== 0)
      const phase = record.type === "item.started" ? "started" : failed ? "failed" : "completed"
      sink.tool(id, firstString(item.tool, item.name, item.type) ?? "", phase)
    }
    return true
  },
}
