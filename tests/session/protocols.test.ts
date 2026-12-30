import { afterEach, describe, expect, it, vi } from "vitest"
import { captureProcessStartTime } from "../../src/process/index.js"
import { createAcpSession, createCodexAppServerSession } from "../../src/session/index.js"
import { fixture, turn } from "./helpers.js"

vi.mock("../../src/process/index.js", { spy: true })
afterEach(() => { vi.resetAllMocks() })

describe("native stdio sessions", () => {
  it("initializes ACP v1 once, sends explicit capabilities and streams independent prompt turns", async () => {
    const clientCapabilities = { fs: { readTextFile: false }, terminal: false }
    const { run, trace, pids, session } = fixture("antigravity", { clientCapabilities }, createAcpSession)
    expect(session.capabilities).toMatchObject({
      oneshot: true, session: true, midTurnSteer: false, nativeCancel: true,
      interactivePermission: true, ephemeral: false, outputSchema: false,
    })
    expect(session.steer).toBeUndefined()
    expect(await run()).toEqual([
      { type: "turn_started", turnId: turn.turnId },
      { type: "output_delta", turnId: turn.turnId, delta: turn.prompt },
      { type: "progress", turnId: turn.turnId, message: "Reasoning" },
      { type: "tool_event", turnId: turn.turnId, toolCallId: "tool-1", toolName: "Read file", phase: "started" },
      { type: "tool_event", turnId: turn.turnId, toolCallId: "tool-1", toolName: "Read file", phase: "completed" },
      { type: "output_delta", turnId: turn.turnId, delta: "!" },
      { type: "turn_completed", turnId: turn.turnId, output: turn.prompt + "!" },
    ])
    expect((await run({ turnId: "second", prompt: "again" })).at(-1)).toEqual({
      type: "turn_completed", turnId: "second", output: "again!",
    })
    expect(pids).toHaveLength(1)
    expect(trace().map(frame => frame.method)).toEqual(["initialize", "session/new", "session/prompt", "session/prompt"])
    expect(trace()[0]?.params).toMatchObject({ protocolVersion: 1, clientCapabilities })
    expect(trace()[1]?.params).toEqual({ cwd: process.cwd(), mcpServers: [] })
    expect(trace()[2]?.params).toEqual({ sessionId: "acp-session", prompt: [{ type: "text", text: turn.prompt }] })
  })

  it("loads an ACP session without attributing replayed history to the next user turn", async () => {
    const { run, trace } = fixture("antigravity", { sessionId: "existing" })
    expect((await run()).at(-1)).toMatchObject({ output: turn.prompt + "!" })
    expect(trace()[0]?.params?.clientCapabilities).toEqual({})
    expect(trace()[1]).toMatchObject({ method: "session/load", params: { sessionId: "existing" } })
    expect(trace()[2]?.params?.sessionId).toBe("existing")
  })

  it("starts Codex directly, correlates item deltas, and preserves the latest raw per-turn usage snapshot", async () => {
    const clientCapabilities = { experimentalApi: true }
    const { session, run, trace, pids } = fixture("codex", { clientCapabilities, model: "test-model" },
      createCodexAppServerSession)
    expect(session.capabilities).toMatchObject({
      oneshot: true, session: true, midTurnSteer: true, nativeCancel: true, interactivePermission: true,
      ephemeral: true, outputSchema: true,
    })
    const outputSchema = { type: "object" }
    const events = await run({ ...turn, effort: "high", outputSchema, ephemeral: true })
    expect(events).toMatchObject([
      { type: "turn_started" }, { type: "progress", message: "Retrying" },
      { type: "tool_event", toolCallId: "cmd", toolName: "commandExecution", phase: "started" },
      { type: "tool_event", toolCallId: "cmd", toolName: "commandExecution", phase: "failed" },
      { type: "output_delta", delta: turn.prompt }, { type: "output_delta", delta: "!" },
      { type: "turn_completed", output: turn.prompt + "!", usage: {
        inputTokens: 43, outputTokens: 17, cachedInputTokens: 0, reasoningTokens: 8, durationMs: 15,
      } },
    ])
    expect(await run({ turnId: "two", prompt: "early" })).toEqual([
      { type: "turn_started", turnId: "two" },
      { type: "output_delta", turnId: "two", delta: "early" },
      { type: "turn_completed", turnId: "two", output: "early", usage: { durationMs: 15 } },
    ])
    await expect(session.sendTurn({ ...turn, ephemeral: false })).rejects.toMatchObject({ code: "unsupported_capability" })
    expect(pids).toHaveLength(1)
    expect(trace().map(frame => frame.method)).toEqual(["initialize", "initialized", "thread/start", "turn/start", "turn/start"])
    expect(trace()[0]?.params?.capabilities).toEqual(clientCapabilities)
    expect(trace()[2]?.params).toMatchObject({
      model: "test-model", ephemeral: true, cwd: process.cwd(), approvalPolicy: "on-request", approvalsReviewer: "user",
    })
    expect(trace()[3]?.params).toEqual({
      threadId: "codex-thread", input: [{ type: "text", text: turn.prompt }], effort: "high", outputSchema,
    })
  })

  it("resumes Codex once, steers and interrupts the native turn, then reuses the thread", async () => {
    const { session, run, next, trace } = fixture("codex", { sessionId: "existing" })
    await expect(session.steer!("too early")).rejects.toThrow()
    await session.sendTurn({ ...turn, prompt: "hold" })
    expect(await next()).toMatchObject({ type: "turn_started" })
    expect(await next()).toMatchObject({ type: "output_delta", delta: "live" })
    await expect(session.sendTurn(turn)).rejects.toThrow("active")
    await session.steer!("more")
    expect(await next()).toMatchObject({ type: "output_delta", delta: "more" })
    await Promise.all([session.cancel(), session.cancel()])
    expect(await next()).toMatchObject({ type: "error", turnId: turn.turnId })
    expect((await run({ turnId: "two", prompt: "again" })).at(-1)).toMatchObject({ output: "again!" })
    expect(trace()[0]?.params?.capabilities).toEqual({})
    expect(trace()[2]).toMatchObject({ method: "thread/resume", params: { threadId: "existing" } })
    expect(trace()[4]).toMatchObject({ method: "turn/steer", params: {
      threadId: "existing", expectedTurnId: "native-1", input: [{ type: "text", text: "more" }],
    } })
    expect(trace()[5]).toMatchObject({ method: "turn/interrupt", params: { threadId: "existing", turnId: "native-1" } })
    expect(trace()[6]?.method).toBe("turn/start")
  })

  it("recovers a Codex answer and usage carried only by the terminal notification", async () => {
    const { run } = fixture("codex")
    expect(await run({ ...turn, prompt: "terminal-only" })).toMatchObject([
      { type: "turn_started" }, { type: "output_delta", delta: "terminal result" },
      { type: "turn_completed", output: "terminal result", usage: { inputTokens: 31, cachedInputTokens: 0 } },
    ])
  })

  it("cancels ACP by notification without ending the persistent session", async () => {
    const { session, run, next, trace } = fixture("antigravity")
    await session.sendTurn({ ...turn, prompt: "hold" })
    await next()
    expect(await next()).toMatchObject({ delta: "live" })
    await session.cancel()
    expect(await next()).toMatchObject({ type: "error" })
    expect(trace()[3]).toEqual({ jsonrpc: "2.0", method: "session/cancel", params: { sessionId: "acp-session" } })
    expect((await run()).at(-1)).toMatchObject({ type: "turn_completed" })
  })

  it.each([["codex", "codex-thread"], ["antigravity", "acp-session"]])(
    "identifies the %s group leader with an OS fingerprint and the negotiated native ID", async (kind, sessionId) => {
      vi.mocked(captureProcessStartTime).mockReturnValueOnce("os-start")
      const { session, run, pids } = fixture(kind)
      await run()
      expect(captureProcessStartTime).toHaveBeenCalledWith(pids[0])
      expect(JSON.parse(JSON.stringify(session.handle))).toEqual({
        pid: pids[0], startedAt: "os-start", adapter: kind, mode: "session", sessionId, cwd: process.cwd(),
      })
    })

  it("omits identity when the process fingerprint is unavailable", async () => {
    vi.mocked(captureProcessStartTime).mockReturnValueOnce(undefined)
    const { session, run } = fixture("codex")
    expect((await run()).at(-1)).toMatchObject({ type: "turn_completed" })
    expect(session.handle).toBeUndefined()
  })
})
