import { Readable, Writable } from "node:stream"
import { setImmediate } from "node:timers/promises"
import {
  client, MessageTooLargeError, methods, ndJsonStream, PROTOCOL_VERSION,
  type AnyMessage, type ClientConnection, type InitializeRequest, type JsonRpcId, type McpServer, type PromptRequest,
  type RequestPermissionResponse,
} from "@agentclientprotocol/sdk"
import { firstString } from "../adapters/output.js"
import { readUsage } from "../adapters/usage.js"
import type { AttachMcpServerSpec } from "../contracts/index.js"
import { failure, isObject } from "../core/errors.js"
import type { Connect, Params } from "./jsonrpc.js"
import { clientInfo, HandshakeCapabilityError, type Protocol } from "./runtime.js"
import type { PermissionDecision } from "./types.js"

const connect: Connect = (child, handlers, requestTimeoutMs) => {
  // The SDK normally answers malformed input and continues. Exogent treats it as terminal.
  // Separate the decoder's automatic replies from normal client writes.
  const { readable } = ndJsonStream(new WritableStream({
    write() { throw failure("protocol_error") },
  }), Readable.toWeb(child.stdout))
  const { writable } = ndJsonStream(Writable.toWeb(child.stdin), new ReadableStream({
    start(controller) { controller.close() },
  }))
  const writer = writable.getWriter()
  // Preserve one-based client IDs on the wire. Server permission IDs are independent and pass through unchanged.
  const ids = new Map<number, JsonRpcId>()
  let nextId = 1
  let promptId: number | undefined

  // ClientApp dispatches one message per task. Match messages as they arrive so a delayed
  // permission request or update cannot be attributed to a prompt sent after it arrived.
  const incoming = readable.pipeThrough(new TransformStream<AnyMessage, AnyMessage>({
    transform(message, controller) {
      if (message.jsonrpc !== "2.0") throw failure("protocol_error")
      if ("method" in message) {
        const { method, params = {} } = message
        if (typeof method !== "string" || !isObject(params) || "result" in message || "error" in message
          || ("id" in message && typeof message.id !== "string" && typeof message.id !== "number")) {
          throw failure("protocol_error")
        }
        if (promptId === undefined) {
          if (!("id" in message) && method === methods.client.session.update) return
          if ("id" in message && method === methods.client.session.requestPermission) {
            // Keep the request ID for the SDK to answer, but deny without calling the host.
            return controller.enqueue({ ...message, params: null })
          }
        }
        return controller.enqueue(message)
      }
      if (typeof message.id !== "number" || ("result" in message) === ("error" in message)) {
        throw failure("protocol_error")
      }
      const id = ids.get(message.id)
      if (id === undefined) return
      ids.delete(message.id)
      if (message.id === promptId) promptId = undefined
      if ("result" in message && !isObject(message.result)) throw failure("protocol_error")
      // Some peers report only an ACP error code. The SDK requires a JSON-RPC message string.
      if ("error" in message && isObject(message.error) && message.error.message === undefined) {
        return controller.enqueue({ ...message, id, error: { ...message.error, message: "" } })
      }
      controller.enqueue({ ...message, id })
    },
  }, undefined, { highWaterMark: Infinity }))

  const connection: ClientConnection = client()
    // Keep nonstandard allow_session choices and the original tool payload for the host's decision.
    .onRequest(methods.client.session.requestPermission, params => params, ({ requestId, method, params }) => {
      if (requestId === null || !isObject(params)) return permissionOutcome([], "deny")
      return handlers.request({ id: requestId, method, params })
    })
    .connect({
      writable: new WritableStream<AnyMessage>({
        async write(message) {
          if (!("method" in message && "id" in message)) return writer.write(message)
          // Drain already-received data before making a new request ID eligible for replies.
          await setImmediate()
          connection.signal.throwIfAborted()
          const id = nextId++
          ids.set(id, message.id)
          if (message.method === methods.agent.session.prompt) promptId = id
          return writer.write({ ...message, id })
        },
      }),
      readable: incoming.pipeThrough(new TransformStream<AnyMessage, AnyMessage>({
        transform(message, controller) {
          // ClientApp validates session/update before custom handlers, dropping vendor progress, usage and errors.
          if (!("id" in message) && message.method === methods.client.session.update) {
            if (isObject(message.params)) handlers.notification(message.method, message.params)
          } else controller.enqueue(message)
        },
      })),
    })
  void connection.closed.then(() => {
    const reason = connection.signal.reason
    handlers.failed(reason instanceof MessageTooLargeError ? failure("protocol_error") : reason)
  })
  return {
    async request(method, params, timeoutMs = requestTimeoutMs) {
      const timer = setTimeout(() => connection.close(failure("protocol_error")), timeoutMs)
      try {
        return await connection.agent.request<Params>(method, params)
      } finally {
        clearTimeout(timer)
      }
    },
    notify: (method, params) => connection.agent.notify(method, params),
    close: () => connection.close(failure("process_failed")),
  }
}

function entries(values: Record<string, string> = {}) {
  return Object.entries(values).map(([name, value]) => ({ name, value }))
}

function mcpServer(server: AttachMcpServerSpec): McpServer {
  return server.type === "stdio"
    ? { name: server.name, command: server.command, args: [...server.args ?? []], env: entries(server.env) }
    : { name: server.name, type: "http", url: server.url, headers: entries(server.headers) }
}

function acpError(reason: unknown) {
  if (isObject(reason)) {
    if (reason.code === -32000) return failure("needs_auth")
    if (reason.code === -32002) return failure("session_gone")
  }
  return reason
}

function permissionOutcome(options: unknown, decision: PermissionDecision): RequestPermissionResponse {
  const cancelled: RequestPermissionResponse = { outcome: { outcome: "cancelled" } }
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

export const acp: Protocol = {
  transport: "acp-v1",
  connect,
  capabilities: Object.freeze({
    oneshot: true, session: true, interactivePermission: true, nativeCancel: true, midTurnSteer: false,
    outputSchema: false, ephemeral: false, supportedEfforts: Object.freeze([]),
  }),
  async initialize(rpc, config) {
    const { sessionId, clientCapabilities = {} } = config
    try {
      const hello = await rpc.request(methods.agent.initialize, {
        protocolVersion: PROTOCOL_VERSION, clientCapabilities, clientInfo,
      } satisfies InitializeRequest)
      if (hello.protocolVersion !== PROTOCOL_VERSION) throw failure("protocol_error")
      const { agentCapabilities = {} } = hello
      if (!isObject(agentCapabilities)) throw failure("protocol_error")
      const { loadSession, mcpCapabilities = {} } = agentCapabilities
      if (!isObject(mcpCapabilities) || (loadSession !== undefined && typeof loadSession !== "boolean")
        || (mcpCapabilities.http !== undefined && typeof mcpCapabilities.http !== "boolean")) {
        throw failure("protocol_error")
      }
      if (sessionId && !loadSession) throw new HandshakeCapabilityError("loadSession")
      if (config.options.attachMcpServers?.some(server => server.type === "http") && !mcpCapabilities.http) {
        throw new HandshakeCapabilityError("MCP HTTP")
      }
    } catch (reason) {
      throw acpError(reason)
    }
  },
  async open(rpc, config) {
    const { cwd, sessionId } = config
    const servers = config.options.attachMcpServers ?? []
    try {
      const info = await rpc.request(sessionId ? methods.agent.session.load : methods.agent.session.new, {
        cwd, mcpServers: servers.map(mcpServer), ...(sessionId && { sessionId }),
      })
      const id = info.sessionId ?? sessionId
      if (typeof id !== "string" || !id.trim() || (sessionId && id !== sessionId)) throw failure("protocol_error")
      const model = config.profile.model ?? config.model
      if (model) {
        const selector = Array.isArray(info.configOptions) && info.configOptions.find(option =>
          isObject(option) && (option.category === "model" || option.id === "model"))
        if (selector && typeof selector.id === "string") {
          await rpc.request(methods.agent.session.setConfigOption, { sessionId: id, configId: selector.id, value: model })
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
    void rpc.request(methods.agent.session.prompt, {
      sessionId: turn.sessionId, prompt: [{ type: "text", text: turn.input.prompt }],
    } satisfies PromptRequest, timeoutMs ?? 30 * 60_000).then(result => {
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
    if (method !== methods.client.session.update || sessionId !== turn.sessionId || !isObject(update)) return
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
    if (message.method !== methods.client.session.requestPermission) return undefined
    const { sessionId, toolCall, options } = message.params
    if (!turn || sessionId !== turn.sessionId || !isObject(toolCall)) return permissionOutcome(options, "deny")
    const toolName = firstString(toolCall.name, toolCall.title, toolCall.kind) ?? "tool"
    const decision = await turn.permission(message, toolName, firstString(toolCall.title, toolCall.description) ?? toolName)
    return permissionOutcome(options, decision)
  },
  cancel(rpc, turn) {
    return rpc.notify(methods.agent.session.cancel, { sessionId: turn.sessionId })
  },
}
