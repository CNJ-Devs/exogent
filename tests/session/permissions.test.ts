import { describe, expect, it, vi } from "vitest"
import type { PermissionRequestHandler } from "../../src/session/index.js"
import { fixture, turn } from "./helpers.js"

const permissionTurn = { ...turn, prompt: "permissions" }
const cancelled = { outcome: { outcome: "cancelled" } }
const declined = [{ decision: "decline" }, { decision: "decline" }, { permissions: {}, scope: "turn" }]

describe("bidirectional permission requests", () => {
  it.each([["allow_once", "single"], ["allow_session", "local"], ["deny", undefined]] as const)(
    "selects only the ACP option matching %s and echoes the exact server request ID", async (decision, optionId) => {
      const handler = vi.fn<PermissionRequestHandler>(async () => decision)
      const { run, trace } = fixture("antigravity", { onPermissionRequest: handler })
      const events = await run(permissionTurn)
      expect(events).toMatchObject([
        { type: "turn_started" },
        { type: "permission_request", requestId: "3", toolName: "Read files", description: "Read files" },
        { type: "turn_completed" },
      ])
      expect(handler).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
        adapter: "antigravity", sessionId: "acp-session", requestId: "3", turnId: turn.turnId,
        method: "session/request_permission", params: expect.objectContaining({
          toolCall: expect.objectContaining({ rawInput: { path: "./input" } }),
        }),
      }))
      expect(trace()[3]).toEqual({
        jsonrpc: "2.0", id: 3, result: optionId ? { outcome: { outcome: "selected", optionId } } : cancelled,
      })
    })

  it.each([["allow_once", "accept", "turn"], ["allow_session", "acceptForSession", "session"],
    ["deny", "decline", "turn"]] as const)(
    "maps %s separately for Codex commands, files and permission profiles", async (decision, native, scope) => {
      const handler = vi.fn<PermissionRequestHandler>(() => decision)
      const { run, trace } = fixture("codex", { onPermissionRequest: handler })
      const events = await run(permissionTurn)
      expect(events).toMatchObject([
        { type: "turn_started" },
        { type: "permission_request", requestId: "0", toolName: "commandExecution", description: "ls -l" },
        { type: "permission_request", requestId: "file", toolName: "fileChange", description: "Edit file" },
        { type: "permission_request", requestId: "permissions", toolName: "permissions" },
        { type: "turn_completed" },
      ])
      expect(handler.mock.calls.map(([request]) => request.method)).toEqual([
        "item/commandExecution/requestApproval", "item/fileChange/requestApproval", "item/permissions/requestApproval",
      ])
      expect(handler.mock.calls[0]?.[0]).toMatchObject({
        adapter: "codex", turnId: turn.turnId, sessionId: "codex-thread", params: { command: "ls -l" },
      })
      expect(trace().slice(4)).toEqual([
        { id: 0, result: { decision: native } },
        { id: "file", result: { decision: native } },
        { id: "permissions", result: { permissions: decision === "deny" ? {} : { network: { enabled: true } }, scope } },
      ])
    })

  for (const kind of ["antigravity", "codex"]) {
    const acp = kind === "antigravity"
    it.each([
      ["missing", undefined], ["throws", () => { throw new Error("private detail") }],
      ["rejects", async () => { throw new Error("private detail") }],
      ["invalid", () => "yes" as never],
    ] as const)("emits %s handler requests and fails closed on " + kind, async (_, handler) => {
      const { run, trace } = fixture(kind, handler ? { onPermissionRequest: handler } : {})
      const events = await run(permissionTurn)
      expect(events.filter(e => e.type === "permission_request")).toHaveLength(acp ? 1 : 3)
      expect(events.at(-1)).toMatchObject({ type: "turn_completed" })
      expect(trace().filter(f => f.result).map(f => f.result)).toEqual(acp ? [cancelled] : declined)
      expect(JSON.stringify(events)).not.toContain("private detail")
    })

    it("denies unrelated " + kind + " approvals without asking the caller", async () => {
      const handler = vi.fn<PermissionRequestHandler>(() => "allow_session")
      const { run, trace } = fixture(kind, { onPermissionRequest: handler })
      expect(await run({ ...turn, prompt: "stale" })).toMatchObject([{ type: "turn_started" }, { type: "turn_completed" }])
      expect(handler).not.toHaveBeenCalled()
      expect(trace().filter(f => f.result).map(f => f.result)).toEqual(acp ? [cancelled] : declined)
    })

    it("interrupts " + kind + " while a callback is outstanding and discards a late grant", async () => {
      let answer!: (decision: "allow_once") => void
      const { session, next, trace, run } = fixture(kind, {
        onPermissionRequest: () => new Promise(resolve => { answer = resolve }),
      })
      await session.sendTurn({ ...turn, prompt: "pending" })
      await next()
      expect(await next()).toMatchObject({ type: "permission_request" })
      if (session.steer) {
        await session.steer("stop here")
        expect(await next()).toMatchObject({ delta: "stop here" })
      }
      await session.cancel()
      expect(await next()).toMatchObject({ type: "error" })
      answer("allow_once")
      expect((await run({ ...turn, prompt: "empty" })).at(-1)).toMatchObject({ type: "turn_completed" })
      expect(trace().filter(f => f.result).map(f => f.result)).toEqual(acp ? [cancelled] : [{ decision: "decline" }])
    })

    it("replies method-not-found to unknown " + kind + " requests", async () => {
      const { run, trace } = fixture(kind)
      expect((await run({ ...turn, prompt: "unknown" })).at(-1)).toMatchObject({ type: "turn_completed" })
      expect(trace().at(-1)).toMatchObject({ id: "unsupported", error: { code: -32601 } })
    })
  }

  it("never upgrades a session decision to a persistent ACP grant or selects an ambiguous option ID", async () => {
    const { run, trace } = fixture("antigravity", { onPermissionRequest: () => "allow_session" })
    await run({ ...turn, prompt: "once-only" })
    await run({ ...turn, prompt: "ambiguous" })
    expect(trace().filter(f => f.result).map(f => f.result)).toEqual([
      { outcome: { outcome: "selected", optionId: "single" } }, cancelled,
    ])
  })

  it("respects a Codex request's narrower set of available decisions", async () => {
    const { run, trace } = fixture("codex", { onPermissionRequest: () => "allow_once" })
    await run({ ...turn, prompt: "limited" })
    expect(trace()[4]?.result).toEqual({ decision: "decline" })
  })

  it("limits human-only command approvals to one decision", async () => {
    const { run, trace } = fixture("codex", {
      clientCapabilities: { experimentalApi: true, requiredHumanApproval: true }, onPermissionRequest: () => "allow_session",
    })
    await run({ ...turn, prompt: "human" })
    expect(trace()[4]?.result).toEqual({ decision: "accept" })
  })

  it.each([true, false])("only forwards approval-only Codex elicitations (handler present %s)", async present => {
    const handler = vi.fn<PermissionRequestHandler>(() => "allow_once")
    const { run, trace } = fixture("codex", present ? { onPermissionRequest: handler } : {})
    const events = await run({ ...turn, prompt: "elicitation" })
    expect(events).toMatchObject([
      { type: "turn_started" }, { type: "permission_request", toolName: "read" }, { type: "turn_completed" },
    ])
    expect(handler).toHaveBeenCalledTimes(present ? 1 : 0)
    expect(trace().slice(4)).toEqual([
      { id: "approval", result: present ? { action: "accept", content: {} } : { action: "decline" } },
      { id: "form", result: { action: "decline" } },
    ])
  })

  it.each([true, false])("answers legacy Codex command and patch approvals (handler present %s)", async present => {
    const { run, trace } = fixture("codex", present ? { onPermissionRequest: () => "allow_session" } : {})
    const events = await run({ ...turn, prompt: "legacy" })
    expect(events.filter(event => event.type === "permission_request")).toHaveLength(2)
    const decision = present ? "approved_for_session" : "abort"
    expect(trace().slice(4)).toEqual([
      { id: "execute", result: { decision } }, { id: "edit", result: { decision } },
    ])
  })
})
