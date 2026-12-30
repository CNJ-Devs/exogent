import { describe, expect, it, vi } from "vitest"
import { getBuiltinAdapter } from "../../src/adapters/index.js"
import { UnsupportedCapabilityError } from "../../src/core/index.js"
import type { SpawnTransport } from "../../src/process/index.js"
import { createSession, type CreateSessionOptions } from "../../src/session/index.js"
import { collect, fake, lines } from "../adapters/helpers.js"
import { fixture, native, turn } from "./helpers.js"

const auto = { ...native, executionMode: "auto" } as const
const input = { cwd: process.cwd(), profile: fake, options: auto }
const oneshot = { ...native, executionMode: "oneshot" } as const

describe("capability-aware routing", () => {
  it.each(["close", "abort", "pre-abort"])("ends a waiting oneshot iterator on %s before submission", async action => {
    const controller = new AbortController()
    if (action === "pre-abort") controller.abort()
    const session = createSession("codex", { ...input, signal: controller.signal })
    const waiting = session[Symbol.asyncIterator]().next()
    if (action === "close") await session.close()
    else controller.abort()
    expect((await waiting).done).toBe(true)
    await expect(session.sendTurn(turn)).rejects.toThrow("closed")
  })

  it("cannot obtain native approval or control hooks from claimed oneshot capabilities", () => {
    const custom = getBuiltinAdapter("custom")
    const adapter = {
      ...custom,
      capabilitiesFor: () => ({ ...custom.capabilities, interactivePermission: true, midTurnSteer: true, nativeCancel: true }),
    }
    for (const options of [oneshot, auto]) {
      for (const requiredCapabilities of [{ interactivePermission: true }, { midTurnSteer: true }, { nativeCancel: true }]) {
        expect(() => createSession(adapter, { ...input, options, requiredCapabilities })).toThrow(UnsupportedCapabilityError)
      }
      expect(() => createSession(adapter, { ...input, options, onPermissionRequest: () => "deny" }))
        .toThrow(UnsupportedCapabilityError)
    }
  })

  it.each(["claude", "opencode", "cursor", "custom"])("rejects native requests on %s before launch", kind => {
    const spawnTransport = vi.fn<SpawnTransport>()
    for (const settings of [
      { options: native }, { requiredCapabilities: { midTurnSteer: true } },
      { requiredCapabilities: { nativeCancel: true } }, { requiredCapabilities: { interactivePermission: true } },
      { onPermissionRequest: () => "deny" as const },
    ]) {
      expect(() => createSession(kind, { ...input, ...settings, spawnTransport })).toThrow(UnsupportedCapabilityError)
    }
    expect(spawnTransport).not.toHaveBeenCalled()
  })

  it.each([
    ["codex", { midTurnSteer: true, outputSchema: true, ephemeral: true }],
    ["codex", { interactivePermission: true }],
    ["antigravity", { interactivePermission: true }],
    ["antigravity", { nativeCancel: true }],
  ] as const)("uses native %s for %j", async (kind, requiredCapabilities) => {
    const { session, run, trace } = fixture(kind, { options: auto, requiredCapabilities },
      config => createSession(getBuiltinAdapter(kind), config))
    expect(session.capabilities.session).toBe(true)
    expect((await run()).at(-1)).toMatchObject({ type: "turn_completed" })
    expect(trace()[0]?.method).toBe("initialize")
  })

  it("treats the presence of a handler as a mandatory interactive permission requirement", async () => {
    const onPermissionRequest = vi.fn(() => "deny" as const)
    const { session, run } = fixture("codex", {
      options: auto, requiredCapabilities: { interactivePermission: false }, onPermissionRequest,
    })
    expect(session.capabilities.session).toBe(true)
    await run({ ...turn, prompt: "permissions" })
    expect(onPermissionRequest).toHaveBeenCalledTimes(3)
    expect(() => createSession("codex", { ...input, options: oneshot, onPermissionRequest }))
      .toThrow(UnsupportedCapabilityError)
  })

  it.each([["codex", auto], ["antigravity", auto], ["claude", oneshot]] as const)(
    "keeps %s on a capable oneshot path in %j", async (kind, options) => {
      const session = createSession(kind, {
        ...input, options, requiredCapabilities: { outputSchema: true, midTurnSteer: false },
        envOverrides: { STDOUT: lines({ result: "one" }) },
      })
      expect(session.capabilities.session).toBe(false)
      await session.sendTurn({ ...turn, outputSchema: { type: "object" } })
      expect((await collect(session)).at(-1)).toMatchObject({ type: "turn_completed", output: "one" })
      await session.close()
    })

  it("uses the effective custom template capabilities, including resume templates", async () => {
    const settings = { ...input, requiredCapabilities: { outputSchema: true } }
    expect(() => createSession("custom", settings)).toThrow(UnsupportedCapabilityError)
    const profile = { ...fake, runArgs: ["{{schema_file}}"], resumeArgs: ["{{session_id}}"] }
    const session = createSession("custom", { ...settings, profile })
    expect(session.capabilities.outputSchema).toBe(true)
    await session.close()
    expect(() => createSession("custom", { ...settings, profile, sessionId: "resume" }))
      .toThrow(UnsupportedCapabilityError)
  })

  it("never combines incompatible requirements across modes or drops unsupported turn fields", async () => {
    const spawnTransport = vi.fn<SpawnTransport>()
    for (const requiredCapabilities of [{ midTurnSteer: true }, { ephemeral: true },
      { interactivePermission: true, outputSchema: true }]) {
      expect(() => createSession("antigravity", { ...input, spawnTransport, requiredCapabilities }))
        .toThrow(UnsupportedCapabilityError)
    }
    expect(() => createSession("codex", { ...input, spawnTransport, sessionId: "saved",
      requiredCapabilities: { ephemeral: true, nativeCancel: true } })).toThrow(UnsupportedCapabilityError)
    const session = createSession("antigravity", { ...input, spawnTransport, options: native })
    for (const unsupported of [{ ephemeral: true }, { effort: "high" }, { outputSchema: {} }]) {
      await expect(session.sendTurn({ ...turn, ...unsupported })).rejects.toThrow(UnsupportedCapabilityError)
    }
    await session.close()
    expect(spawnTransport).not.toHaveBeenCalled()
  })

  it.each([native, auto, oneshot])("enforces the requested trust boundary in %j", options => {
    const spawnTransport = vi.fn<SpawnTransport>()
    expect(() => createSession("codex", {
      ...input, options: { ...options, trustProfile: "isolated-app" }, spawnTransport,
    })).toThrow(UnsupportedCapabilityError)
    expect(() => createSession("codex", {
      ...input, options: { ...options, trustProfile: "external-sandbox" },
    })).toThrow(UnsupportedCapabilityError)
    expect(spawnTransport).not.toHaveBeenCalled()
  })

  it.each([["codex", "app-server"], ["antigravity", "acp"]] as const)(
    "delegates %s isolation and environment overrides to the caller's transport", async (kind, command) => {
      const transport = vi.fn<SpawnTransport>((spec, launch) => launch(spec))
      const { run } = fixture(kind, {
        options: { ...native, trustProfile: "external-sandbox" }, spawnTransport: transport,
        envOverrides: { MARKER: "override" },
      }, config => createSession(kind, {
        ...config, profile: { ...config.profile, env: { MARKER: "profile" }, extraArgs: ["--extra"] },
      }))
      expect((await run()).at(-1)).toMatchObject({ type: "turn_completed" })
      expect(transport).toHaveBeenCalledTimes(1)
      expect(transport.mock.calls[0]?.[0]).toMatchObject({
        cwd: process.cwd(), args: [expect.stringContaining("fake-server.mjs"), command, "--stdio", "--extra"],
        envOverrides: { MARKER: "override" },
      })
    })

  it("rejects unsupported attachments, invalid deadlines and empty identities locally", () => {
    const spawnTransport = vi.fn<SpawnTransport>()
    const config: CreateSessionOptions = { ...input, options: native, spawnTransport }
    expect(() => createSession("codex", { ...config, options: {
      ...native, attachMcpServers: [{ name: "example", type: "stdio", command: "example" }],
    } })).toThrow(UnsupportedCapabilityError)
    expect(() => createSession("codex", { ...config, sessionId: " " })).toThrow(TypeError)
    for (const invalid of [-1, 1.5, Number.NaN, 2 ** 31]) {
      expect(() => createSession("codex", { ...config, timeoutMs: invalid })).toThrow(RangeError)
      expect(() => createSession("codex", { ...config, requestTimeoutMs: invalid })).toThrow(RangeError)
    }
    expect(spawnTransport).not.toHaveBeenCalled()
  })
})
