import { describe, expect, it, vi } from "vitest"
import { captureProcessStartTime } from "../../src/process/index.js"
import { collect, fake, lines, session, turn } from "./helpers.js"

vi.mock("../../src/process/index.js", { spy: true })

describe("oneshot identity", () => {
  it.each([
    ["claude", { type: "system", subtype: "init", session_id: "native" }],
    ["codex", { type: "thread.started", thread_id: "native" }],
  ] as const)("retains the %s session without an observable process fingerprint", async (agent, init) => {
    vi.mocked(captureProcessStartTime).mockReturnValueOnce(undefined)
    const stream = session(agent, { envOverrides: { SCENARIO: "identify", STDOUT: lines(init, { result: "done" }) } })
    expect(stream.identity).toBeUndefined()
    await stream.sendTurn(turn)
    expect((await collect(stream)).at(-1)).toMatchObject({ type: "turn_completed" })
    expect(stream.identity).toStrictEqual({ agent, transport: "oneshot", nativeSessionId: "native" })
    expect(stream.process).toBeUndefined()
    expect(stream.handle).toBeUndefined()
  })

  it("exposes the measured process before the CLI reports a session ID", async () => {
    vi.mocked(captureProcessStartTime).mockReturnValueOnce("fingerprint")
    const stream = session("claude", { envOverrides: { SCENARIO: "identify", STDOUT: lines({ result: "done" }) } })
    await stream.sendTurn(turn)
    expect(stream.process).toStrictEqual({ pid: stream.handle?.pid, startedAt: "fingerprint" })
    expect(stream.handle?.sessionId).toMatch(/^pending:/)
    await collect(stream)
    expect(stream.identity).toBeUndefined()
  })

  it("preserves the legacy handle without advertising an ephemeral session for resume", async () => {
    vi.mocked(captureProcessStartTime).mockReturnValueOnce("fingerprint")
    const stream = session("claude", { envOverrides: { SCENARIO: "identify", STDOUT: lines({ session_id: "temporary", result: "done" }) } })
    await stream.sendTurn({ ...turn, ephemeral: true })
    await collect(stream)
    expect(stream.handle?.sessionId).toBe("temporary")
    expect(stream.identity).toBeUndefined()
  })

  it.each([["claude", "--no-session-persistence"], ["codex", "--ephemeral"]])(
    "respects the effective %s persistence option after flag composition", async (agent, flag) => {
      for (const override of [{}, { ephemeral: false }]) {
        const stream = session(agent, {
          profile: { ...fake, extraArgs: [flag] },
          envOverrides: { SCENARIO: "identify", STDOUT: lines({ session_id: "native", result: "done" }) },
        })
        await stream.sendTurn({ ...turn, ...override })
        await collect(stream)
        expect(stream.identity?.nativeSessionId).toBe("ephemeral" in override ? "native" : undefined)
      }
    })

  it("keeps a confirmed resume ID when the CLI omits it from the result", async () => {
    vi.mocked(captureProcessStartTime).mockReturnValueOnce(undefined)
    const stream = session("claude", { sessionId: "saved", envOverrides: { SCENARIO: "identify", STDOUT: lines({ result: "done" }) } })
    expect(stream.identity).toBeUndefined()
    await stream.sendTurn(turn)
    await collect(stream)
    expect(stream.identity).toEqual({ agent: "claude", transport: "oneshot", nativeSessionId: "saved" })
  })
})
