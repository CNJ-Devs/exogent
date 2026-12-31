import { describe, expect, it } from "vitest"
import { extractUsage, parseCliEnvelope, parseCliEnvelopes, readUsage } from "../../src/adapters/index.js"
import { loadGoldenFixtures } from "../../src/testing/index.js"
import { fake, kinds, lines, run, turn } from "./helpers.js"

const turnId = turn.turnId
const started = { type: "turn_started", turnId }
const delta = (text: string) => ({ type: "output_delta", turnId, delta: text })
const tool = (toolCallId: string, toolName: string, phase: string) => ({ type: "tool_event", turnId, toolCallId, toolName, phase })
const completed = { type: "turn_completed", turnId }

describe("standalone usage extraction", () => {
  it("keeps the provider snapshot intact while normalizing only valid measurements", () => {
    const usage = Object.freeze({
      prompt_tokens: 0, completion_tokens: 4, input_tokens_details: { cached_tokens: 0, vendor: 9 },
      output_tokens_details: { reasoning_tokens: 3 }, cache_creation_input_tokens: 15, cost: "unrounded",
      duration_ms: 17, time_to_first_token_ms: 0.25,
    })
    const record = Object.freeze({ type: "result", usage, duration_ms: 0 })
    const metrics = { inputTokens: 0, outputTokens: 4, cachedInputTokens: 0, reasoningTokens: 3, durationMs: 0, ttftMs: 0.25 }
    expect(extractUsage(record)).toStrictEqual({ kind: "snapshot", raw: usage, metrics })
    expect(extractUsage(record).raw).toBe(usage)
    expect(readUsage(record)).toStrictEqual(metrics)
    expect(readUsage(usage)).toStrictEqual({ ...metrics, durationMs: 17 })
    expect(readUsage({ input_tokens: -1, output_tokens: 0.3, cachedInputTokens: Infinity, reasoningTokens: "0",
      duration_ms: NaN, ttftMs: -1 })).toStrictEqual({})
  })

  it("retains per-step details for inspection and uses the same additive counters as the live adapter", async () => {
    const tokens = { input: 3, output: 0, reasoning: 1, cache: { read: 0, write: 9 }, vendor: "raw" }
    const stdout = lines({ type: "text", part: { text: "ok" } }, { type: "step_finish", part: { tokens } },
      { type: "step_finish", tokens })
    const records = parseCliEnvelopes(stdout)
    const step = { kind: "step", raw: tokens, metrics: { inputTokens: 3, outputTokens: 0, reasoningTokens: 1, cachedInputTokens: 0 } }
    expect(records.slice(1).map(extractUsage)).toStrictEqual([step, step])
    expect((await run("opencode", { envOverrides: { STDOUT: stdout } })).at(-1)).toStrictEqual({
      ...completed, output: "ok", usage: { inputTokens: 6, outputTokens: 0, reasoningTokens: 2, cachedInputTokens: 0 },
    })
  })

  it("exposes the original single JSON envelope separately from the normalized turn", async () => {
    const record = { type: "result", result: "original", structured_output: { ok: true, additional: [false, 0] },
      usage: { input_tokens: 0, output_tokens: 2, service_tier: "fixture" } }
    const STDOUT = JSON.stringify(record, null, 2)
    const envelope = parseCliEnvelope(STDOUT)!
    expect(envelope).toStrictEqual(record)
    const events = await run("claude", { profile: { ...fake, outputFormat: "json" }, envOverrides: { STDOUT } })
    expect(events.at(-1)).toStrictEqual({ ...completed, output: JSON.stringify(record.structured_output), usage: readUsage(envelope) })
  })

  it("shares multiline framing for inline fields, nested braces and escaped quotes", async () => {
    const result = 'a } "quoted" \\ { }'
    const record = { usage: { input_tokens: 0 }, type: "result", result }
    const STDOUT = ['{"usage":{"input_tokens":0}', ', "type":"result",', ' "result":' + JSON.stringify(result), "}"].join("\r\n")
    expect(parseCliEnvelopes("banner\n" + STDOUT + "\n{}")).toStrictEqual([record, {}])
    const profile = { ...fake, outputFormat: "json" } as const
    const events = await run("cursor", { profile, envOverrides: { STDOUT } })
    expect(events.at(-1)).toStrictEqual({ ...completed, output: result, usage: { inputTokens: 0 } })
    const truncated = await run("cursor", { profile, envOverrides: { STDOUT: STDOUT.slice(0, -1) } })
    expect(truncated.at(-1)).toMatchObject({ type: "error", error: { code: "protocol_error" } })
    const interrupted = await run("cursor", { envOverrides: { STDOUT: '{"part":\n{"result":"done"}' } })
    expect(interrupted.at(-1)).toMatchObject({ type: "error", error: { code: "protocol_error" } })
  })
})

describe("CLI protocols", () => {
  it("decodes split UTF-8, handles snapshots, and retains zero-valued measurements without inventing fields", async () => {
    const STDOUT = lines(
      { type: "thread.started", thread_id: "abc" },
      { type: "turn.started" },
      { type: "item.updated", item: { type: "agent_message", id: "m1", text: "hello" } },
      { type: "item.completed", item: { type: "agent_message", id: "m1", text: "hello 🌍" } },
      { type: "item.started", item: { type: "command_execution", id: "cmd" } },
      { type: "item.completed", item: { type: "command_execution", id: "cmd", exit_code: 1 } },
      { type: "item.started", item: { type: "mcp_tool_call", id: "tool", tool: "lookup" } },
      { type: "item.completed", item: { type: "mcp_tool_call", id: "tool", tool: "lookup" } },
      { type: "item.completed", item: { type: "reasoning", id: "r" } },
      { type: "turn.completed", usage: { input_tokens: 0, cached_input_tokens: 0, output_tokens: 4, reasoning_output_tokens: 0, ttft_ms: 0 } },
    )
    const events = await run("codex", { envOverrides: { SCENARIO: "split", STDOUT } })
    expect(events).toStrictEqual([
      started, delta("hello"), delta(" 🌍"), tool("cmd", "command_execution", "started"),
      tool("cmd", "command_execution", "failed"), tool("tool", "lookup", "started"), tool("tool", "lookup", "completed"),
      { type: "progress", turnId, message: "Reasoning" },
      { ...completed, output: "hello 🌍", usage: { inputTokens: 0, cachedInputTokens: 0, outputTokens: 4, reasoningTokens: 0, ttftMs: 0 } },
    ])
  })

  it("does not repeat Claude partials or confuse a failed tool with a failed turn", async () => {
    const STDOUT = lines(
      { type: "system", subtype: "init", session_id: "cc" },
      { type: "stream_event", event: { type: "content_block_delta", delta: { type: "text_delta", text: "hey" } } },
      { type: "assistant", message: { content: [{ type: "text", text: "hey!" }] } },
      { type: "assistant", message: { content: [{ type: "tool_use", name: "Read", id: "a" }] } },
      { type: "user", message: { content: [{ type: "tool_result", tool_use_id: "a", is_error: true }] } },
      { type: "result", subtype: "success", result: "hey!", structured_output: { count: 0 }, duration_ms: 0,
        usage: { input_tokens: 3, cache_read_input_tokens: 0, output_tokens: 0 } },
    )
    expect(await run("claude", { envOverrides: { STDOUT } })).toStrictEqual([
      started, delta("hey"), delta("!"), tool("a", "Read", "started"), tool("a", "Read", "failed"),
      { ...completed, output: '{"count":0}', usage: { inputTokens: 3, cachedInputTokens: 0, outputTokens: 0, durationMs: 0 } },
    ])
  })

  it("adds OpenCode step metrics independently and uses native text and tool parts", async () => {
    const STDOUT = lines(
      { type: "step_start", sessionID: "ses" },
      { type: "text", part: { text: "hi " } },
      { type: "tool_use", part: { tool: "bash", callID: "1", state: { status: "completed" } } },
      { type: "step_finish", part: { tokens: { input: 2, output: 3, reasoning: 0, cache: { read: 1, write: 12 } } } },
      { type: "text", part: { text: "there" } },
      { type: "step_finish", part: { tokens: { input: 3, output: 0, cache: { read: 4 } } } },
    )
    expect(await run("opencode", { envOverrides: { STDOUT } })).toStrictEqual([
      started, delta("hi "), tool("1", "bash", "completed"), delta("there"),
      { ...completed, output: "hi there", usage: { inputTokens: 5, outputTokens: 3, cachedInputTokens: 5, reasoningTokens: 0 } },
    ])
  })

  it("decodes Cursor tool calls and the authoritative result without duplicating the answer", async () => {
    const STDOUT = lines(
      { type: "assistant", chat_id: "abc", message: { content: [{ type: "text", text: "hello" }] } },
      { type: "tool_call", call_id: "x", tool_call: { readToolCall: {} }, subtype: "started" },
      { type: "tool_call", call_id: "x", tool_call: { readToolCall: {} }, subtype: "completed" },
      { type: "result", subtype: "success", is_error: false, result: "hello", usage: { outputTokens: 1 } },
    )
    expect(await run("cursor", { envOverrides: { STDOUT } })).toStrictEqual([
      started, delta("hello"), tool("x", "readToolCall", "started"), tool("x", "readToolCall", "completed"),
      { ...completed, output: "hello", usage: { outputTokens: 1 } },
    ])
  })

  it("decodes unified grok 2.0 stream-json thinking, incremental assistant deltas, cacheReadTokens, and json output", async () => {
    const streamOut = lines(
      { type: "system", subtype: "init", session_id: "grok-stream" },
      { type: "user", message: { role: "user", content: [{ type: "text", text: "count" }] }, session_id: "grok-stream" },
      { type: "thinking", subtype: "delta", text: "internal reasoning", session_id: "grok-stream", timestamp_ms: 1 },
      { type: "thinking", subtype: "completed", session_id: "grok-stream", timestamp_ms: 2 },
      { type: "assistant", message: { role: "assistant", content: [{ type: "text", text: "1 " }] }, session_id: "grok-stream", timestamp_ms: 3 },
      { type: "assistant", message: { role: "assistant", content: [{ type: "text", text: "2" }] }, session_id: "grok-stream", timestamp_ms: 4 },
      { type: "assistant", message: { role: "assistant", content: [{ type: "text", text: "1 2" }] }, session_id: "grok-stream" },
      {
        type: "result", subtype: "success", duration_ms: 42, is_error: false, result: "1 2", session_id: "grok-stream",
        usage: { inputTokens: 100, outputTokens: 12, cacheReadTokens: 40, cacheWriteTokens: 0, reasoningTokens: 8 },
      },
    )
    expect(await run("cursor", { envOverrides: { STDOUT: streamOut } })).toStrictEqual([
      started, delta("1 "), delta("2"),
      {
        ...completed, output: "1 2",
        usage: { inputTokens: 100, cachedInputTokens: 40, outputTokens: 12, reasoningTokens: 8, durationMs: 42 },
      },
    ])

    // Truncated stream containing only thinking deltas must fail closed (never produce a false green).
    const thinkingOnly = lines(
      { type: "thinking", subtype: "delta", text: "still thinking", timestamp_ms: 1 },
    )
    expect((await run("cursor", { envOverrides: { STDOUT: thinkingOnly } })).at(-1))
      .toMatchObject({ type: "error", error: { code: "protocol_error" } })

    // Single-object --output-format json response ({ text, stopReason, sessionId, usage }).
    const singleJson = JSON.stringify({
      text: "done", stopReason: "end_turn", sessionId: "grok-json",
      usage: { inputTokens: 20, outputTokens: 5, cacheReadTokens: 4, reasoningTokens: 2 },
    }, null, 2)
    expect(await run("cursor", { profile: { ...fake, outputFormat: "json" }, envOverrides: { STDOUT: singleJson } }))
      .toStrictEqual([
        started, delta("done"),
        {
          ...completed, output: "done",
          usage: { inputTokens: 20, cachedInputTokens: 4, outputTokens: 5, reasoningTokens: 2 },
        },
      ])
  })

  it("decodes pretty Antigravity responses with camelCase usage and ignores malformed measurements", async () => {
    const STDOUT = JSON.stringify({
      conversation_id: "c", response: "done", usage: { inputTokens: -1, cachedInputTokens: null, outputTokens: 1.5,
        reasoningTokens: "4", durationMs: 0, ttftMs: 0.2 },
    }, null, 2)
    expect(await run("antigravity", { envOverrides: { STDOUT } })).toStrictEqual([
      started, delta("done"), { ...completed, output: "done", usage: { durationMs: 0, ttftMs: 0.2 } },
    ])
  })

  it("accepts custom plain text and does not scan successful prose for error words", async () => {
    const STDOUT = "Try this\nPlease log in"
    expect(await run("custom", { envOverrides: { STDOUT } })).toStrictEqual([
      started, delta("Try this"), delta("\nPlease log in"), { ...completed, output: STDOUT },
    ])
  })

  it("preserves internal whitespace of plain text without emitting NDJSON framing", async () => {
    const text = "heading\n\nparagraph 1\n \nparagraph 2"
    const events = await run("custom", { envOverrides: { STDOUT: text } })
    expect(events.flatMap(event => event.type === "output_delta" ? [event.delta] : []).join("")).toBe(text)
    expect(events.at(-1)).toStrictEqual({ ...completed, output: text })
    expect(await run("custom", { envOverrides: { STDOUT: '\n\n{"result":"ok"}\n\n' } }))
      .toEqual([started, delta("ok"), { ...completed, output: "ok" }])
  })

  it("lets the actual Codex outcome supersede a reconnect notice, without ignoring other errors", async () => {
    const reconnect = { type: "error", message: "Reconnecting... 1/5" }
    const success = { type: "turn.completed" }
    const failure = { type: "turn.failed", error: { message: "HTTP 401" } }
    const message = { type: "item.completed", item: { type: "agent_message", text: "recovered" } }
    const last = async (...records: unknown[]) => (await run("codex", { envOverrides: { STDOUT: lines(...records) } })).at(-1)
    expect(await last(reconnect, message, success)).toEqual({ ...completed, output: "recovered" })
    expect(await last(reconnect, failure)).toMatchObject({ type: "error", error: { code: "needs_auth" } })
    expect(await last(reconnect)).toMatchObject({ type: "error", error: { code: "transient_network", retryable: true } })
    expect(await last({ ...reconnect, code: "process_failed" }, success))
      .toMatchObject({ type: "error", error: { code: "process_failed" } })
    expect(await last({ type: "error", message: "Unexpected failure" }, success)).toMatchObject({ type: "error" })
  })

  it.each(kinds)("rejects a false green from %s even with a trailing completion", async kind => {
    const STDOUT = lines({ type: "error", error: { code: "quota_exhausted", retryable: true, message: "sensitive" } },
      { type: "turn.completed" })
    const events = await run(kind, { envOverrides: { STDOUT } })
    expect(events).toStrictEqual([started, { type: "error", turnId, error: {
      code: "quota_exhausted", retryable: true, message: "Usage limit reached.",
    } }])
  })

  it.each([
    ["codex", { type: "turn.failed", error: { message: "thread not found" } }, "session_gone", false],
    ["claude", { type: "result", is_error: true, result: "Please log in" }, "needs_auth", false],
    ["antigravity", { status: "ERROR", response: "model is not supported" }, "model_unsupported", false],
    ["opencode", { type: "error", error: { data: { message: "context window exceeded" } } }, "context_overflow", false],
    ["cursor", { type: "result", result: "success", permission_denials: [{}] }, "permission_denied", false],
    ["custom", { result: '{"error":{"message":"ECONNRESET"}}' }, "transient_network", true],
    ["custom", { success: true, is_error: "true" }, "protocol_error", false],
  ] as const)("classifies %s error envelopes as %s", async (kind, record, code, retryable) => {
    const events = await run(kind, { envOverrides: { STDOUT: lines(record) } })
    expect(events).toEqual([started, { type: "error", turnId, error: { code, retryable, message: expect.any(String) } }])
  })

  it("checks embedded Codex final envelopes and rejects truncated, empty and malformed responses", async () => {
    for (const STDOUT of ["", "{", "not an envelope", lines({ type: "thread.started" }),
      lines({ type: "item.completed", item: { type: "agent_message", text: "partial" } })]) {
      expect((await run("codex", { envOverrides: { STDOUT } })).at(-1))
        .toMatchObject({ type: "error", error: { code: "protocol_error" } })
    }
    const STDOUT = lines({ type: "item.completed", item: { type: "agent_message", text: '{"status":"failed","error":"quota"}' } },
      { type: "turn.completed" })
    expect((await run("codex", { envOverrides: { STDOUT } })).at(-1))
      .toMatchObject({ type: "error", error: { code: "quota_exhausted" } })
  })

  it("honors nonzero exits even with success metadata and never echoes sensitive stderr", async () => {
    const events = await run("codex", { envOverrides: {
      STDOUT: lines({ type: "turn.completed" }), STDERR: "secret prompt: ECONNRESET", EXIT_CODE: "2",
    } })
    expect(events).toEqual([started, { type: "error", turnId, error: {
      code: "transient_network", retryable: true, message: "Temporary network failure.",
    } }])
  })

  it("never promotes metadata, unfinished deltas or a malformed error to a successful result", async () => {
    for (const records of [
      [{ type: "system", text: "initializing" }],
      [{ type: "output_delta", delta: "partial" }],
      [{ type: "tool_result", result: "tool output alone" }],
      [{ type: "turn.completed" }, { type: "turn.started" }],
      [{ type: "turn.completed" }, { type: "error", message: "Invalid JSON response" }],
      [{ type: "result", isError: "false", result: "invalid" }, { type: "turn.completed" }],
    ]) {
      const events = await run("custom", { envOverrides: { STDOUT: lines(...records) } })
      expect(events.at(-1), JSON.stringify(records)).toMatchObject({ type: "error", error: { code: "protocol_error" } })
    }
  })

  it("does not allow a native step handler to swallow a turn-level denial", async () => {
    const STDOUT = lines(
      { type: "text", part: { text: "partial" } },
      { type: "step_finish", denied_actions: ["edit"], part: { tokens: { input: 1 } } },
    )
    expect((await run("opencode", { envOverrides: { STDOUT } })).at(-1))
      .toMatchObject({ type: "error", error: { code: "permission_denied" } })
  })

  it("scopes a Cursor tool failure to the call when the turn later succeeds", async () => {
    const STDOUT = lines(
      { type: "tool_call", call_id: "c", name: "edit", subtype: "failed", is_error: true },
      { type: "result", subtype: "success", result: "ok" },
    )
    expect(await run("cursor", { envOverrides: { STDOUT } }))
      .toEqual([started, tool("c", "edit", "failed"), delta("ok"), { ...completed, output: "ok" }])
  })

  it.each([
    ["cursor", { type: "tool_call", call_id: "c", name: "edit", subtype: "failed", denied_actions: ["edit"] }],
    ["opencode", { type: "tool_use", part: { callID: "o", tool: "edit" }, permission_denials: [{ tool: "edit" }] }],
  ] as const)("keeps explicit denials authoritative on %s tool records", async (kind, record) => {
    const STDOUT = lines(record, { type: "result", subtype: "success", result: "ok" })
    expect((await run(kind, { envOverrides: { STDOUT } })).at(-1))
      .toMatchObject({ type: "error", error: { code: "permission_denied" } })
  })

  it("rejects an OpenCode error finish after partial text", async () => {
    const STDOUT = lines({ type: "text", part: { text: "unfinished" } }, { type: "step_finish", part: { reason: "error" } })
    expect((await run("opencode", { envOverrides: { STDOUT } })).at(-1)).toMatchObject({ type: "error" })
  })

  it.each([
    ["cursor", { type: "tool_call", call_id: "x", subtype: "failed", error: "EACCES: permission denied" }],
    ["opencode", { type: "tool_use", part: { callID: "x", state: { status: "error" } }, error: { code: "EACCES" } }],
    ["custom", { type: "tool_result", is_error: true, result: "permission denied" }],
    ["custom", { type: "tool_event", toolCallId: "x", phase: "failed", error: "EACCES" }],
  ] as const)("keeps a recoverable %s file operation failure local to the tool", async (kind, record) => {
    const last = async (toolRecord: object) => (await run(kind, {
      envOverrides: { STDOUT: lines(toolRecord, { type: "result", result: "recovered" }) },
    })).at(-1)
    expect(await last(record)).toEqual({ ...completed, output: "recovered" })
    expect(await last({ ...record, status: 403 })).toEqual({ ...completed, output: "recovered" })
    expect(await last({ ...record, permission_denied: true }))
      .toMatchObject({ type: "error", error: { code: "permission_denied" } })
    expect(await last({ ...record, subtype: "error_permission_denied" }))
      .toMatchObject({ type: "error", error: { code: "permission_denied" } })
  })

  it.each([
    [{ data: { message: "HTTP 429" } }, "quota_exhausted", true],
    [{ code: "needs_auth" }, "needs_auth", false],
    [{ code: "transient_network", retryable: false }, "transient_network", false],
  ] as const)("uses the detailed OpenCode failure following a bare error finish (%s)", async (error, code, retryable) => {
    const STDOUT = lines({ type: "step_finish", part: { reason: "error" } }, { type: "error", error })
    expect((await run("opencode", { envOverrides: { STDOUT } })).at(-1))
      .toMatchObject({ type: "error", error: { code, retryable } })
  })

  it.each(loadGoldenFixtures().cliOutputs.filter(({ input }) => input.exitCode !== null))(
    "preserves the core verdict $expected for subprocess fixture %#", async ({ input, expected }) => {
      const STDOUT = typeof input.envelope === "string" ? input.envelope : JSON.stringify(input.envelope)
      const events = await run("custom", { envOverrides: { STDOUT, STDERR: input.stderr, EXIT_CODE: String(input.exitCode) } })
      const last = events.at(-1)
      expect(last, STDOUT).toMatchObject(expected === "ok" ? completed : { type: "error", error: { code: expected } })
    },
  )
})
