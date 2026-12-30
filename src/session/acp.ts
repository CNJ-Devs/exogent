import { antigravityAdapter } from "../adapters/antigravity.js"
import { firstString } from "../adapters/output.js"
import { readUsage } from "../adapters/usage.js"
import type { AttachMcpServerSpec } from "../contracts/index.js"
import { failure, isObject } from "../core/errors.js"
import { UnsupportedCapabilityError } from "../core/index.js"
import type { Params } from "./jsonrpc.js"
import { clientInfo, createNativeSession, type Protocol } from "./runtime.js"
import type { CreateSessionOptions, PermissionDecision, SessionTransport } from "./types.js"

function entries(values: Record<string, string> = {}) {
  return Object.entries(values).map(([name, value]) => ({ name, value }))
}

function mcpServer(server: AttachMcpServerSpec) {
  return server.type === "stdio"
    ? { name: server.name, command: server.command, args: server.args ?? [], env: entries(server.env) }
    : { name: server.name, type: "http", url: server.url, headers: entries(server.headers) }
}

function acpError(reason: unknown) {
  if (isObject(reason)) {
    if (reason.code === -32000) return failure("needs_auth")
    if (reason.code === -32002) return failure("session_gone")
  }
  return reason
}

function permissionOutcome(options: unknown, decision: PermissionDecision): Params {
  const cancelled = { outcome: { outcome: "cancelled" } }
  if (decision === "deny" || !Array.isArray(options)) return cancelled
  const ids = new Set<string>()
  const choices = new Map<string, string | null>()
  for (const option of options) {
    if (!isObject(option) || typeof option.optionId !== "string" || !option.optionId.trim()
      || ids.has(option.optionId) || typeof option.kind !== "string") return cancelled
    ids.add(option.optionId)
    choices.set(option.kind, choices.has(option.kind) ? null : option.optionId)
  }
  // ACP leaves the lifetime of allow_always to the agent. It can outlive this session.
  const optionId = choices.has(decision) ? choices.get(decision) : choices.get("allow_once")
  return optionId ? { outcome: { outcome: "selected", optionId } } : cancelled
}

const acp: Protocol = {
  adapter: antigravityAdapter.kind,
  command: antigravityAdapter.command,
  subcommand: "acp",
  capabilities: Object.freeze({
    oneshot: true, session: true, interactivePermission: true, nativeCancel: true, midTurnSteer: false,
    outputSchema: false, ephemeral: false, supportedEfforts: Object.freeze([]),
  }),
  async open(rpc, config) {
    const { cwd, sessionId, clientCapabilities } = config
    try {
      const hello = await rpc.request("initialize", { protocolVersion: 1, clientCapabilities, clientInfo })
      if (hello.protocolVersion !== 1) throw failure("protocol_error")
      if (sessionId && !(isObject(hello.agentCapabilities) && hello.agentCapabilities.loadSession === true)) {
        throw new UnsupportedCapabilityError("loadSession")
      }
      const servers = config.options.attachMcpServers ?? []
      const mcp = isObject(hello.agentCapabilities) && hello.agentCapabilities.mcpCapabilities
      if (servers.some(server => server.type === "http") && !(isObject(mcp) && mcp.http === true)) {
        throw new UnsupportedCapabilityError("MCP HTTP")
      }
      const info = await rpc.request(sessionId ? "session/load" : "session/new", {
        cwd, mcpServers: servers.map(mcpServer), ...(sessionId && { sessionId }),
      })
      const id = info.sessionId ?? sessionId
      if (typeof id !== "string" || !id.trim() || (sessionId && id !== sessionId)) throw failure("protocol_error")
      const model = config.profile.model ?? config.model
      if (model) {
        const selector = Array.isArray(info.configOptions) && info.configOptions.find(option =>
          isObject(option) && (option.category === "model" || option.id === "model"))
        if (selector && typeof selector.id === "string") {
          await rpc.request("session/set_config_option", { sessionId: id, configId: selector.id, value: model })
        } else {
          await rpc.request("session/set_model", { sessionId: id, modelId: model })
        }
      }
      return id
    } catch (reason) {
      throw acpError(reason)
    }
  },
  async submit(rpc, turn, timeoutMs) {
    // The prompt RPC stays pending until the terminal event. Submission must return immediately.
    void rpc.request("session/prompt", {
      sessionId: turn.sessionId, prompt: [{ type: "text", text: turn.input.prompt }],
    }, timeoutMs ?? 30 * 60_000).then(result => {
      Object.assign(turn.usage, readUsage(result))
      switch (result.stopReason) {
        case "end_turn": return turn.complete()
        case "refusal": return turn.fail(failure("permission_denied"))
        case "max_tokens":
        case "max_turn_requests":
        case "cancelled": return turn.fail(failure("process_failed"))
        default: return turn.fail(failure("protocol_error"))
      }
    }, reason => turn.fail(acpError(reason)))
  },
  notification(turn, method, { sessionId, update }) {
    if (method !== "session/update" || sessionId !== turn.sessionId || !isObject(update)) return
    switch (update.sessionUpdate) {
      case "agent_message_chunk":
        if (isObject(update.content) && update.content.type === "text" && typeof update.content.text === "string") {
          turn.delta(update.content.text)
        }
        break
      case "tool_call":
      case "tool_call_update": {
        const id = firstString(update.toolCallId)
        if (!id) return
        const phase = update.status === "failed" ? "failed" : update.status === "completed" ? "completed" : "started"
        if (phase === "started" && turn.tools.has(id)) return
        turn.tool(id, firstString(update.name, update.title, update.kind), phase)
        break
      }
      case "agent_thought_chunk": return turn.progress("Reasoning")
      case "plan":
      case "plan_update": return turn.progress("Plan updated")
      case "progress": return turn.progress(firstString(update.message, update.title) ?? "Working")
      case "usage_update": Object.assign(turn.usage, readUsage(update)); break
      case "error": throw acpError(update.error ?? update)
    }
  },
  async request(turn, message) {
    if (message.method !== "session/request_permission") return undefined
    const { sessionId, toolCall, options } = message.params
    if (!turn || sessionId !== turn.sessionId || !isObject(toolCall)) return permissionOutcome(options, "deny")
    const toolName = firstString(toolCall.name, toolCall.title, toolCall.kind) ?? "tool"
    const decision = await turn.permission(message, toolName, firstString(toolCall.title, toolCall.description) ?? toolName)
    return permissionOutcome(options, decision)
  },
  cancel(rpc, turn) {
    rpc.notify("session/cancel", { sessionId: turn.sessionId })
  },
}

export function createAcpSession(input: CreateSessionOptions): SessionTransport {
  return createNativeSession(input, acp)
}
