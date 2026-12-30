import { codexAdapter, codexMcpArgs } from "../adapters/codex.js"
import { firstString } from "../adapters/output.js"
import { readUsage } from "../adapters/usage.js"
import { failure, isObject } from "../core/errors.js"
import type { Params, ServerRequest } from "./jsonrpc.js"
import { clientInfo, createNativeSession, type Protocol, type Turn } from "./runtime.js"
import type { CreateSessionOptions, PermissionDecision, SessionTransport } from "./types.js"

function usage(turn: Turn, record: Params): void {
  const values = isObject(record.usage) ? record.usage : record
  Object.assign(turn.usage, readUsage({
    ...record, usage: { ...values, reasoningTokens: values.reasoningTokens ?? values.reasoningOutputTokens },
  }))
}

function itemEvent(turn: Turn, item: Params, completed: boolean): void {
  const { type, id, text, status, exitCode } = item
  if (type === "agentMessage" || type === "plan") {
    if (!completed) {
      if (type === "plan") turn.progress("Preparing a plan")
      else turn.output = ""
    } else if (typeof text === "string" && text) {
      // Completed items contain the full message, including any text already streamed.
      if (text.startsWith(turn.output)) turn.delta(text.slice(turn.output.length))
      else {
        turn.output = ""
        turn.delta(text)
      }
    }
  } else if (type === "reasoning") {
    if (!completed) turn.progress("Reasoning")
  } else if (typeof id === "string" && id && typeof type === "string" &&
    ["commandExecution", "fileChange", "mcpToolCall", "dynamicToolCall", "collabAgentToolCall", "webSearch",
      "imageGeneration", "imageView"].includes(type)) {
    const failed = status === "failed" || status === "declined" || status === "interrupted"
      || (typeof exitCode === "number" && exitCode !== 0)
    turn.tool(id, firstString(item.tool, item.name, type), !completed ? "started" : failed ? "failed" : "completed")
  }
}

function codexError(error: unknown) {
  if (!isObject(error)) return error
  switch (error.codexErrorInfo) {
    case "contextWindowExceeded": return failure("context_overflow")
    case "usageLimitExceeded": return failure("quota_exhausted")
    case "rateLimitExceeded": return failure("quota_exhausted", true)
    case "unauthorized": return failure("needs_auth")
    case "modelNotFound": return failure("model_unsupported")
    default: return error
  }
}

function notification(turn: Turn, method: string, params: Params): void {
  const native = isObject(params.turn) ? params.turn : undefined
  if ((params.threadId !== undefined && params.threadId !== turn.sessionId)
    || (params.turnId !== undefined && params.turnId !== turn.nativeId)
    || (native?.id !== undefined && native.id !== turn.nativeId)) return
  switch (method) {
    case "item/agentMessage/delta":
      if (typeof params.delta === "string") turn.delta(params.delta)
      break
    case "item/started":
    case "item/completed":
      if (isObject(params.item)) itemEvent(turn, params.item, method === "item/completed")
      break
    case "turn/plan/updated": return turn.progress(firstString(params.explanation) ?? "Plan updated")
    case "item/mcpToolCall/progress": return turn.progress(firstString(params.message) ?? "Tool running")
    case "thread/tokenUsage/updated":
      if (isObject(params.tokenUsage) && isObject(params.tokenUsage.last)) usage(turn, params.tokenUsage.last)
      break
    case "error":
      if (params.willRetry === true) turn.progress("Retrying")
      else turn.fail(codexError(params.error ?? params))
      break
    case "turn/completed":
      if (!native || !native.id || typeof native.status !== "string") return turn.fail(failure("protocol_error"))
      if (native.status !== "completed" || native.error) return turn.fail(codexError(native.error))
      if (!turn.output && Array.isArray(native.items)) {
        const answer = native.items.filter(item => isObject(item) && item.type === "agentMessage").at(-1)
        if (answer) itemEvent(turn, answer, true)
      }
      usage(turn, params)
      usage(turn, native)
      turn.complete()
  }
}

async function approval(turn: Turn | undefined, message: ServerRequest): Promise<Params | undefined> {
  const { method, params } = message
  const current = turn && params.threadId === turn.sessionId && params.turnId === turn.nativeId
  if (method === "mcpServer/elicitation/request") {
    // A permission decision can answer an empty approval form, never a URL or a data-entry request.
    const { _meta, requestedSchema } = params
    if (current && params.mode === "form" && isObject(_meta) && _meta.codex_approval_kind === "mcp_tool_call"
      && isObject(requestedSchema) && requestedSchema.type === "object" && isObject(requestedSchema.properties)
      && !Object.keys(requestedSchema.properties).length
      && (requestedSchema.required === undefined || (Array.isArray(requestedSchema.required) && !requestedSchema.required.length))) {
      const tool = firstString(_meta.tool_name, params.serverName) ?? "mcpToolCall"
      const decision = await turn.permission(message, tool, firstString(params.message) ?? tool)
      if (decision !== "deny") return { action: "accept", content: {} }
    }
    return { action: "decline" }
  }
  const legacy = method === "execCommandApproval" || method === "applyPatchApproval"
  const command = method === "item/commandExecution/requestApproval" || method === "execCommandApproval"
  const file = method === "item/fileChange/requestApproval" || method === "applyPatchApproval"
  const permissions = method === "item/permissions/requestApproval"
  if (!command && !file && !permissions) return undefined

  const tool = command ? "commandExecution" : file ? "fileChange" : "permissions"
  const description = firstString(params.command, params.reason, params.grantRoot) ?? tool
  let decision: PermissionDecision = "deny"
  if (turn && (legacy ? params.conversationId === turn.sessionId : current)) {
    decision = await turn.permission(message, tool, description)
  }
  if (permissions) {
    const granted = decision !== "deny" && isObject(params.permissions) ? params.permissions : {}
    return { permissions: granted, scope: decision === "allow_session" ? "session" : "turn" }
  }
  if (legacy) {
    return { decision: decision === "deny" ? "abort" : decision === "allow_session" ? "approved_for_session" : "approved" }
  }
  const remember = decision === "allow_session" && params.kind !== "humanCommand"
  const choice = decision === "deny" ? "decline" : remember ? "acceptForSession" : "accept"
  if (Array.isArray(params.availableDecisions) && !params.availableDecisions.includes(choice)) {
    return { decision: params.availableDecisions.includes("decline") ? "decline" : "cancel" }
  }
  return { decision: choice }
}

const codex: Protocol = {
  adapter: codexAdapter.kind,
  command: codexAdapter.command,
  subcommand: "app-server",
  mcpArgs: codexMcpArgs,
  capabilities: Object.freeze({
    ...codexAdapter.capabilities, session: true, interactivePermission: true, nativeCancel: true, midTurnSteer: true,
  }),
  async open(rpc, config, ephemeral) {
    await rpc.request("initialize", { clientInfo, capabilities: config.clientCapabilities })
    rpc.notify("initialized", {})
    const { cwd, profile, sessionId } = config
    const result = await rpc.request(sessionId ? "thread/resume" : "thread/start", {
      cwd, model: profile.model ?? config.model, sandbox: profile.sandbox ?? config.sandbox ?? "workspace-write",
      approvalPolicy: "on-request", approvalsReviewer: "user",
      ...(sessionId ? { threadId: sessionId } : { ephemeral }),
    })
    if (!isObject(result.thread) || typeof result.thread.id !== "string") throw failure("protocol_error")
    // turn/start on an active thread can steer another caller's work instead of creating a turn.
    const { status, turns } = result.thread
    if (sessionId && ((isObject(status) && status.type === "active")
      || (Array.isArray(turns) && turns.some(turn => isObject(turn) && turn.status === "inProgress")))) {
      throw failure("session_gone", true)
    }
    return result.thread.id
  },
  async submit(rpc, turn) {
    const { prompt, effort, outputSchema } = turn.input
    const result = await rpc.request("turn/start", {
      threadId: turn.sessionId, input: [{ type: "text", text: prompt }], effort, outputSchema,
    })
    if (!isObject(result.turn) || typeof result.turn.id !== "string" || !result.turn.id.trim()) {
      throw failure("protocol_error")
    }
    turn.nativeId = result.turn.id
  },
  notification,
  request: approval,
  async cancel(rpc, turn) {
    await rpc.request("turn/interrupt", { threadId: turn.sessionId, turnId: turn.nativeId })
  },
  async steer(rpc, turn, text) {
    const result = await rpc.request("turn/steer", {
      threadId: turn.sessionId, expectedTurnId: turn.nativeId, input: [{ type: "text", text }],
    })
    if (result.turnId !== turn.nativeId) throw failure("protocol_error")
  },
}

export function createCodexAppServerSession(input: CreateSessionOptions): SessionTransport {
  // Ephemeral is a thread/start setting. A persisted thread cannot be resumed as ephemeral.
  const capabilities = input.sessionId ? Object.freeze({ ...codex.capabilities, ephemeral: false }) : codex.capabilities
  return createNativeSession(input, { ...codex, capabilities })
}
