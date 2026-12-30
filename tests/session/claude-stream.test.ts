import { readFileSync } from "node:fs"
import { fileURLToPath } from "node:url"
import { describe, expect, it, vi } from "vitest"
import gold from "../../fixtures/claude-stream.json" with { type: "json" }
import { UnsupportedCapabilityError } from "../../src/core/index.js"
import { captureProcessStartTime, type SpawnTransport } from "../../src/process/index.js"
import { createSession, type CreateSessionOptions, type PermissionRequestHandler } from "../../src/session/index.js"
import { fixture, native } from "./helpers.js"

vi.mock("../../src/process/index.js", { spy: true })

const script = fileURLToPath(new URL("./fake-claude.mjs", import.meta.url))
const acpBridge = { command: process.execPath, args: [fileURLToPath(new URL("./fake-server.mjs", import.meta.url)), "acp"] }

function replay(scenario: string, options: Partial<CreateSessionOptions> = {}) {
  let config!: CreateSessionOptions
  const data = fixture("claude", {
    profile: { command: process.execPath, commandArgs: [script] }, envOverrides: { SCENARIO: scenario }, ...options,
  }, input => {
    config = input
    return createSession("claude", input)
  })
  return { ...data, config }
}

const { turn, submit, stream, permission, steer, interrupt, identity } = gold
const stop = { ...interrupt.send, request_id: expect.stringMatching(/\S/) }

describe("Claude stream-json conformance", () => {
  it("streams partials, reconciles the snapshot, and keeps one process across turns", async () => {
    vi.mocked(captureProcessStartTime).mockReturnValueOnce("fingerprint")
    const { session, run, trace, pids } = replay("stream")
    expect(session.identity).toBeUndefined()
    expect(await run(turn)).toStrictEqual(stream.events)
    expect(session.identity).toEqual(identity)
    expect(session.process).toEqual({ pid: pids[0], startedAt: "fingerprint" })
    expect(session.handle).toMatchObject({ ...session.process, sessionId: identity.nativeSessionId })
    expect(await run({ ...turn, turnId: "next" })).toEqual(stream.events.map(event => ({ ...event, turnId: "next" })))
    expect(trace()).toEqual([submit, submit])
    expect(pids).toHaveLength(1)
  })

  it.each(["allow_once", "allow_session", "deny"] as const)("maps %s without widening or modifying the approved input", async decision => {
    const handler = vi.fn<PermissionRequestHandler>(request => {
      Object.assign(request.params.input as object, { file_path: "different" })
      return decision
    })
    const { run, trace } = replay("permission", { onPermissionRequest: handler })
    expect(await run(turn)).toEqual([stream.events[0], permission.event, ...stream.events.slice(1)])
    expect(handler).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      adapter: "claude", sessionId: identity.nativeSessionId, method: "can_use_tool", requestId: permission.receive.request_id,
      params: expect.objectContaining({ tool_use_id: permission.receive.request.tool_use_id }),
    }))
    expect(trace()).toEqual([submit, decision === "deny" ? permission.deny : permission.allow])
  })

  it.each([["missing", undefined], ["throws", () => { throw new Error("private") }]] as const)(
    "denies a request when the host handler is %s", async (_, handler) => {
      const { run, trace } = replay("permission", handler ? { onPermissionRequest: handler } : {})
      expect(await run(turn)).toEqual([stream.events[0], permission.event, ...stream.events.slice(1)])
      expect(trace()).toEqual([submit, permission.deny])
    })

  it.each(permission.invalid)("denies $name without asking the host", async ({ name }) => {
    const onPermissionRequest = vi.fn<PermissionRequestHandler>(() => "allow_once")
    const { run, trace } = replay(name, { onPermissionRequest })
    expect(await run(turn)).toEqual(stream.events)
    expect(onPermissionRequest).not.toHaveBeenCalled()
    expect(trace()).toEqual([submit, permission.deny])
  })

  it("discards the late approval of a withdrawn request", async () => {
    let grant!: () => void
    const { session, next, trace } = replay("withdraw", {
      onPermissionRequest: () => new Promise(resolve => { grant = () => resolve("allow_once") }),
    })
    await session.sendTurn(turn)
    expect(await next()).toEqual(steer.events[0])
    expect(await next()).toEqual(permission.event)
    expect(await next()).toEqual(steer.events[1])
    grant()
    await session.steer!(steer.input)
    for (const event of steer.events.slice(2)) expect(await next()).toEqual(event)
    expect(trace()).toEqual([submit, steer.send])
  })

  it("keeps a late grant from authorizing a reused request ID on the next turn", async () => {
    let grant!: () => void
    const onPermissionRequest = vi.fn<PermissionRequestHandler>(() => {
      grant()
      return "deny"
    }).mockImplementationOnce(() => new Promise(resolve => { grant = () => resolve("allow_once") }))
    const { run, trace } = replay("terminal-race", { onPermissionRequest })
    const expected = [stream.events[0]!, permission.event, ...stream.events.slice(1)]
    expect(await run(turn)).toEqual(expected)
    expect(await run({ ...turn, turnId: "next" })).toEqual(expected.map(event => ({ ...event, turnId: "next" })))
    expect(onPermissionRequest).toHaveBeenCalledTimes(2)
    expect(trace()).toEqual([submit, permission.deny, submit, permission.deny])
  })

  it("revokes a pending grant on interrupt and accepts a fresh turn after aborted_tools", async () => {
    let grant!: () => void
    const { session, run, next, trace } = replay("pending", {
      onPermissionRequest: () => new Promise(resolve => { grant = () => resolve("allow_once") }),
    })
    await session.sendTurn(turn)
    expect(await next()).toEqual(stream.events[0])
    expect(await next()).toEqual(permission.event)
    await expect(session.steer!("outside a tool boundary")).rejects.toMatchObject({ code: "unsupported_capability" })
    await Promise.all([session.cancel(), session.cancel()])
    expect(await next()).toEqual(interrupt.event)
    grant()
    expect(await run(turn)).toEqual(stream.events)
    const frames = trace()
    expect(frames).toHaveLength(4)
    expect(frames.slice(1, 3)).toEqual(expect.arrayContaining([permission.deny, stop]))
    expect(frames[3]).toEqual(submit)
  })

  it("ignores exit 1 on stdin EOF following an aborted_tools result", async () => {
    let code: number | null | undefined
    const { session, next, iterator, trace } = replay("interrupt-eof", {
      spawnTransport(spec, start) {
        const child = start(spec)
        child.once("exit", value => { code = value })
        return child
      },
    })
    await session.sendTurn(turn)
    expect(await next()).toEqual(steer.events[0])
    expect(await next()).toEqual(steer.events[1])
    await session.cancel()
    expect(await next()).toEqual(interrupt.event)
    await session.close()
    expect((await iterator.next()).done).toBe(true)
    expect(trace()).toEqual([submit, stop])
    expect(code).toBe(interrupt.exitCode)
  })

  it("steers at a tool boundary with one user frame and one terminal result", async () => {
    const { session, next, trace, iterator } = replay("steer")
    await session.sendTurn(turn)
    const events = [await next(), await next()]
    expect(events).toEqual(steer.events.slice(0, 2))
    await session.steer!(steer.input)
    for (const _ of steer.events.slice(2)) events.push(await next())
    expect(events).toEqual(steer.events)
    expect(trace()).toEqual([submit, steer.send])
    await expect(session.steer!("too late")).rejects.toThrow()
    await session.close()
    expect((await iterator.next()).done).toBe(true)
  })

  it("classifies exit 1 after interrupt without a result and reaps the trailing tool", async () => {
    const { session, next, iterator, trace, config, pids } = replay("interrupt-exit")
    await session.sendTurn(turn)
    expect(await next()).toEqual(steer.events[0])
    expect(await next()).toEqual(steer.events[1])
    await session.cancel()
    expect(await next()).toEqual(interrupt.event)
    expect((await iterator.next()).done).toBe(true)
    expect(trace()).toEqual([submit, stop])
    expect(() => process.kill(pids[0]!, 0)).toThrow()
    if (process.platform !== "win32") {
      const pid = Number(readFileSync(config.envOverrides!.TRACE + ".pid", "utf8"))
      expect(pid).toBeGreaterThan(1)
      await vi.waitFor(() => expect(() => process.kill(pid, 0)).toThrow())
    }
  })

  it("pins a fingerprint-free identity across a fresh auto route and verifies --resume", async () => {
    vi.mocked(captureProcessStartTime).mockReturnValueOnce(undefined)
    const { session, config, run } = replay("stream", { acpBridge })
    expect(await run(turn)).toEqual(stream.events)
    await session.close()
    expect(session.handle).toBeUndefined()
    expect(session.process).toBeUndefined()
    expect(session.identity).toEqual(identity)
    expect(session.binding).toMatchObject({ agentId: identity.agent, transport: identity.transport, sessionId: identity.nativeSessionId })
    const resume = JSON.parse(JSON.stringify(session.binding))
    const spawnTransport = vi.fn<SpawnTransport>((spec, start) => start(spec))
    const restored = { ...config, spawnTransport, resume, options: { ...native, executionMode: "auto" as const } }
    for (const change of [{ profileId: "changed" }, { isTransportAvailable: () => false }, { sessionId: "different" }]) {
      expect(() => createSession("claude", { ...restored, ...change })).toThrow(UnsupportedCapabilityError)
    }
    expect(spawnTransport).not.toHaveBeenCalled()
    const next = createSession("claude", restored)
    try {
      await next.sendTurn(turn)
      const events = []
      for await (const event of next) {
        events.push(event)
        if (event.type === "error" || event.type === "turn_completed") break
      }
      expect(events).toEqual(stream.events)
      expect(next.binding).toEqual(resume)
      expect(spawnTransport).toHaveBeenCalledTimes(1)
      const args = spawnTransport.mock.calls[0]![0].args!
      const index = args.indexOf("--resume")
      expect(args.slice(index, index + 2)).toEqual(gold.resume.args)
    } finally {
      await next.close()
    }
  })

  it("rejects a different native ID on resume", async () => {
    const { run, session, pids } = replay("mismatch", { sessionId: identity.nativeSessionId, acpBridge })
    expect((await run(turn)).at(-1)).toEqual({ type: "error", turnId: turn.turnId, error: gold.resume.error })
    expect(session.identity?.nativeSessionId).not.toBe(gold.resume.wrongInit.session_id)
    expect(pids).toHaveLength(1)
  })

  it.each(gold.postSubmissionFailures)("never replays the submitted prompt after $name", async ({ name, error }) => {
    const { run, pids, trace } = replay(name, { acpBridge })
    expect(await run(turn)).toEqual([stream.events[0], { type: "error", turnId: turn.turnId, error }])
    expect(pids).toHaveLength(1)
    expect(trace()).toEqual([submit])
  })
})
