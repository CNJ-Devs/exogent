import { fileURLToPath } from "node:url"
import { describe, expect, it } from "vitest"
import { fixture, turn } from "./helpers.js"

const server = fileURLToPath(new URL("./acp-v1-server.mjs", import.meta.url))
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
