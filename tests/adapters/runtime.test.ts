import { existsSync, readFileSync } from "node:fs"
import { dirname } from "node:path"
import { afterEach, describe, expect, it, vi } from "vitest"
import { createOneshotSession, getBuiltinAdapter, type CreateSessionInput } from "../../src/adapters/index.js"
import { UnsupportedCapabilityError } from "../../src/core/index.js"
import { captureProcessStartTime, type SpawnSpec, type SpawnTransport } from "../../src/process/index.js"
import { collect, fake, lines, options, run, session, turn } from "./helpers.js"

vi.mock("../../src/process/index.js", { spy: true })

const request = { ...turn, outputSchema: { type: "object" } }
const mcp = { ...options, attachMcpServers: [{ name: "example", type: "stdio", command: "example" }] } as const
const failed = { type: "error", error: { code: "process_failed", retryable: false } }

afterEach(() => { vi.resetAllMocks() })

function artifact(input: SpawnSpec): string {
  const path = input.args?.find(arg => /[/\\](schema|mcp)\.json$/.test(arg))
  if (!path || !JSON.parse(readFileSync(path, "utf8"))) throw new Error("Expected a readable private config")
  return path
}

describe("session lifecycle", () => {
  it("refuses unsupported modes, isolation, and attachments before reaching a transport", async () => {
    const transport = vi.fn<SpawnTransport>()
    for (const invalid of [
      { ...options, executionMode: "session" },
      { ...options, trustProfile: "isolated-app" },
    ] as const) {
      expect(() => session("codex", { options: invalid, spawnTransport: transport })).toThrow(UnsupportedCapabilityError)
    }
    expect(() => session("claude", { options: { ...options, trustProfile: "external-sandbox" } }))
      .toThrow(UnsupportedCapabilityError)
    const adapter = getBuiltinAdapter("codex")
    expect(() => createOneshotSession({
      ...adapter, capabilities: { ...adapter.capabilities, oneshot: false, session: true },
    }, { profile: fake, cwd: process.cwd(), options })).toThrow(UnsupportedCapabilityError)
    expect(() => session("cursor", { options: mcp, spawnTransport: transport })).toThrow(UnsupportedCapabilityError)
    for (const timeoutMs of [-1, 1.5, Infinity, 2 ** 31]) {
      expect(() => session("custom", { timeoutMs })).toThrow(RangeError)
    }
    expect(() => session("codex", { sessionId: "" })).toThrow("Missing session ID")
    const stream = session("cursor", { spawnTransport: transport })
    await expect(stream.sendTurn({ ...turn, turnId: "" })).rejects.toThrow("Missing turn ID")
    for (const invalid of [request, { ...turn, ephemeral: true }, { ...turn, effort: "high" }]) {
      await expect(stream.sendTurn(invalid)).rejects.toThrow(UnsupportedCapabilityError)
    }
    await expect(session("codex", { profile: { ...fake, effort: "max" }, spawnTransport: transport }).sendTurn(turn))
      .rejects.toThrow(UnsupportedCapabilityError)
    expect(transport).not.toHaveBeenCalled()
  })

  it("normalizes a synchronous transport diagnostic without including the raw message", async () => {
    const events = await run("codex", {
      spawnTransport() { throw new Error("ECONNRESET with private diagnostic") },
    })
    expect(events.at(-1)).toMatchObject({ type: "error", error: { code: "transient_network", retryable: true } })
    expect(JSON.stringify(events)).not.toContain("private diagnostic")
  })

  it("captures the wrapper identity at submission and replaces only the provisional ID from the live stream", async () => {
    vi.mocked(captureProcessStartTime).mockReturnValueOnce("os-fingerprint")
    let pid: number | undefined
    let wrapped: SpawnSpec | undefined
    const stream = session("codex", {
      options: { executionMode: "auto", trustProfile: "external-sandbox" },
      profile: { command: "codex", env: { MARKER: "profile" } }, envOverrides: { MARKER: "override" },
      spawnTransport(input, launch) {
        wrapped = input
        const child = launch({ command: process.execPath, args: fake.commandArgs!, cwd: input.cwd, envOverrides: { SCENARIO: "hang" } })
        pid = child.pid
        return child
      },
    })
    try {
      const iterator = stream[Symbol.asyncIterator]()
      const first = iterator.next()
      await stream.sendTurn(turn)
      expect(wrapped).toMatchObject({ command: "codex", cwd: process.cwd(), envOverrides: { MARKER: "override" } })
      expect(wrapped?.args).toContain("--json")
      expect(captureProcessStartTime).toHaveBeenCalledWith(pid)
      expect(JSON.parse(JSON.stringify(stream.handle))).toStrictEqual({
        pid, startedAt: "os-fingerprint", sessionId: expect.stringMatching(/^pending:/),
        adapter: "codex", mode: "oneshot", cwd: process.cwd(),
      })
      expect((await first).value).toStrictEqual({ type: "turn_started", turnId: turn.turnId })
      expect((await iterator.next()).value).toStrictEqual({ type: "output_delta", turnId: turn.turnId, delta: "live" })
      expect(stream.handle?.sessionId).toBe("live-thread")
      expect(process.kill(pid!, 0)).toBe(true)
      await expect(stream.sendTurn(turn)).rejects.toThrow("single turn")
      await Promise.all([stream.cancel(), stream.cancel()])
      expect((await iterator.next()).value).toMatchObject(failed)
      expect((await iterator.next()).done).toBe(true)
      expect(() => process.kill(pid!, 0)).toThrow()
    } finally {
      await stream.cancel()
    }
  })

  it.each([
    ["claude", { session_id: "new" }], ["antigravity", { conversation_id: "new" }],
    ["opencode", { part: { sessionID: "new" } }], ["cursor", { chat_id: "new" }], ["custom", { thread: { id: "new" } }],
  ] as const)("updates %s identity from an envelope", async (kind, id) => {
    vi.mocked(captureProcessStartTime).mockReturnValueOnce("fingerprint")
    const stream = session(kind, {
      profile: { ...fake, resumeArgs: ["{{session_id}}"] }, sessionId: "previous",
      envOverrides: { STDOUT: lines({ ...id, result: "ok" }) },
    })
    await stream.sendTurn(turn)
    expect(stream.handle?.sessionId).toBe("previous")
    expect((await collect(stream)).at(-1)).toMatchObject({ type: "turn_completed" })
    expect(stream.handle?.sessionId).toBe("new")
  })

  it("omits an unverifiable identity, still streams and terminates after the one turn", async () => {
    vi.mocked(captureProcessStartTime).mockReturnValueOnce(undefined)
    const stream = session("codex", {
      options: { ...options, executionMode: "oneshot" }, envOverrides: { STDOUT: lines({ type: "turn.completed" }) },
    })
    await stream.sendTurn(turn)
    expect(await collect(stream)).toStrictEqual([
      { type: "turn_started", turnId: turn.turnId }, { type: "turn_completed", turnId: turn.turnId },
    ])
    expect(stream.handle).toBeUndefined()
    await expect(stream.sendTurn(turn)).rejects.toThrow("single turn")
  })

  it.each(["codex", "claude"])("removes private %s files after synchronous and asynchronous launch failure", async kind => {
    for (const throws of [false, true]) {
      let path = ""
      const events = await run(kind, {
        options: mcp,
        spawnTransport(input, launch) {
          path = artifact(input)
          if (throws) throw new Error("secret diagnostic")
          return launch({ ...input, command: "missing-exogent-cli-for-tests" })
        },
      }, request)
      expect(path).not.toBe("")
      expect(existsSync(dirname(path))).toBe(false)
      expect(events).toMatchObject([{ type: "turn_started" }, failed])
      expect(JSON.stringify(events)).not.toContain("secret")
    }
  })

  it.each(["codex", "claude"])("removes private %s files before cancellation resolves, without waiting for a reader", async kind => {
    let path = ""
    const stream = session(kind, {
      options: mcp, envOverrides: { SCENARIO: "hang" },
      spawnTransport(input, launch) {
        path = artifact(input)
        return launch(input)
      },
    })
    await stream.sendTurn(request)
    await stream.cancel()
    expect(path).not.toBe("")
    expect(existsSync(dirname(path))).toBe(false)
    expect((await collect(stream)).at(-1)).toMatchObject(failed)
  })

  it("cleans up after timeout and after the consumer leaves the event stream early", async () => {
    for (const timeout of [true, false]) {
      let path = ""
      let pid: number | undefined
      const input: Partial<CreateSessionInput> = {
        ...(timeout && { timeoutMs: 80 }), envOverrides: { SCENARIO: "hang" },
        spawnTransport(spec, launch) {
          path = artifact(spec)
          const child = launch(spec)
          pid = child.pid
          return child
        },
      }
      const stream = session("codex", input)
      await stream.sendTurn(request)
      if (timeout) {
        expect((await collect(stream)).at(-1)).toMatchObject(failed)
      } else {
        for await (const event of stream) {
          if (event.type === "output_delta") break
        }
      }
      expect(pid).toBeGreaterThan(1)
      expect(() => process.kill(pid!, 0)).toThrow()
      expect(existsSync(dirname(path))).toBe(false)
    }
  })

  if (process.platform !== "win32") {
    it("terminates the whole group even when a descendant ignores TERM and holds the pipe open", async () => {
      const stream = session("codex", { envOverrides: { SCENARIO: "tree" } })
      await stream.sendTurn(turn)
      try {
        const iterator = stream[Symbol.asyncIterator]()
        expect((await iterator.next()).value).toMatchObject({ type: "turn_started" })
        const event = (await iterator.next()).value
        expect(event.type).toBe("progress")
        const descendant = Number(event.message)
        expect(descendant).toBeGreaterThan(1)
        expect(process.kill(descendant, 0)).toBe(true)
        await stream.cancel()
        expect((await iterator.next()).value).toMatchObject(failed)
        expect((await iterator.next()).done).toBe(true)
        await vi.waitFor(() => expect(() => process.kill(descendant, 0)).toThrow())
      } finally {
        await stream.cancel()
      }
    })
  }
})
