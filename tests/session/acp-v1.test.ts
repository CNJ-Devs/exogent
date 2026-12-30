import { fileURLToPath } from "node:url"
import { describe, expect, it, vi } from "vitest"
import { fixture, turn } from "./helpers.js"

const server = fileURLToPath(new URL("./acp-v1-server.mjs", import.meta.url))
const cursor = { command: process.execPath, commandArgs: [server, "cursor"] }
const launch = {
  command: process.execPath, args: [server, "custom", "serve", "two words"], env: { ACP_TEST_PROFILE: "custom profile" },
}

describe("ACP v1 interoperability", () => {
  it.each(["antigravity", "opencode", "cursor"])(
    "negotiates %s without requiring agentInfo or sessionCapabilities", async kind => {
      const { session, run, trace, pids } = fixture(kind, {
        profile: { command: process.execPath, commandArgs: [server, kind] }, model: "chosen",
      })
      const sessionId = kind + "-session"
      for (const turnId of ["first", "second"]) {
        const prompt = turn.prompt + turnId
        expect(await run({ turnId, prompt })).toEqual([
          { type: "turn_started", turnId },
          { type: "output_delta", turnId, delta: prompt },
          { type: "turn_completed", turnId, output: prompt, usage: { inputTokens: 15, cachedInputTokens: 0 } },
        ])
      }
      expect(pids).toHaveLength(1)
      expect(session.binding).toMatchObject({ agentId: kind, transport: "acp-v1", source: "profile", sessionId })
      const selection = kind === "opencode"
        ? { method: "session/set_config_option", params: { sessionId, configId: "provider", value: "chosen" } }
        : { method: "session/set_model", params: { sessionId, modelId: "chosen" } }
      expect(trace()).toMatchObject([
        { method: "initialize" }, { method: "session/new" }, selection,
        { method: "session/prompt" }, { method: "session/prompt" },
      ])
    })

  it("keeps concurrent numeric and string permission IDs distinct on a custom launch", async () => {
    let denyFirst!: () => void
    const { run, trace, session } = fixture("local-agent", {
      launch,
      onPermissionRequest({ requestId }) {
        if (requestId === "0") return new Promise(resolve => { denyFirst = () => resolve("deny") })
        denyFirst()
        return "allow_session"
      },
    })
    expect(await run()).toMatchObject([
      { type: "turn_started" },
      { type: "permission_request", requestId: "0", toolName: "Read first" },
      { type: "permission_request", requestId: "grant", toolName: "Read second" },
      { type: "turn_completed" },
    ])
    expect(session.binding).toMatchObject({ agentId: "local-agent", transport: "acp-v1", source: "launch" })
    expect(trace().slice(3)).toEqual(expect.arrayContaining([
      { jsonrpc: "2.0", id: 0, result: { outcome: { outcome: "cancelled" } } },
      { jsonrpc: "2.0", id: "grant", result: { outcome: { outcome: "selected", optionId: "second" } } },
    ]))
  })

  it("does not infer resume support from a minimal v1 greeting", async () => {
    const { run, trace, session } = fixture("local-agent", { launch, sessionId: "existing" })
    expect((await run()).at(-1)).toMatchObject({ type: "error", error: { code: "unsupported_capability" } })
    expect(trace().map(frame => frame.method)).toEqual(["initialize"])
    expect(session.binding).toBeUndefined()
  })

  it("preserves vendor progress and usage sent in the same write as the prompt result", async () => {
    const { run } = fixture("local-agent", { launch })
    expect(await run({ ...turn, prompt: "extensions" })).toMatchObject([
      { type: "turn_started" }, { type: "progress", message: "Indexing" },
      { type: "turn_completed", usage: { inputTokens: 120, outputTokens: 16 } },
    ])
  })

  it("ignores a session ID received before the matching session/new request", async () => {
    const { run, session, trace } = fixture("cursor", { profile: cursor, envOverrides: { ACP_SCENARIO: "early-result" } })
    expect((await run()).at(-1)).toMatchObject({ type: "turn_completed" })
    expect(session.binding?.sessionId).toBe("cursor-session")
    expect(trace()).toMatchObject([
      { method: "initialize", id: 1 }, { method: "session/new", id: 2 },
      { method: "session/prompt", params: { sessionId: "cursor-session" } },
    ])
  })

  it.each(["post-open", "post-turn"])("discards %s text and denies permissions sent before the next prompt", async scenario => {
    const onPermissionRequest = vi.fn(() => "allow_once" as const)
    const { run, trace } = fixture("cursor", {
      profile: cursor, onPermissionRequest, envOverrides: { ACP_SCENARIO: scenario },
    })
    const first = await run({ turnId: "one", prompt: "first" })
    const second = await run({ turnId: "two", prompt: "second" })
    for (const [events, text] of [[first, "first"], [second, "second"]] as const) {
      expect(events).toMatchObject([
        { type: "turn_started" }, { type: "output_delta", delta: text }, { type: "turn_completed", output: text },
      ])
    }
    expect(onPermissionRequest).not.toHaveBeenCalled()
    await vi.waitFor(() => expect(trace().filter(frame => frame.id === "stray")).toEqual([
      { jsonrpc: "2.0", id: "stray", result: { outcome: { outcome: "cancelled" } } },
    ]))
  })

  it("classifies an authentication error by code even when the agent omits the message", async () => {
    const { run, trace } = fixture("cursor", { profile: cursor, envOverrides: { ACP_SCENARIO: "code-only" } })
    expect((await run()).at(-1)).toMatchObject({ type: "error", error: { code: "needs_auth" } })
    expect(trace().map(frame => frame.method)).toEqual(["initialize"])
  })

  it.each(["unversioned", "batch", "malformed", "null-result"])(
    "closes on a %s greeting without forwarding diagnostics or retrying", async scenario => {
      const { run, iterator, trace, pids } = fixture("local-agent", {
        launch, acpBridge: launch, envOverrides: { ACP_BAD_HELLO: scenario },
      })
      const events = await run()
      expect(events).toMatchObject([{ type: "turn_started" }, { type: "error", error: { code: "protocol_error" } }])
      expect(JSON.stringify(events)).not.toContain("private")
      expect((await iterator.next()).done).toBe(true)
      expect(trace().map(frame => frame.method)).toEqual(["initialize"])
      expect(pids).toHaveLength(1)
    })
})
