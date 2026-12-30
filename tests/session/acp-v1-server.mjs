import assert from "node:assert/strict"
import { appendFileSync } from "node:fs"
import { createInterface } from "node:readline"

const [kind, ...args] = process.argv.slice(2)
if (kind === "custom") {
  assert.deepEqual(args, ["serve", "two words"])
  assert.equal(process.env.ACP_TEST_PROFILE, "custom profile")
} else {
  assert.deepEqual(args, ["acp"])
}

const sessionId = kind + "-session"
const agentInfo = { name: kind, version: "1.0" }
const greetings = {
  antigravity: { agentInfo, agentCapabilities: { loadSession: true, sessionCapabilities: {} } },
  opencode: { agentInfo, agentCapabilities: { loadSession: true } },
  cursor: { agentCapabilities: { loadSession: true } },
  custom: {},
}
const configOptions = kind === "opencode" ? [{
  id: "provider", name: "Model", category: "model", type: "select", currentValue: "default",
  options: [{ name: "Default", value: "default" }, { name: "Chosen", value: "chosen" }],
}] : []
const frame = data => JSON.stringify({ jsonrpc: "2.0", ...data }) + "\r\n"
const reply = (id, result) => process.stdout.write(frame({ id, result }))
const scenario = process.env.ACP_SCENARIO

function permission(id, toolCallId) {
  return frame({
    id, method: "session/request_permission", params: {
      sessionId, toolCall: { toolCallId, title: "Read " + toolCallId, kind: "read" },
      options: [
        { kind: "allow_always", optionId: "persist", name: "Always allow" },
        { kind: "allow_once", optionId: toolCallId, name: "Allow once" },
      ],
    },
  })
}

function strayMessages() {
  const update = { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "stale" } }
  return permission("stray", "stale") + frame({ method: "session/update", params: { sessionId, update } })
}

let promptId
let replies = 0
for await (const line of createInterface({ input: process.stdin })) {
  appendFileSync(process.env.TRACE, line + "\n")
  const message = JSON.parse(line)
  const { id, method, params } = message
  assert.equal(message.jsonrpc, "2.0")
  if (method === "initialize") {
    assert.equal(params.protocolVersion, 1)
    if (process.env.ACP_BAD_HELLO) {
      process.stderr.write("private launch diagnostics\n")
      const bad = {
        unversioned: JSON.stringify({ id, result: { protocolVersion: 1 } }) + "\n",
        batch: "[]\n",
        malformed: "{bad json\n",
        "null-result": frame({ id, result: null }),
      }
      process.stdout.write(bad[process.env.ACP_BAD_HELLO])
      continue
    }
    if (scenario === "code-only") {
      process.stdout.write(frame({ id, error: { code: -32000 } }))
      continue
    }
    const greeting = frame({ id, result: { protocolVersion: 1, ...greetings[kind] } })
    const extra = scenario === "early-result" ? frame({ id: 2, result: { sessionId: "too-early" } }) : ""
    process.stdout.write(greeting + extra)
  } else if (method === "session/new") {
    const extra = scenario === "post-open" ? strayMessages() : ""
    process.stdout.write(frame({ id, result: { sessionId, configOptions } }) + extra)
  } else if (method === "session/set_config_option") {
    reply(id, { configOptions: configOptions.map(option => ({ ...option, currentValue: params.value })) })
  } else if (method === "session/set_model") {
    reply(id, {})
  } else if (method === "session/prompt") {
    assert.equal(params.sessionId, sessionId)
    if (params.prompt[0].text === "extensions") {
      const update = update => frame({ method: "session/update", params: { sessionId, update } })
      process.stdout.write(update({ sessionUpdate: "progress", message: "Indexing" })
        + update({ sessionUpdate: "usage_update", usage: { inputTokens: 120, outputTokens: 16 } })
        + frame({ id, result: { stopReason: "end_turn" } }))
    } else if (kind === "custom") {
      promptId = id
      process.stdout.write(permission(0, "first") + permission("grant", "second"))
    } else {
      const update = { sessionUpdate: "agent_message_chunk", content: params.prompt[0] }
      const extra = scenario === "post-turn" && params.prompt[0].text === "first" ? strayMessages() : ""
      process.stdout.write(frame({ method: "session/update", params: { sessionId, update } })
        + frame({ id, result: { stopReason: "end_turn", usage: { inputTokens: 15, cachedInputTokens: 0 } } }) + extra)
    }
  } else if (!method && ++replies === 2) {
    reply(promptId, { stopReason: "end_turn" })
  }
}
