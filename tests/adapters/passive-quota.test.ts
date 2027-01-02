import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, expect, it } from "vitest"
import { parseClaudeRateLimitEvent } from "../../src/adapters/claude.js"
import { parseCursorQuotaLimitObservation } from "../../src/adapters/cursor.js"
import {
  claudeAdapter, cursorAdapter, parsePassiveQuotaObservation, type CliEventSink, type QuotaObservation,
} from "../../src/adapters/index.js"
import { createSession } from "../../src/session/index.js"
import { lines, run, turn } from "./helpers.js"

interface FixtureCase {
  name: string
  input: unknown
  expected: QuotaObservation
}

interface NegativeCase {
  name: string
  provider: string
  input: unknown
}

interface PassiveQuotaFixtures {
  observedAt: string
  claude: FixtureCase[]
  cursor: FixtureCase[]
  negative: NegativeCase[]
}

const fixtures: PassiveQuotaFixtures = JSON.parse(
  readFileSync(new URL("../../fixtures/passive-quota-observations.json", import.meta.url), "utf8"),
)

const turnId = turn.turnId

function makeSink(observations?: QuotaObservation[]): CliEventSink {
  return {
    delta() {},
    resultPart() {},
    message() {},
    progress() {},
    fail() {},
    tool() {},
    addUsage() {},
    ...(observations !== undefined && { quotaObservation(obs) { observations.push(obs) } }),
  }
}

describe("passive quota observation conformance fixtures (#41)", () => {
  it.each(fixtures.claude)("claude: $name", ({ input, expected }) => {
    const opts = { observedAt: fixtures.observedAt }
    expect(parseClaudeRateLimitEvent(input, opts)).toStrictEqual(expected)
    expect(parsePassiveQuotaObservation("claude", input, opts)).toStrictEqual(expected)
    expect(parsePassiveQuotaObservation(claudeAdapter, input, opts)).toStrictEqual(expected)
    expect(claudeAdapter.parseQuotaObservation?.(input, opts)).toStrictEqual(expected)

    const serialized = JSON.stringify(expected)
    expect(serialized).not.toContain("private-user@example.invalid")
    expect(serialized).not.toContain("acct-secret-123")
    expect(serialized).not.toContain("Jane Doe")
    expect(serialized).not.toContain("jane_doe")
    expect(serialized).not.toContain("550e8400")
    expect(serialized).not.toContain("cc-private-session")
  })

  it.each(fixtures.cursor)("cursor: $name", ({ input, expected }) => {
    const opts = { observedAt: fixtures.observedAt }
    expect(parseCursorQuotaLimitObservation(input, opts)).toStrictEqual(expected)
    expect(parsePassiveQuotaObservation("cursor", input, opts)).toStrictEqual(expected)
    expect(parsePassiveQuotaObservation(cursorAdapter, input, opts)).toStrictEqual(expected)
    expect(cursorAdapter.parseQuotaObservation?.(input, opts)).toStrictEqual(expected)

    const serialized = JSON.stringify(expected)
    expect(serialized).not.toContain("alice@example.invalid")
    expect(serialized).not.toContain("acct-secret-123")
    expect(serialized).not.toContain("claude-acct-secret-123")
    expect(serialized).not.toContain("claude-jane_doe")
    expect(serialized).not.toContain("sk-secret-token")
    expect(serialized).not.toContain("Bearer")
    expect(serialized).not.toContain("/internal/secret/path.js")
  })

  it.each(fixtures.negative)("negative: $name", ({ provider, input }) => {
    const opts = { observedAt: fixtures.observedAt }
    expect(parsePassiveQuotaObservation(provider, input, opts)).toBeUndefined()
    if (provider === "claude") {
      expect(parseClaudeRateLimitEvent(input, opts)).toBeUndefined()
    } else if (provider === "cursor") {
      expect(parseCursorQuotaLimitObservation(input, opts)).toBeUndefined()
    }
  })

  it("degrades cleanly on non-JSON JS edge values (NaN, Infinity, null, undefined, primitives, secrets)", () => {
    const opts = { observedAt: fixtures.observedAt }
    const badClaude = [
      null, undefined, 0, true, [], "", "plain text",
      { type: "rate_limit_event", rate_limit_info: { status: "allowed", rateLimitType: "five_hour", utilization: Number.NaN } },
      { type: "rate_limit_event", rate_limit_info: { status: "allowed", rateLimitType: "five_hour", utilization: Number.POSITIVE_INFINITY } },
      { type: "rate_limit_event", rate_limit_info: { status: "allowed", rateLimitType: "five_hour", utilization: Number.NEGATIVE_INFINITY } },
      { type: "rate_limit_event", rate_limit_info: { status: "allowed", rateLimitType: "five_hour", resetsAt: Number.NaN } },
      { type: "rate_limit_event", rate_limit_info: { status: "allowed", rateLimitType: "five_hour", resetsAt: Number.POSITIVE_INFINITY } },
      { type: "rate_limit_event", rate_limit_info: "malformed" },
      { type: "rate_limit_event", rate_limit_info: { windows: "not-an-array" } },
      { type: "rate_limit_event", rate_limit_info: { five_hour: "not-an-object" } },
    ]
    for (const value of badClaude) {
      expect(parseClaudeRateLimitEvent(value, opts)).toBeUndefined()
    }

    const badCursor = [
      null, undefined, 0, true, [], "", "   ",
      { type: "error", error: { message: "3P model limit reached", pool: "3p", resetsAt: Number.NaN } },
      { type: "error", error: { message: "3P model limit reached", pool: "3p", resetsAt: Number.POSITIVE_INFINITY } },
      { type: "error", error: { message: "3P model limit reached", pool: "3p", retryAfterSeconds: Number.POSITIVE_INFINITY } },
      { type: "error", error: { message: "3P model limit reached", pool: "3p", usedPercent: Number.NaN } },
      { type: "error", error: { message: "3P model limit reached", pool: "3p", utilization: -1 } },
    ]
    for (const value of badCursor) {
      expect(parseCursorQuotaLimitObservation(value, opts)).toBeUndefined()
    }

    // Secret-like or non-allowlisted model fields (including prefix-spoofed secrets & emails) never leak.
    for (const badModel of [
      "sk-ant-secret-key-123",
      "acct-secret-123",
      "openai/acct-secret-123",
      "claude-acct-secret-123",
      "claude-jane_doe",
      "gpt-acct-secret-123",
      "claude-opus-123456789012",
      "Jane Doe",
    ]) {
      const parsed = parseCursorQuotaLimitObservation(
        { type: "error", error: { message: "3P model limit reached", pool: "3p", model: badModel } },
        opts,
      )
      expect(parsed).toBeDefined()
      expect(parsed?.model).toBeUndefined()
      expect(JSON.stringify(parsed)).not.toContain(badModel)

      const parsedClaude = parseClaudeRateLimitEvent(
        { type: "rate_limit_event", rate_limit_info: { status: "allowed", rateLimitType: "five_hour", model: badModel, utilization: 0.4 } },
        opts,
      )
      expect(parsedClaude).toBeDefined()
      expect(parsedClaude?.model).toBeUndefined()
      expect(JSON.stringify(parsedClaude)).not.toContain(badModel)
    }

    // Valid real model IDs across families remain accepted.
    for (const goodModel of [
      "claude-opus-4-6",
      "claude-sonnet-4-6",
      "claude-3-7-sonnet-20250219",
      "claude-3.5-sonnet",
      "anthropic/claude-sonnet-4-5",
      "gpt-5.4",
      "gpt-4o-mini",
      "gpt-5.3-codex",
      "o3-mini",
      "gemini-2.5-pro",
    ]) {
      const parsed = parseCursorQuotaLimitObservation(
        { type: "error", error: { message: "3P model limit reached", pool: "3p", model: goodModel } },
        opts,
      )
      expect(parsed?.model).toBe(goodModel)
    }

    // P1-3 & P1-4: adversarial whitespace scaling (ReDoS) and 5,000-digit durations complete linearly without throwing.
    const startMs = performance.now()
    const redos = parseCursorQuotaLimitObservation("3p limit reached model" + " ".repeat(20_000) + "!", opts)
    const elapsedMs = performance.now() - startMs
    expect(redos).toMatchObject({ provider: "cursor", source: "cursor_3p_limit", limited: true, pool: "third_party" })
    expect(redos?.model).toBeUndefined()
    expect(elapsedMs).toBeLessThan(100)

    const hugeDuration = parseCursorQuotaLimitObservation("3p limit reached retry in " + "9".repeat(5_000) + "s", opts)
    expect(hugeDuration).toMatchObject({ provider: "cursor", source: "cursor_3p_limit", limited: true, pool: "third_party" })
    expect(hugeDuration?.resetsAt).toBeUndefined()

    // R3 P1: truncation at 16,384 chars right before '@' must drop the partial token rather than unmasking an email local-part.
    const prefix = "3p limit reached "
    const padLen = 16_384 - prefix.length - "claude-opus-4-6".length
    const truncatedBeforeAt = prefix + "x ".repeat(Math.floor(padLen / 2)) + (padLen % 2 ? " " : "") + "claude-opus-4-6@example.org"
    const truncObs = parseCursorQuotaLimitObservation(truncatedBeforeAt, opts)
    expect(truncObs).toMatchObject({ provider: "cursor", source: "cursor_3p_limit", limited: true, pool: "third_party" })
    expect(truncObs?.model).toBeUndefined()
    expect(JSON.stringify(truncObs)).not.toContain("claude-opus-4-6")

    // R3 P2-1: untruncated ~16 KiB unbroken non-whitespace characters without '@' stay strictly linear (< 20ms).
    const unbrokenStart = performance.now()
    const unbrokenObs = parseCursorQuotaLimitObservation("3p limit reached " + "a".repeat(16_360), opts)
    expect(parseCursorQuotaLimitObservation("a".repeat(16_384), opts)).toBeUndefined()
    const unbrokenMs = performance.now() - unbrokenStart
    expect(unbrokenObs).toMatchObject({ provider: "cursor", source: "cursor_3p_limit", limited: true, pool: "third_party" })
    expect(unbrokenMs).toBeLessThan(20)
  })
})

describe("passive quota runtime hooks (readEvent, oneshot, and Claude stream-json)", () => {
  it("invokes sink.quotaObservation in readEvent without requiring sink support or swallowing Cursor errors", () => {
    const claudeRecord = fixtures.claude[0]!.input as Record<string, unknown>
    const observedClaude: QuotaObservation[] = []
    expect(claudeAdapter.readEvent!(claudeRecord, makeSink(observedClaude))).toBe(true)
    expect(observedClaude).toHaveLength(1)
    expect(observedClaude[0]).toMatchObject({
      provider: "claude",
      source: "claude_rate_limit_event",
      status: "ok",
      pool: "five_hour",
      resetsAt: "2027-01-01T07:00:00.000Z",
    })
    // Backward compatibility: sinks without quotaObservation work without throwing.
    expect(claudeAdapter.readEvent!(claudeRecord, makeSink())).toBe(true)

    const cursorRecord = fixtures.cursor[0]!.input as Record<string, unknown>
    const observedCursor: QuotaObservation[] = []
    // Terminal error records must return false so the driver still classifies the error.
    expect(cursorAdapter.readEvent!(cursorRecord, makeSink(observedCursor))).toBe(false)
    expect(observedCursor).toHaveLength(1)
    expect(observedCursor[0]).toMatchObject({
      provider: "cursor",
      source: "cursor_3p_limit",
      limited: true,
      pool: "third_party",
      model: "claude-opus-4-6",
      resetsAt: "2027-01-02T00:00:00.000Z",
    })
    expect(cursorAdapter.readEvent!(cursorRecord, makeSink())).toBe(false)
  })

  it("extracts Claude rate_limit_event in oneshot execution without altering AgentEvent stream", async () => {
    const observed: QuotaObservation[] = []
    const STDOUT = lines(
      { type: "system", subtype: "init", session_id: "cc-1" },
      fixtures.claude[0]!.input,
      { type: "stream_event", event: { type: "content_block_delta", delta: { type: "text_delta", text: "Hello" } } },
      { type: "assistant", message: { content: [{ type: "text", text: "Hello!" }] } },
      fixtures.claude[1]!.input,
      {
        type: "result", subtype: "success", result: "Hello!", duration_ms: 10,
        usage: { input_tokens: 4, output_tokens: 2 },
      },
    )
    const events = await run("claude", {
      envOverrides: { STDOUT },
      onQuotaObservation: obs => observed.push(obs),
    })

    expect(events).toStrictEqual([
      { type: "turn_started", turnId },
      { type: "output_delta", turnId, delta: "Hello" },
      { type: "output_delta", turnId, delta: "!" },
      { type: "turn_completed", turnId, output: "Hello!", usage: { inputTokens: 4, outputTokens: 2, durationMs: 10 } },
    ])
    expect(observed).toHaveLength(2)
    expect(observed[0]).toMatchObject({ provider: "claude", status: "ok", pool: "five_hour", resetsAt: "2027-01-01T07:00:00.000Z" })
    expect(observed[1]).toMatchObject({ provider: "claude", status: "warning", pool: "five_hour", resetsAt: "2027-01-01T07:00:00.000Z" })
    expect(observed[0]!.windows[0]).toMatchObject({ window: "5h", usedPercent: 42, remainingPercent: 58 })
    expect(observed[1]!.windows[0]).toMatchObject({ window: "5h", usedPercent: 85.4, remainingPercent: 14.6 })
  })

  it("isolates throwing onQuotaObservation callbacks so the turn stream stays intact", async () => {
    const STDOUT = lines(
      fixtures.claude[0]!.input,
      { type: "result", subtype: "success", result: "ok" },
    )
    const events = await run("claude", {
      envOverrides: { STDOUT },
      onQuotaObservation() { throw new Error("caller bug") },
    })
    expect(events).toStrictEqual([
      { type: "turn_started", turnId },
      { type: "output_delta", turnId, delta: "ok" },
      { type: "turn_completed", turnId, output: "ok" },
    ])
  })

  it("extracts Cursor 3P limit observations once from error envelopes and stderr fallbacks", async () => {
    // 1. Unified grok result error envelope + matching text echoed on stderr -> emits exactly ONE observation
    //    without altering existing core error classification.
    const fromResultEnvelope: QuotaObservation[] = []
    const resultEvents = await run("cursor", {
      envOverrides: {
        STDOUT: lines(fixtures.cursor[0]!.input),
        STDERR: "Error: You have reached your 3P model limit for claude-opus-4-6. Resets at 2027-01-02T00:00:00Z.",
        EXIT_CODE: "1",
      },
      onQuotaObservation: obs => fromResultEnvelope.push(obs),
    })
    expect(resultEvents).toStrictEqual([
      { type: "turn_started", turnId },
      { type: "error", turnId, error: { code: "process_failed", message: "Executor process failed.", retryable: false } },
    ])
    expect(fromResultEnvelope).toHaveLength(1)
    expect(fromResultEnvelope[0]).toMatchObject({
      provider: "cursor",
      source: "cursor_3p_limit",
      status: "limited",
      limited: true,
      pool: "third_party",
      model: "claude-opus-4-6",
      resetsAt: "2027-01-02T00:00:00.000Z",
    })

    // 2. Structured quota_exhausted error envelope -> preserves quota_exhausted error + extracts observation once.
    const fromErrorEnvelope: QuotaObservation[] = []
    const errorEvents = await run("cursor", {
      envOverrides: {
        STDOUT: lines(fixtures.cursor[1]!.input),
        EXIT_CODE: "1",
      },
      onQuotaObservation: obs => fromErrorEnvelope.push(obs),
    })
    expect(errorEvents).toStrictEqual([
      { type: "turn_started", turnId },
      { type: "error", turnId, error: { code: "quota_exhausted", message: "Usage limit reached.", retryable: false } },
    ])
    expect(fromErrorEnvelope).toHaveLength(1)
    expect(fromErrorEnvelope[0]).toMatchObject({
      provider: "cursor",
      source: "cursor_3p_limit",
      limited: true,
      pool: "third_party",
      model: "gpt-5.4",
    })

    // 3. Plain stderr diagnostic only (no JSON stdout) -> still extracts passive 3P observation cleanly.
    const fromStderr: QuotaObservation[] = []
    const stderrEvents = await run("cursor", {
      envOverrides: {
        STDOUT: "",
        STDERR: String(fixtures.cursor[3]!.input),
        EXIT_CODE: "1",
      },
      onQuotaObservation: obs => fromStderr.push(obs),
    })
    expect(stderrEvents).toStrictEqual([
      { type: "turn_started", turnId },
      { type: "error", turnId, error: { code: "quota_exhausted", message: "Usage limit reached.", retryable: false } },
    ])
    expect(fromStderr).toHaveLength(1)
    expect(fromStderr[0]).toMatchObject({
      provider: "cursor",
      source: "cursor_3p_limit",
      limited: true,
      pool: "third_party",
      model: "claude-sonnet-4-6",
      resetsAt: "2027-01-03T06:30:00.000Z",
      note: "Third-party model quota limit reached for claude-sonnet-4-6.",
    })
    expect(JSON.stringify(fromStderr[0])).not.toContain("alice@example.invalid")
    expect(JSON.stringify(fromStderr[0])).not.toContain("sk-secret-token")
  })

  it("routes top-level rejected Claude rate_limit_event before terminal verification without failing successful turns (P1-2)", async () => {
    const rejectedFrame = JSON.parse(String(fixtures.claude[8]!.input))
    const STDOUT = lines(
      { type: "system", subtype: "init", session_id: "cc-main" },
      { ...rejectedFrame, session_id: "cc-wrong-should-not-mutate", usage: { input_tokens: 999 } },
      { type: "result", result: "Done" },
    )
    // Without callback: still succeeds with exit 0 and does not mutate session identity or usage.
    expect(await run("claude", { envOverrides: { STDOUT } })).toStrictEqual([
      { type: "turn_started", turnId },
      { type: "output_delta", turnId, delta: "Done" },
      { type: "turn_completed", turnId, output: "Done" },
    ])

    // With callback: emits observation AND completes cleanly.
    const observed: QuotaObservation[] = []
    expect(await run("claude", {
      envOverrides: { STDOUT },
      onQuotaObservation: obs => observed.push(obs),
    })).toStrictEqual([
      { type: "turn_started", turnId },
      { type: "output_delta", turnId, delta: "Done" },
      { type: "turn_completed", turnId, output: "Done" },
    ])
    expect(observed).toHaveLength(1)
    expect(observed[0]).toMatchObject({ provider: "claude", status: "limited", limited: true, pool: "overage" })
  })

  it("deduplicates Cursor 3P observations across error frame, result error frame, and stderr in one turn (P2-1)", async () => {
    const observed: QuotaObservation[] = []
    const events = await run("cursor", {
      envOverrides: {
        STDOUT: lines(
          { type: "error", error: { code: "quota_exhausted", message: "3P model limit reached for claude-opus-4-6. Resets at 2027-01-02T00:00:00Z." } },
          fixtures.cursor[0]!.input,
        ),
        STDERR: "Error: 3P model limit reached for claude-opus-4-6. Resets at 2027-01-02T00:00:00Z.",
        EXIT_CODE: "1",
      },
      onQuotaObservation: obs => observed.push(obs),
    })
    expect(events).toStrictEqual([
      { type: "turn_started", turnId },
      { type: "error", turnId, error: { code: "quota_exhausted", message: "Usage limit reached.", retryable: false } },
    ])
    expect(observed).toHaveLength(1)
    expect(observed[0]).toMatchObject({ model: "claude-opus-4-6", resetsAt: "2027-01-02T00:00:00.000Z" })
  })

  it("extracts Claude rate_limit_event frames in native claude-stream-json sessions without altering events", async () => {
    const observed: QuotaObservation[] = []
    const dir = mkdtempSync(join(tmpdir(), "exogent-passive-claude-"))
    const scriptPath = join(dir, "fake-claude-rate.mjs")
    const rejectedFrame = JSON.parse(String(fixtures.claude[8]!.input))
    writeFileSync(scriptPath, `
      import { createInterface } from "node:readline"
      const write = obj => process.stdout.write(JSON.stringify(obj) + "\\n")
      for await (const _line of createInterface({ input: process.stdin })) {
        write({ type: "system", subtype: "init", session_id: "cc-private-session" })
        write(${JSON.stringify(fixtures.claude[0]!.input)})
        write(${JSON.stringify({ ...rejectedFrame, session_id: "cc-different-id" })})
        write({ type: "stream_event", event: { type: "content_block_delta", delta: { type: "text_delta", text: "Done" } } })
        write({ type: "result", subtype: "success", terminal_reason: "completed", session_id: "cc-private-session", is_error: false, result: "Done" })
        write(${JSON.stringify(fixtures.claude[1]!.input)})
      }
    `)
    const session = createSession("claude", {
      cwd: process.cwd(),
      profile: { command: process.execPath, commandArgs: [scriptPath] },
      options: { executionMode: "session", trustProfile: "host-workspace" },
      onQuotaObservation: obs => observed.push(obs),
    })
    try {
      const iterator = session[Symbol.asyncIterator]()
      const readTurn = async () => {
        const list = []
        for (;;) {
          const next = await iterator.next()
          if (next.done) break
          list.push(next.value)
          if (next.value.type === "turn_completed" || next.value.type === "error") break
        }
        return list
      }
      await session.sendTurn({ turnId: "t-stream", prompt: "hi" })
      const events = await readTurn()
      await session.sendTurn({ turnId: "t-stream-2", prompt: "hi2" })
      const events2 = await readTurn()
      expect(events).toStrictEqual([
        { type: "turn_started", turnId: "t-stream" },
        { type: "output_delta", turnId: "t-stream", delta: "Done" },
        { type: "turn_completed", turnId: "t-stream", output: "Done" },
      ])
      expect(events2.at(-1)).toStrictEqual({ type: "turn_completed", turnId: "t-stream-2", output: "Done" })
      expect(observed.length).toBeGreaterThanOrEqual(5)
      expect(observed[0]).toMatchObject({
        provider: "claude",
        source: "claude_rate_limit_event",
        status: "ok",
        pool: "five_hour",
        resetsAt: "2027-01-01T07:00:00.000Z",
      })
      expect(observed[1]).toMatchObject({
        provider: "claude",
        source: "claude_rate_limit_event",
        status: "limited",
        limited: true,
        pool: "overage",
      })
      expect(observed[2]).toMatchObject({
        provider: "claude",
        source: "claude_rate_limit_event",
        status: "warning",
      })
    } finally {
      await session.close()
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
