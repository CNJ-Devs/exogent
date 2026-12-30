import { describe, expect, it, vi } from "vitest"
import { createSession } from "../../src/session/index.js"
import { collect } from "../adapters/helpers.js"
import { fixture, native, turn } from "./helpers.js"

describe("session lifecycle", () => {
  for (const kind of ["codex", "antigravity"]) {
    it("bounds cancellation when " + kind + " never sends a terminal event", async () => {
      const { session, next, iterator, pids } = fixture(kind, {
        envOverrides: { SCENARIO: "ignore-cancel" }, requestTimeoutMs: 500,
      })
      await session.sendTurn({ ...turn, prompt: "hold" })
      await next()
      expect(await next()).toMatchObject({ delta: "live" })
      await session.cancel()
      expect(await next()).toMatchObject({ type: "error", error: { code: "protocol_error" } })
      expect((await iterator.next()).done).toBe(true)
      expect(() => process.kill(pids[0]!, 0)).toThrow()
    })

    it("can cancel during " + kind + " initialization and submit a replacement turn", async () => {
      const { session, next, run, trace, pids } = fixture(kind)
      const first = session.sendTurn({ ...turn, prompt: "hold" })
      expect(await next()).toMatchObject({ type: "turn_started" })
      await session.cancel()
      expect(await next()).toMatchObject({ type: "error" })
      expect((await run({ turnId: "replacement", prompt: "again" })).at(-1)).toMatchObject({ output: "again!" })
      await first
      expect(pids).toHaveLength(1)
      expect(trace().filter(frame => frame.method === "session/prompt" || frame.method === "turn/start")).toHaveLength(1)
    })

    it.each([["crash", "process_failed"], ["invalid", "protocol_error"]])(
      kind + " reports a single normalized terminal error for %s and closes the iterator", async (prompt, code) => {
        const { run, iterator, pids } = fixture(kind)
        const events = await run({ ...turn, prompt })
        expect(events).toMatchObject([{ type: "turn_started" }, { type: "error", error: { code } }])
        expect(JSON.stringify(events)).not.toContain("private")
        expect((await iterator.next()).done).toBe(true)
        expect(() => process.kill(pids[0]!, 0)).toThrow()
      })

    it("normalizes " + kind + " wire errors independently from process failure", async () => {
      const { run } = fixture(kind)
      const events = await run({ ...turn, prompt: "failed" })
      expect(events.at(-1)).toMatchObject({
        type: "error", error: { code: kind === "codex" ? "quota_exhausted" : "needs_auth" },
      })
      expect(JSON.stringify(events)).not.toContain("private")
      expect((await run()).at(-1)).toMatchObject({ type: "turn_completed" })
    })

    it("aborts " + kind + " in flight and makes teardown idempotent", async () => {
      const controller = new AbortController()
      const { session, next, iterator, pids } = fixture(kind, { signal: controller.signal })
      await session.sendTurn({ ...turn, prompt: "hold" })
      await next()
      expect(await next()).toMatchObject({ delta: "live" })
      controller.abort()
      await Promise.all([session.close(), session.close()])
      expect(await next()).toMatchObject({ type: "error" })
      expect((await iterator.next()).done).toBe(true)
      expect(() => process.kill(pids[0]!, 0)).toThrow()
      await expect(session.sendTurn(turn)).rejects.toThrow("closed")
    })

    it("bounds the " + kind + " turn even after handshake and submission", async () => {
      const { run, iterator, pids } = fixture(kind, { timeoutMs: 500 })
      const events = await run({ ...turn, prompt: "hold" })
      expect(events).toMatchObject([{ type: "turn_started" }, { delta: "live" }, { type: "error" }])
      expect((await iterator.next()).done).toBe(true)
      expect(() => process.kill(pids[0]!, 0)).toThrow()
    })
  }

  it("rejects a pre-aborted signal before even attempting to launch", async () => {
    const spawnTransport = vi.fn()
    const session = createSession("codex", { cwd: ".", profile: {}, options: native, signal: AbortSignal.abort(), spawnTransport })
    await expect(session.sendTurn(turn)).rejects.toThrow("closed")
    expect(await collect(session)).toEqual([])
    expect(spawnTransport).not.toHaveBeenCalled()
  })

  it("reaps the process even when a spawn wrapper aborts before returning the child", async () => {
    const controller = new AbortController()
    let pid: number | undefined
    const { session } = fixture("codex", {
      signal: controller.signal,
      spawnTransport(spec, launch) {
        const child = launch(spec)
        pid = child.pid
        controller.abort()
        return child
      },
    })
    await session.sendTurn(turn)
    await session.close()
    expect(pid).toBeGreaterThan(1)
    expect(() => process.kill(pid!, 0)).toThrow()
  })

  it("keeps late interrupt errors scoped to the original turn", async () => {
    const { session, next, run } = fixture("codex", { envOverrides: { SCENARIO: "late-interrupt" } })
    await session.sendTurn({ ...turn, prompt: "hold" })
    await next()
    await next()
    const interrupted = session.cancel()
    expect(await next()).toMatchObject({ type: "error" })
    const events = await run({ turnId: "replacement", prompt: "delayed" })
    await interrupted
    expect(events).toMatchObject([
      { type: "turn_started" }, { type: "tool_event", phase: "failed" }, { type: "turn_completed" },
    ])
  })

  it.each([true, false])("cleans up unlaunchable transports (synchronous failure %s)", async synchronous => {
    const { run, iterator } = fixture("codex", {
      spawnTransport(spec, launch) {
        if (synchronous) throw new Error("private launch error")
        return launch({ ...spec, command: "missing-exogent-session-executable" })
      },
    })
    const events = await run()
    expect(events.at(-1)).toMatchObject({ type: "error", error: { code: "process_failed" } })
    expect(JSON.stringify(events)).not.toContain("private")
    expect((await iterator.next()).done).toBe(true)
  })

  it("times out a stalled handshake, rejecting pending RPCs and killing the process", async () => {
    const { run, pids, iterator } = fixture("codex", { requestTimeoutMs: 150, envOverrides: { SCENARIO: "stall" } })
    expect((await run()).at(-1)).toMatchObject({ type: "error", error: { code: "protocol_error" } })
    expect((await iterator.next()).done).toBe(true)
    expect(() => process.kill(pids[0]!, 0)).toThrow()
  })

  it("settles an outstanding steer request when the session closes", async () => {
    const { session, next, trace } = fixture("codex", { envOverrides: { SCENARIO: "stall-steer" } })
    await session.sendTurn({ ...turn, prompt: "hold" })
    await next()
    await next()
    const result = expect(session.steer!("unanswered")).rejects.toMatchObject({ code: "process_failed" })
    await vi.waitFor(() => expect(trace().at(-1)?.method).toBe("turn/steer"))
    await session.close()
    await result
    expect(await next()).toMatchObject({ type: "error" })
  })

  it("ends the stream on a Codex completion without a native turn identity", async () => {
    const { run, iterator } = fixture("codex")
    expect((await run({ ...turn, prompt: "malformed-terminal" })).at(-1))
      .toMatchObject({ type: "error", error: { code: "protocol_error" } })
    expect((await iterator.next()).done).toBe(true)
  })

  it.each([
    ["antigravity", "wrong-version", "protocol_error"], ["antigravity", "no-load", "unsupported_capability"],
    ["codex", "wrong-id", "protocol_error"],
    ["codex", "busy", "session_gone"], ["codex", "ongoing", "session_gone"],
  ])("never prompts %s after %s negotiation", async (kind, scenario, code) => {
    const { run, trace } = fixture(kind, { sessionId: "existing", envOverrides: { SCENARIO: scenario } })
    expect((await run()).at(-1)).toMatchObject({ type: "error", error: { code } })
    expect(trace().some(frame => frame.method === "session/prompt" || frame.method === "turn/start")).toBe(false)
    if (scenario === "no-load") expect(trace().map(frame => frame.method)).toEqual(["initialize"])
  })

  if (process.platform !== "win32") {
    it.each(["close", "break"])("kills an uncooperative descendant on %s", async action => {
      const { session, pids } = fixture("antigravity")
      await session.sendTurn({ ...turn, prompt: "tree" })
      let descendant = 0
      for await (const event of session) {
        if (event.type !== "output_delta") continue
        descendant = Number(event.delta)
        expect(descendant).toBeGreaterThan(1)
        expect(process.kill(descendant, 0)).toBe(true)
        if (action === "close") await session.close()
        break
      }
      expect(descendant).toBeGreaterThan(1)
      expect(() => process.kill(pids[0]!, 0)).toThrow()
      await vi.waitFor(() => expect(() => process.kill(descendant, 0)).toThrow())
    })
  }
})
