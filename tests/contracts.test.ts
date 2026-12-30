import { readFileSync } from "node:fs"
import { Ajv2020 } from "ajv/dist/2020.js"
import { describe, expect, expectTypeOf, it } from "vitest"
import {
  executionModes, exogentErrorCodes, schemaUrls, trustProfiles,
  type AgentEvent, type ExogentSession, type ProcessIdentity, type SessionIdentity, type TurnInput, type UsageMetrics,
} from "../src/contracts/index.js"
import { loadGoldenFixtures } from "../src/testing/index.js"
import { classifyCliError, UnsupportedCapabilityError } from "../src/core/index.js"

function compile(url: URL) {
  return new Ajv2020({ strict: true }).compile(JSON.parse(readFileSync(url, "utf8")))
}

const session = compile(schemaUrls.session)
const options = compile(schemaUrls.sessionOptions)
const turn = compile(schemaUrls.turn)
const event = compile(schemaUrls.agentEvent)
const samples = loadGoldenFixtures()

describe("cross-language fixtures", () => {
  it("uses a stream with explicit submission, cancellation and optional steering", () => {
    expectTypeOf<ExogentSession>().toExtend<AsyncIterable<AgentEvent>>()
    expectTypeOf<ExogentSession["sendTurn"]>().toEqualTypeOf<(turn: TurnInput) => Promise<void>>()
    expectTypeOf<ExogentSession["cancel"]>().toEqualTypeOf<() => Promise<void>>()
    expectTypeOf<ExogentSession["steer"]>().toEqualTypeOf<((input: string) => Promise<void>) | undefined>()
  })

  it("allows capabilities before launch, and a pure JSON handle after launch", () => {
    expect(session({ capabilities: samples.session.capabilities })).toBe(true)
    expect(session(JSON.parse(JSON.stringify(samples.session)))).toBe(true)
    expect(session({ capabilities: { ...samples.session.capabilities, nativeCancel: null } })).toBe(false)
    expect(session({ capabilities: { ...samples.session.capabilities, supportedEfforts: ["x", "x"] } })).toBe(false)
    for (const key of Object.keys(samples.session.capabilities)) {
      expect(session({ capabilities: { ...samples.session.capabilities, [key]: undefined } })).toBe(false)
    }
  })

  it("serializes a resumable identity and a process fingerprint independently of the legacy handle", () => {
    const { capabilities } = samples.session
    const identity: SessionIdentity = { agent: "claude", transport: "claude-stream-json", nativeSessionId: "native" }
    const process: ProcessIdentity = { pid: 4242, startedAt: "opaque" }
    expectTypeOf<ExogentSession["identity"]>().toEqualTypeOf<SessionIdentity | undefined>()
    expectTypeOf<ExogentSession["process"]>().toEqualTypeOf<ProcessIdentity | undefined>()
    for (const fields of [{ identity }, { process }, { identity, process }]) {
      expect(session({ capabilities, ...fields })).toBe(true)
    }
    for (const change of [{ agent: "" }, { transport: undefined }, { transport: " " }, { nativeSessionId: null },
      { nativeSessionId: " " }, { pid: 4242 }, { startedAt: "opaque" }]) {
      expect(session({ capabilities, identity: { ...identity, ...change } })).toBe(false)
    }
    for (const change of [{ pid: 1 }, { pid: 2 ** 31 }, { pid: 2.5 }, { startedAt: "" }, { nativeSessionId: "id" }]) {
      expect(session({ capabilities, process: { ...process, ...change } })).toBe(false)
    }
  })

  it("represents an interrupted turn as a non-retryable cancellation", () => {
    const error = classifyCliError({ code: "cancelled" })
    expect(error).toMatchObject({ code: "cancelled", retryable: false })
    expect(event({ type: "error", turnId: "t", error })).toBe(true)
  })

  it("rejects unsafe PIDs, unresolved modes, missing identities and persistence fields", () => {
    for (const change of [{ pid: 1 }, { pid: -1 }, { pid: 2.5 }, { pid: 2 ** 32 }, { startedAt: "" },
      { cwd: undefined }, { mode: "auto" }, { history: [] }, { sessionId: null }, { adapter: "" }]) {
      expect(session({ ...samples.session, handle: { ...samples.session.handle, ...change } })).toBe(false)
    }
  })

  it("keeps trust independent of execution mode and validates both MCP transports", () => {
    for (const executionMode of executionModes) for (const trustProfile of trustProfiles) {
      expect(options({ ...samples.sessionOptions, executionMode, trustProfile })).toBe(true)
    }
    for (const server of [
      { name: "a", type: "stdio", command: "tool", url: "https://example.invalid" },
      { name: "a", type: "stdio", command: "tool", env: { ONE: 1 } },
      { name: "a", type: "http", url: "file:///test" },
      { name: "a", type: "http", url: "http://:123/path" },
      { name: "a", type: "http", url: "https://example.invalid", command: "invalid" },
      { name: "a", type: "unknown" },
    ]) expect(options({ ...samples.sessionOptions, attachMcpServers: [server] })).toBe(false)
    expect(options({ ...samples.sessionOptions, trustProfile: "unrestricted" })).toBe(false)
    expect(options({ ...samples.sessionOptions, executionMode: "unknown" })).toBe(false)
  })

  it("serializes a capability exception as the declared error payload", () => {
    const error = new UnsupportedCapabilityError("nativeCancel")
    const item: AgentEvent = { type: "error", turnId: "t", error }
    expect(error).toBeInstanceOf(Error)
    expect(error.name).toBe("UnsupportedCapabilityError")
    expect(error.capability).toBe("nativeCancel")
    expect(event(item)).toBe(true)
    expect(event(JSON.parse(JSON.stringify(item)))).toBe(true)
  })

  it("checks turn shape and every stream variant including all normalized codes", () => {
    expect(turn(samples.turn)).toBe(true)
    expect(turn({ ...samples.turn, outputSchema: [] })).toBe(false)
    expect(turn({ prompt: "missing id" })).toBe(false)
    for (const item of samples.events) expect(event(item)).toBe(true)
    for (const code of exogentErrorCodes) {
      expect(event({ type: "error", turnId: "t", error: { code, message: "detail", retryable: false } })).toBe(true)
    }
    for (const invalid of [
      { type: "error", error: { code: "needs_auth", message: "detail" } },
      { type: "error", error: { code: "mystery", message: "detail", retryable: true } },
      { type: "turn_started", delta: "wrong variant" },
      { type: "permission_request", toolName: "list" },
      { type: "output_delta" }, { type: "unknown" },
    ]) expect(event({ turnId: "t", ...invalid })).toBe(false)
  })

  it("preserves missing measurements independently from reported zeroes", () => {
    const completed = samples.events.find(e => e.type === "turn_completed")
    expect(completed?.usage?.cachedInputTokens).toBe(0)
    expect(completed?.usage?.ttftMs).toBe(0)
    expect(completed?.usage).not.toHaveProperty("reasoningTokens")
    const zeroes: Required<UsageMetrics> = {
      inputTokens: 0, cachedInputTokens: 0, outputTokens: 0, reasoningTokens: 0, durationMs: 0, ttftMs: 0,
    }
    expect(event({ ...completed, usage: zeroes })).toBe(true)
    for (const usage of [{ inputTokens: -1 }, { reasoningTokens: 0.5 }, { outputTokens: null }, { cost: 1 }]) {
      expect(event({ ...completed, usage })).toBe(false)
    }
  })

  it("gives each caller independent golden data", () => {
    const copy = loadGoldenFixtures()
    copy.events.length = 0
    expect(loadGoldenFixtures().events).toEqual(samples.events)
    expect(samples.events.length).toBeGreaterThan(0)
  })
})
