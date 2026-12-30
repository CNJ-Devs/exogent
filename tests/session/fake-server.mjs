import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import { appendFileSync } from "node:fs"
import { createInterface } from "node:readline"

const [command, flag] = process.argv.slice(2)
assert(["acp", "--acp", "app-server"].includes(command))
const acp = command !== "app-server"
if (acp) assert(!process.argv.slice(2).includes("--stdio"))
else assert.equal(flag, "--stdio")
const { TRACE, SCENARIO } = process.env
const replies = new Map()
let initialized = false
let sessionId
let promptId
let turnId
let sequence = 0
let delayedInterrupt

function send(frame) {
  const message = acp ? { jsonrpc: "2.0", ...frame } : frame
  process.stdout.write(JSON.stringify(message) + "\r\n")
}
const result = (id, data = {}) => send({ id, result: data })
const notify = (method, params) => send({ method, params })
const update = update => notify("session/update", { sessionId, update })
const text = text => ({ sessionUpdate: "agent_message_chunk", content: { type: "text", text } })
const item = (method, extra) => notify(method, { threadId: sessionId, turnId, ...extra })

function request(id, method, params) {
  return new Promise(resolve => {
    replies.set(id, resolve)
    send({ id, method, params })
  })
}

function complete(interrupted = false) {
  if (acp) result(promptId, { stopReason: interrupted ? "cancelled" : "end_turn" })
  else notify("turn/completed", {
    threadId: sessionId, turn: { id: turnId, status: interrupted ? "interrupted" : "completed", durationMs: 15 },
  })
}

async function approvals(prompt) {
  if (acp) {
    const choices = [
      { kind: "reject_once", optionId: "no" },
      { kind: "allow_always", optionId: "persist" },
      { kind: "allow_once", optionId: "single" },
    ]
    if (prompt !== "once-only") choices.push({ kind: "allow_session", optionId: "local" })
    if (prompt === "ambiguous") choices.push({ kind: "reject_always", optionId: "single" })
    await request(promptId, "session/request_permission", {
      sessionId: prompt === "stale" ? "elsewhere" : sessionId,
      toolCall: { toolCallId: "r1", title: "Read files", kind: "read", rawInput: { path: "./input" } },
      options: choices,
    })
  } else if (prompt === "elicitation") {
    const params = {
      threadId: sessionId, turnId, mode: "form", _meta: { codex_approval_kind: "mcp_tool_call", tool_name: "read" },
      message: "Read text", requestedSchema: { type: "object", properties: {} },
    }
    await request("approval", "mcpServer/elicitation/request", params)
    await request("form", "mcpServer/elicitation/request", {
      ...params, requestedSchema: { type: "object", properties: { answer: { type: "string" } } },
    })
  } else if (prompt === "legacy") {
    await request("execute", "execCommandApproval", { conversationId: sessionId, callId: "1", command: ["ls"] })
    await request("edit", "applyPatchApproval", { conversationId: sessionId, callId: "2", fileChanges: {} })
  } else {
    const ids = { threadId: sessionId, turnId: prompt === "stale" ? "previous" : turnId }
    await request(0, "item/commandExecution/requestApproval", {
      ...ids, itemId: "cmd", command: "ls -l", ...(prompt === "limited" && { availableDecisions: ["decline"] }),
      ...(prompt === "human" && { kind: "humanCommand" }),
    })
    if (prompt !== "pending") {
      await request("file", "item/fileChange/requestApproval", { ...ids, itemId: "file", reason: "Edit file" })
      await request("permissions", "item/permissions/requestApproval", {
        ...ids, itemId: "net", permissions: { network: { enabled: true } },
      })
    }
  }
  if (prompt !== "pending") complete()
}

async function start(id, params) {
  const prompt = acp ? params.prompt[0].text : params.input[0].text
  promptId = id
  turnId = "native-" + ++sequence
  if (!acp) {
    item("turn/started", { turn: { id: turnId, status: "inProgress" } })
    if (prompt === "early") item("item/agentMessage/delta", { itemId: "m", delta: "early" })
    result(id, { turn: { id: turnId, status: "inProgress" } })
  }
  if (["permissions", "stale", "ambiguous", "once-only", "pending", "limited", "human", "elicitation", "legacy"].includes(prompt)) {
    return approvals(prompt)
  }
  if (prompt === "unknown") {
    await request("unsupported", "unavailable/request", {})
    return complete()
  }
  if (prompt === "crash") {
    process.stderr.write("private crash detail")
    process.exit(7)
  }
  if (prompt === "invalid") return process.stdout.write("not JSON\n")
  if (prompt === "terminal-only") {
    return notify("turn/completed", { threadId: sessionId, turn: {
      id: turnId, status: "completed", usage: { inputTokens: 31, cachedInputTokens: 0 },
      items: [{ type: "agentMessage", id: "m", text: "terminal result" }],
    } })
  }
  if (prompt === "malformed-terminal") return item("turn/completed", { turn: { status: "completed" } })
  if (prompt === "failed") {
    if (acp) return send({ id, error: { code: -32000, message: "private error" } })
    return notify("turn/completed", { threadId: sessionId, turn: {
      id: turnId, status: "failed", error: { codexErrorInfo: "usageLimitExceeded", message: "private error" },
    } })
  }
  if (prompt === "tree") {
    const child = spawn(process.execPath, ["-e", `
      process.on("SIGTERM", () => {})
      process.send(process.pid)
      setTimeout(() => process.exit(8), 15000)
    `], { stdio: ["ignore", "inherit", "inherit", "ipc"] })
    child.on("message", pid => update(text(String(pid))))
    return
  }
  if (prompt === "hold") {
    if (acp) update(text("live"))
    else item("item/agentMessage/delta", { itemId: "m", delta: "live" })
    return
  }
  if (prompt === "delayed") {
    send({ id: delayedInterrupt, error: { code: -32600, message: "no active turn" } })
    item("item/completed", { item: { id: "task", type: "collabAgentToolCall", status: "interrupted" } })
    return complete()
  }
  if (prompt === "early" || prompt === "empty") return complete()
  if (acp) {
    notify("session/update", { sessionId: "foreign", update: text("foreign") })
    update(text(prompt))
    update({ sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "private" } })
    update({ sessionUpdate: "tool_call", toolCallId: "tool-1", title: "Read file", status: "pending" })
    update({ sessionUpdate: "tool_call_update", toolCallId: "tool-1", status: "in_progress" })
    update({ sessionUpdate: "tool_call_update", toolCallId: "tool-1", status: "completed" })
    update(text("!"))
  } else {
    item("item/agentMessage/delta", { threadId: "other", delta: "leak" })
    item("item/agentMessage/delta", { turnId: "old", delta: "leak" })
    item("turn/completed", { turn: { id: "old", status: "completed" } })
    item("error", { willRetry: true, error: { message: "private" } })
    item("item/started", { item: { type: "commandExecution", id: "cmd" } })
    item("item/completed", { item: { type: "commandExecution", id: "cmd", exitCode: 1 } })
    item("item/started", { item: { type: "agentMessage", id: "m", text: "" } })
    item("item/agentMessage/delta", { itemId: "m", delta: prompt })
    item("item/completed", { item: { type: "agentMessage", id: "m", text: prompt + "!" } })
    item("thread/tokenUsage/updated", { tokenUsage: { last: { inputTokens: 1 } } })
    item("thread/tokenUsage/updated", {
      tokenUsage: { total: { inputTokens: 900 }, last: {
        inputTokens: 43, outputTokens: 17, cachedInputTokens: 0, reasoningOutputTokens: 8,
      } },
    })
  }
  complete()
}

for await (const line of createInterface({ input: process.stdin })) {
  appendFileSync(TRACE, line + "\n")
  const frame = JSON.parse(line)
  const { method, id, params } = frame
  assert.equal(frame.jsonrpc, acp ? "2.0" : undefined)
  if (!method) {
    assert(replies.has(id))
    replies.get(id)(frame)
    replies.delete(id)
  } else if (method === "initialize") {
    if (SCENARIO === "stall") continue
    if (SCENARIO === "auth" || SCENARIO === "quota" || SCENARIO === "denied") {
      send({ id, error: { code: SCENARIO === "auth" ? -32000 : -32001,
        message: SCENARIO === "denied" ? "Permission denied" : SCENARIO } })
      continue
    }
    initialized = acp
    result(id, acp ? {
      protocolVersion: SCENARIO === "wrong-version" ? 2 : 1,
      agentCapabilities: SCENARIO === "bad-capabilities" ? [] : {
        loadSession: SCENARIO === "bad-load" ? 1 : SCENARIO !== "no-load",
        mcpCapabilities: SCENARIO === "bad-mcp" ? null : { http: SCENARIO === "bad-http" ? "true" : SCENARIO === "http" },
      },
    } : { userAgent: "fake" })
  } else if (method === "initialized") {
    assert.equal(id, undefined)
    initialized = true
  } else if (method === "session/new" || method === "session/load") {
    assert(acp && initialized)
    if (SCENARIO === "open-failed") {
      send({ id, error: { code: -32601, message: "Unsupported capability" } })
      continue
    }
    sessionId = params.sessionId ?? "acp-session"
    if (method === "session/load") update(text("replayed"))
    result(id, method === "session/new" ? { sessionId } : {})
  } else if (method === "thread/start" || method === "thread/resume") {
    assert(!acp && initialized)
    sessionId = params.threadId ?? "codex-thread"
    result(id, { thread: {
      id: SCENARIO === "wrong-id" ? "different" : sessionId,
      status: { type: SCENARIO === "busy" ? "active" : "idle" },
      turns: SCENARIO === "ongoing" ? [{ id: "previous", status: "inProgress" }] : [],
    } })
  } else if (method === "session/prompt" || method === "turn/start") {
    assert.equal(acp ? params.sessionId : params.threadId, sessionId)
    void start(id, params)
  } else if (method === "session/cancel") {
    assert.equal(id, undefined)
    assert.equal(params.sessionId, sessionId)
    if (SCENARIO !== "ignore-cancel") complete(true)
  } else if (method === "turn/steer") {
    assert.deepEqual([params.threadId, params.expectedTurnId], [sessionId, turnId])
    if (SCENARIO === "stall-steer") continue
    item("item/agentMessage/delta", { itemId: "m", delta: params.input[0].text })
    result(id, { turnId })
  } else if (method === "turn/interrupt") {
    assert.deepEqual(params, { threadId: sessionId, turnId })
    if (SCENARIO === "late-interrupt") delayedInterrupt = id
    else result(id)
    if (SCENARIO !== "ignore-cancel") complete(true)
  } else {
    send({ id, error: { code: -32601, message: method } })
  }
}
