import { existsSync, readFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import { describe, expect, it, vi } from "vitest"
import { getBuiltinAdapter } from "../../src/adapters/index.js"
import { UnsupportedCapabilityError } from "../../src/core/index.js"
import { captureProcessStartTime, type SpawnTransport } from "../../src/process/index.js"
import {
  createAcpSession, createClaudeStreamSession, createCodexAppServerSession, createSession, type CreateSessionOptions, type SessionRoute,
} from "../../src/session/index.js"
import { collect, fake, lines } from "../adapters/helpers.js"
import { fixture as isolated, servers as scoped } from "../isolation/helpers.js"
import gold from "../../fixtures/claude-stream.json" with { type: "json" }
import { fixture, native, turn } from "./helpers.js"

vi.mock("../../src/process/index.js", { spy: true })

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

  it.each(["claude", "custom"])("rejects unavailable native requests on %s before launch", kind => {
    const spawnTransport = vi.fn<SpawnTransport>()
    const isTransportAvailable = (route: SessionRoute) => route.transport !== "claude-stream-json"
    for (const settings of [
      { options: native }, { requiredCapabilities: { midTurnSteer: true } },
      { requiredCapabilities: { nativeCancel: true } }, { requiredCapabilities: { interactivePermission: true } },
      { onPermissionRequest: () => "deny" as const },
    ]) {
      expect(() => createSession(kind, { ...input, ...settings, spawnTransport, isTransportAvailable }))
        .toThrow(UnsupportedCapabilityError)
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
        cwd: process.cwd(), args: [expect.stringContaining("fake-server.mjs"), command,
          ...kind === "codex" ? ["--stdio"] : [], "--extra"],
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

const server = fileURLToPath(new URL("./fake-server.mjs", import.meta.url))
const acpBridge = { command: process.execPath, args: [server, "acp"], env: { BRIDGE: "yes" } }
const missing = "missing-exogent-session-executable"

describe("Claude bidirectional preflight", () => {
  const interactive = { nativeCancel: true, interactivePermission: true }
  const primary = { agentId: "claude", transport: "claude-stream-json", source: "profile" }

  it.each(["close", "abort"])("settles a missing Claude launch on immediate %s without trying a bridge", async action => {
    const controller = new AbortController()
    const spawnTransport = vi.fn<SpawnTransport>((spec, start) => start(spec))
    const { session, iterator } = fixture("claude", {
      profile: { command: missing }, acpBridge, spawnTransport, signal: controller.signal,
    })
    const submitted = session.sendTurn(turn)
    if (action === "abort") controller.abort()
    else await session.close()
    await submitted
    expect((await iterator.next()).value).toMatchObject({ type: "turn_started" })
    expect((await iterator.next()).value).toMatchObject({ type: "error", error: { retryable: false } })
    expect((await iterator.next()).done).toBe(true)
    expect(spawnTransport).toHaveBeenCalledTimes(1)
  })

  it.each([native, auto])("selects native Claude before a configured bridge in %j", async options => {
    const isTransportAvailable = vi.fn(() => true)
    const session = createSession("claude", { ...input, options, acpBridge, isTransportAvailable,
      requiredCapabilities: { ...interactive, midTurnSteer: true } })
    expect(session.route).toEqual(primary)
    expect(isTransportAvailable).toHaveBeenCalledExactlyOnceWith(primary)
    expect(session.capabilities).toMatchObject({ ...interactive, session: true, midTurnSteer: true })
    await session.close()
  })

  it("reserves the plain auto path for oneshot and requires every capability on a fallback", async () => {
    const plain = createSession("claude", { ...input, acpBridge })
    expect(plain.route?.transport).toBe("oneshot")
    await plain.close()
    const isTransportAvailable = vi.fn((route: SessionRoute) => route.source === "acpBridge")
    const config = { ...input, acpBridge, isTransportAvailable, requiredCapabilities: interactive }
    const fallback = createSession("claude", config)
    expect(isTransportAvailable.mock.calls.flat()).toEqual([primary, {
      agentId: "claude", transport: "acp-v1", source: "acpBridge",
    }])
    expect(fallback.steer).toBeUndefined()
    await fallback.close()
    for (const overrides of [
      { requiredCapabilities: { midTurnSteer: true } }, { sessionId: "saved" },
      { transport: "claude-stream-json" as const }, { options: oneshot },
    ]) expect(() => createSession("claude", { ...config, ...overrides })).toThrow(UnsupportedCapabilityError)
  })

  it.each([true, false])("handles missing Claude before submission with bridge configured %s", async permitted => {
    const { session, run, pids } = fixture("claude", {
      profile: { command: missing }, requiredCapabilities: interactive, ...(permitted && { acpBridge }),
    })
    const result = (await run()).at(-1)
    if (!permitted) {
      expect(result).toMatchObject({ type: "error", error: { code: "unsupported_capability", retryable: false } })
      expect(pids).toHaveLength(0)
      return
    }
    expect(result).toMatchObject({ type: "turn_completed" })
    expect(session.route?.source).toBe("acpBridge")
    expect(session.identity).toEqual({ agent: "claude", transport: "acp-v1", nativeSessionId: "acp-session" })
    expect(pids).toHaveLength(1)
  })

  it("retains a private Claude configuration, scoped tools and managed flags for a native launch", async () => {
    const { cwd, isolation, profileDir } = isolated("claude")
    const spawnTransport = vi.fn<SpawnTransport>((spec, start) => start(spec))
    const profile = {
      command: process.execPath, commandArgs: [fileURLToPath(new URL("./fake-claude.mjs", import.meta.url))],
      extraArgs: ["--input-format=text", "--output-format", "json", "--permission-prompt-tool", "other"],
    }
    const { session, run } = fixture("claude", {
      cwd, isolation, profile, spawnTransport, options: { ...native, trustProfile: "isolated-app", attachMcpServers: scoped },
    }, createClaudeStreamSession)
    expect((await run(gold.turn)).at(-1)).toMatchObject({ type: "turn_completed" })
    const spec = spawnTransport.mock.calls[0]![0]
    expect(spec.clearEnv).toBe(true)
    expect(spec.envOverrides?.CLAUDE_CONFIG_DIR).toBe(join(profileDir, "claude"))
    expect(spec.envOverrides).not.toHaveProperty("ANTHROPIC_API_KEY")
    const args = spec.args!
    expect(args).toContain("--strict-mcp-config")
    expect(args[args.indexOf("--setting-sources") + 1]).toBe("")
    expect(args).not.toContain("--input-format=text")
    const file = args[args.indexOf("--mcp-config") + 1]!
    expect(dirname(dirname(file))).toBe(join(profileDir, "tmp"))
    expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({
      mcpServers: Object.fromEntries(scoped.map(({ name, ...server }) => [name, server])),
    })
    await session.close()
    expect(existsSync(file)).toBe(false)
  })

  it("prevents an explicit route, isolation wrapper, or capability mismatch from becoming a retry", async () => {
    const spawnTransport = vi.fn<SpawnTransport>(() => {
      throw Object.assign(new Error("private"), { code: "ENOENT", syscall: "spawn wrapper", path: "wrapper" })
    })
    const { session, run } = fixture("claude", {
      options: { ...native, trustProfile: "external-sandbox" }, acpBridge, spawnTransport,
    })
    for (const settings of [{ effort: "high" }, { outputSchema: {} }, { ephemeral: true }]) {
      await expect(session.sendTurn({ ...turn, ...settings })).rejects.toThrow(UnsupportedCapabilityError)
    }
    expect(() => createClaudeStreamSession({ ...input, transport: "acp-v1" })).toThrow(UnsupportedCapabilityError)
    expect(spawnTransport).not.toHaveBeenCalled()
    expect((await run()).at(-1)).toMatchObject({ type: "error", error: { code: "process_failed" } })
    expect(spawnTransport).toHaveBeenCalledTimes(1)
  })

  it("keeps a Claude oneshot identity and binding even without process observation", async () => {
    vi.mocked(captureProcessStartTime).mockReturnValueOnce(undefined)
    const config = { ...input, envOverrides: {
      SCENARIO: "identify", STDOUT: lines({ type: "system", subtype: "init", session_id: "saved" }, { result: "ok" }),
    } }
    const session = createSession("claude", config)
    await session.sendTurn(turn)
    expect((await collect(session)).at(-1)).toMatchObject({ type: "turn_completed" })
    expect(session.handle).toBeUndefined()
    expect(session.process).toBeUndefined()
    expect(session.identity).toEqual({ agent: "claude", transport: "oneshot", nativeSessionId: "saved" })
    expect(session.binding).toMatchObject({ sessionId: "saved", transport: "oneshot" })
    expect(() => createSession("claude", { ...config, resume: session.binding!, requiredCapabilities: interactive }))
      .toThrow(UnsupportedCapabilityError)
  })

  it.each([["claude", "--no-session-persistence"], ["codex", "--ephemeral"]])(
    "withholds the %s resume binding when a fixed launcher flag disables persistence", async (agent, flag) => {
      const session = createSession(agent, { ...input,
        profile: { ...fake, commandArgs: [...fake.commandArgs!, flag] },
        envOverrides: { SCENARIO: "identify", STDOUT: lines({ session_id: "temporary", result: "done" }) },
      })
      await session.sendTurn(turn)
      expect((await collect(session)).at(-1)).toMatchObject({ type: "turn_completed" })
      expect(session.identity).toBeUndefined()
      expect(session.binding).toBeUndefined()
    })
})

describe("preflight transport selection", () => {
  it("uses only an explicit transport, even when another capable route is available", async () => {
    const isTransportAvailable = vi.fn(() => false)
    for (const transport of ["oneshot", "codex-app-server", "acp-v1"] as const) {
      expect(() => createSession("codex", {
        ...input, transport, launch: acpBridge, acpBridge, isTransportAvailable,
      })).toThrow(UnsupportedCapabilityError)
      expect(isTransportAvailable).toHaveBeenCalledExactlyOnceWith({ agentId: "codex", transport, source: transport === "oneshot" ? "profile" : "launch" })
      isTransportAvailable.mockClear()
    }
    const { run, session, trace } = fixture("codex", { options: auto, transport: "acp-v1", launch: acpBridge })
    expect(session.route?.transport).toBe("acp-v1")
    expect((await run()).at(-1)).toMatchObject({ type: "turn_completed" })
    expect(trace().map(frame => frame.method)).toEqual(["initialize", "session/new", "session/prompt"])
  })

  it("rejects conflicting direct factories, mode constraints and unknown selectors", () => {
    expect(() => createAcpSession({ ...input, transport: "codex-app-server" })).toThrow(UnsupportedCapabilityError)
    expect(() => createCodexAppServerSession({ ...input, transport: "acp-v1" })).toThrow(UnsupportedCapabilityError)
    expect(() => createSession("codex", { ...input, options: native, transport: "oneshot" }))
      .toThrow(UnsupportedCapabilityError)
    expect(() => createSession("codex", { ...input, options: oneshot, transport: "codex-app-server" }))
      .toThrow(UnsupportedCapabilityError)
    for (const transport of ["", "unknown", null] as const) {
      expect(() => createSession("codex", { ...input, transport: transport as never })).toThrow(UnsupportedCapabilityError)
    }
  })

  it.each(["interactivePermission", "midTurnSteer", "nativeCancel"])(
    "never downgrades a required %s to oneshot or an incapable bridge", key => {
      const spawnTransport = vi.fn<SpawnTransport>()
      const requiredCapabilities = { [key]: true }
      for (const settings of [{ options: oneshot }, { transport: "oneshot" as const }]) {
        expect(() => createSession("codex", {
          ...input, ...settings, acpBridge, requiredCapabilities, spawnTransport,
        })).toThrow(UnsupportedCapabilityError)
      }
      expect(spawnTransport).not.toHaveBeenCalled()
    })

  it.each(["opencode", "cursor"])("rejects unsupported steering on %s before launch", agent => {
    const spawnTransport = vi.fn<SpawnTransport>()
    expect(() => createSession(agent, {
      ...input, acpBridge, requiredCapabilities: { midTurnSteer: true }, spawnTransport,
    })).toThrow(UnsupportedCapabilityError)
    expect(spawnTransport).not.toHaveBeenCalled()
  })

  it("uses a permitted bridge only if it meets every session requirement", async () => {
    const isTransportAvailable = vi.fn((route: SessionRoute) => route.source === "acpBridge")
    const { session, run } = fixture("codex", {
      acpBridge, isTransportAvailable, requiredCapabilities: { nativeCancel: true, interactivePermission: true },
    })
    expect(session.route).toEqual({ agentId: "codex", transport: "acp-v1", source: "acpBridge" })
    expect((await run()).at(-1)).toMatchObject({ type: "turn_completed" })
    expect(isTransportAvailable.mock.calls.map(([route]) => route.transport)).toEqual(["codex-app-server", "acp-v1"])
    for (const requiredCapabilities of [{ midTurnSteer: true }, { outputSchema: true }, { ephemeral: true }]) {
      expect(() => createSession("codex", { ...input, options: native, acpBridge, isTransportAvailable, requiredCapabilities }))
        .toThrow(UnsupportedCapabilityError)
    }
    expect(() => createSession("codex", { ...input, options: native, isTransportAvailable }))
      .toThrow(UnsupportedCapabilityError)
  })

  it("prefers oneshot in auto and can exclude it before submission", async () => {
    const isTransportAvailable = vi.fn((route: SessionRoute) => route.transport !== "oneshot")
    const { session, run } = fixture("codex", { options: auto, acpBridge, isTransportAvailable })
    expect(session.route?.transport).toBe("codex-app-server")
    expect((await run()).at(-1)).toMatchObject({ type: "turn_completed" })
    expect(isTransportAvailable.mock.calls.map(([route]) => route.transport)).toEqual(["oneshot", "codex-app-server"])
    const spawnTransport = vi.fn<SpawnTransport>((spec, launch) => launch(spec))
    const once = createSession("codex", {
      ...input, acpBridge, spawnTransport, envOverrides: { STDERR: "Unsupported option", EXIT_CODE: "1" },
    })
    expect(once.route?.transport).toBe("oneshot")
    await once.sendTurn(turn)
    expect((await collect(once)).at(-1)).toMatchObject({ type: "error", error: { code: "unsupported_capability" } })
    expect(spawnTransport).toHaveBeenCalledTimes(1)
  })

  it.each([0, 1, 2])("selects interactive auto candidate %i in native, ACP, bridge order", async index => {
    const isTransportAvailable = vi.fn(() => isTransportAvailable.mock.calls.length > index)
    const { session, run } = fixture("codex", {
      options: auto, requiredCapabilities: { nativeCancel: true }, isTransportAvailable, acpBridge,
      launch: { command: process.execPath, args: [server, "--acp"] },
    })
    const routes = [
      { agentId: "codex", transport: "codex-app-server", source: "profile" },
      { agentId: "codex", transport: "acp-v1", source: "launch" },
      { agentId: "codex", transport: "acp-v1", source: "acpBridge" },
    ]
    expect(session.route).toEqual(routes[index])
    expect(isTransportAvailable.mock.calls.flat()).toEqual(routes.slice(0, index + 1))
    expect((await run()).at(-1)).toMatchObject({ type: "turn_completed" })
  })

  it("does not interpret caller errors as transport unavailability", () => {
    const error = new UnsupportedCapabilityError("isolated-app")
    const isTransportAvailable = vi.fn(() => { throw error })
    expect(() => createSession("codex", { ...input, acpBridge, isTransportAvailable })).toThrow(error)
    expect(isTransportAvailable).toHaveBeenCalledTimes(1)
  })
})

describe("live preflight and replay boundary", () => {
  it.each([true, false])("can replace a missing App Server before open (synchronous %s)", async synchronous => {
    const spawnTransport = vi.fn<SpawnTransport>((spec, start) => {
      if (spec.command === missing && synchronous) {
        throw Object.assign(new Error("absent"), { code: "ENOENT", path: missing, syscall: "spawn " + missing })
      }
      return start(spec)
    })
    const { session, run, trace } = fixture("codex", {
      profile: { command: missing }, acpBridge, spawnTransport, requiredCapabilities: { nativeCancel: true },
    })
    expect(session.capabilities.midTurnSteer).toBe(true)
    expect((await run()).at(-1)).toMatchObject({ output: turn.prompt + "!" })
    expect(session.route).toEqual({ agentId: "codex", transport: "acp-v1", source: "acpBridge" })
    expect(session.capabilities.midTurnSteer).toBe(false)
    expect(session.steer).toBeUndefined()
    expect((await run({ ...turn, turnId: "next" })).at(-1)).toMatchObject({ type: "turn_completed" })
    expect(spawnTransport.mock.calls.map(([spec]) => spec.command)).toEqual([missing, process.execPath])
    expect(trace().map(frame => frame.method)).toEqual(["initialize", "session/new", "session/prompt", "session/prompt"])
  })

  it("reaches a permitted bridge once after missing native and ACP executables in the same Codex profile", async () => {
    const { cwd, isolation, profileDir } = isolated("codex")
    const spawnTransport = vi.fn<SpawnTransport>((spec, start) => start(spec))
    const onPermissionRequest = vi.fn(() => "deny" as const)
    const bridge = structuredClone(acpBridge)
    const { session, run, trace } = fixture("codex", {
      cwd, isolation, spawnTransport, onPermissionRequest, options: { ...auto, trustProfile: "isolated-app" },
      profile: { command: missing, env: { ACCOUNT: "A" } }, launch: { command: missing + "-acp" }, acpBridge: bridge,
    })
    bridge.args.push("changed")
    expect((await run({ ...turn, prompt: "permissions" })).at(-1)).toMatchObject({ type: "turn_completed" })
    expect(session.binding).toMatchObject({ agentId: "codex", transport: "acp-v1", source: "acpBridge" })
    expect(onPermissionRequest).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ adapter: "codex" }))
    expect(spawnTransport.mock.calls.map(([spec]) => spec.command)).toEqual([missing, missing + "-acp", process.execPath])
    for (const [spec] of spawnTransport.mock.calls) {
      expect(spec).toMatchObject({
        clearEnv: true, envOverrides: { ACCOUNT: "A", CODEX_HOME: join(profileDir, "codex") },
      })
    }
    expect(spawnTransport.mock.calls[2]![0].args).toEqual(acpBridge.args)
    expect(trace().filter(frame => frame.method === "session/prompt")).toHaveLength(1)
  })

  it.each([
    { code: "ENOENT", syscall: "open", path: "sandbox-policy.json" }, { code: "ENOENT" },
    { code: "ENOENT", syscall: "spawn wrapper", path: "wrapper" }, { code: "EACCES" },
  ])("never replaces a failed sandbox wrapper for %j", async error => {
    const spawnTransport = vi.fn<SpawnTransport>(() => { throw Object.assign(new Error("private"), error) })
    const { run } = fixture("codex", {
      options: { ...native, trustProfile: "external-sandbox" }, spawnTransport, acpBridge,
    })
    expect((await run()).at(-1)).toMatchObject({ type: "error" })
    expect(spawnTransport).toHaveBeenCalledTimes(1)
  })

  it("does not treat a missing working directory as a missing executable", async () => {
    const spawnTransport = vi.fn<SpawnTransport>((spec, start) => start(spec))
    const { run } = fixture("codex", { cwd: join(process.cwd(), missing), spawnTransport, acpBridge })
    expect((await run()).at(-1)).toMatchObject({ type: "error" })
    expect(spawnTransport).toHaveBeenCalledTimes(1)
  })

  it.each(["bad-capabilities", "bad-load", "bad-mcp", "bad-http"])(
    "treats %s as a protocol error before considering bridge fallback", async scenario => {
      const { cwd, isolation } = isolated("opencode")
      const { run, pids, trace } = fixture("opencode", {
        cwd, isolation, acpBridge, envOverrides: { SCENARIO: scenario },
        options: { ...native, trustProfile: "isolated-app",
          attachMcpServers: [{ name: "tools", type: "http", url: "https://example.invalid" }] },
      })
      expect((await run()).at(-1)).toMatchObject({ type: "error", error: { code: "protocol_error" } })
      expect(pids).toHaveLength(1)
      expect(trace().map(frame => frame.method)).toEqual(["initialize"])
    })

  it("keeps agent isolation and scoped MCP across a handshake capability mismatch", async () => {
    const { cwd, isolation, profileDir } = isolated("opencode")
    const spawnTransport = vi.fn<SpawnTransport>((spec, start) => start(spec))
    const servers = [{ name: "tools", type: "http", url: "https://example.invalid/tools" }] as const
    const { session, run, trace } = fixture("opencode", {
      cwd, isolation, spawnTransport, options: { ...native, trustProfile: "isolated-app", attachMcpServers: servers },
      acpBridge: { ...acpBridge, env: { SCENARIO: "http" } },
    })
    expect((await run()).at(-1)).toMatchObject({ type: "turn_completed" })
    expect(session.route?.source).toBe("acpBridge")
    expect(spawnTransport).toHaveBeenCalledTimes(2)
    for (const [spec] of spawnTransport.mock.calls) {
      expect(spec.clearEnv).toBe(true)
      expect(spec.envOverrides).toMatchObject({
        OPENCODE_CONFIG_DIR: join(profileDir, "opencode"), OPENCODE_DISABLE_PROJECT_CONFIG: "1",
        OPENCODE_DISABLE_DEFAULT_PLUGINS: "1", HOME: join(profileDir, "home"),
      })
      expect(spec.envOverrides).not.toHaveProperty("AGY_CLI_FORCE_FILE_TOKEN_STORAGE")
    }
    expect(trace().map(frame => frame.method)).toEqual(["initialize", "initialize", "session/new", "session/prompt"])
    expect(trace()[2]?.params?.mcpServers).toEqual([{ ...servers[0], headers: [] }])
  })

  it.each([
    { transport: "codex-app-server" as const }, { sessionId: "original" },
    { requiredCapabilities: { midTurnSteer: true } },
  ])("fails closed on a missing binary for %j", async settings => {
    const spawnTransport = vi.fn<SpawnTransport>((spec, start) => start(spec))
    const { run } = fixture("codex", { ...settings, spawnTransport, acpBridge, profile: { command: missing } })
    expect((await run()).at(-1)).toMatchObject({ type: "error" })
    expect(spawnTransport).toHaveBeenCalledTimes(1)
  })

  it("does not drop turn-specific requirements when the primary is missing", async () => {
    const spawnTransport = vi.fn<SpawnTransport>((spec, start) => start(spec))
    const { run } = fixture("codex", { spawnTransport, acpBridge, profile: { command: missing } })
    expect((await run({ ...turn, outputSchema: {} })).at(-1))
      .toMatchObject({ type: "error", error: { code: "unsupported_capability" } })
    expect(spawnTransport).toHaveBeenCalledTimes(1)
  })

  it.each([
    ["auth", "needs_auth"], ["quota", "quota_exhausted"], ["denied", "permission_denied"],
    ["stall", "protocol_error"], ["wrong-version", "protocol_error"], ["open-failed", "unsupported_capability"],
  ])("does not retry ACP setup for %s", async (scenario, code) => {
    const { run, trace, pids } = fixture("antigravity", {
      acpBridge, envOverrides: { SCENARIO: scenario }, ...(scenario === "stall" && { requestTimeoutMs: 250 }),
    })
    expect((await run()).at(-1)).toMatchObject({ type: "error", error: { code } })
    expect(pids).toHaveLength(1)
    expect(trace().map(frame => frame.method)).toEqual(scenario === "open-failed" ? ["initialize", "session/new"] : ["initialize"])
  })

  it.each([["codex", "failed"], ["antigravity", "failed"], ["codex", "invalid"], ["antigravity", "crash"]])(
    "never replays a submitted %s prompt after %s", async (kind, prompt) => {
      const { run, trace, pids } = fixture(kind, { acpBridge })
      expect((await run({ ...turn, prompt })).at(-1)).toMatchObject({ type: "error" })
      expect(pids).toHaveLength(1)
      expect(trace().filter(frame => frame.method === "turn/start" || frame.method === "session/prompt")).toHaveLength(1)
    })
})

describe("resume pinning", () => {
  it("resumes the original App Server alongside a configured ACP launch and pins effective profile settings", async () => {
    let original!: CreateSessionOptions
    const { session, run, trace } = fixture("codex", { launch: acpBridge, sandbox: "read-only" }, config => {
      original = { ...config, profile: { ...config.profile, extraArgs: ["--profile", "A"] } }
      return createSession("codex", original)
    })
    expect((await run()).at(-1)).toMatchObject({ type: "turn_completed" })
    const resume = session.binding!
    expect(resume).toMatchObject({ transport: "codex-app-server", source: "profile" })
    await session.close()
    const next = createSession("codex", { ...original, options: auto, resume })
    try {
      await next.sendTurn(turn)
      expect(next.binding).toEqual(resume)
      expect(trace().filter(frame => frame.method === "thread/resume")).toHaveLength(1)
    } finally {
      await next.close()
    }
    const spawnTransport = vi.fn<SpawnTransport>()
    for (const overrides of [
      { sandbox: "danger-full-access" as const },
      { profile: { ...original.profile, extraArgs: ["--profile", "B"] } },
      { transport: "codex-app-server" as const,
        launch: { command: process.execPath, args: [server, "app-server", "--stdio"] } },
    ]) {
      expect(() => createSession("codex", { ...original, ...overrides, resume, spawnTransport }))
        .toThrow(UnsupportedCapabilityError)
    }
    expect(spawnTransport).not.toHaveBeenCalled()
  })

  it("round-trips an auto bridge binding without exposing credentials or retrying a restored primary", async () => {
    let original!: CreateSessionOptions
    const { session, run, trace } = fixture("codex", {
      acpBridge, profileId: "account-a", envOverrides: { TOKEN: "sensitive" },
    }, config => {
      original = config
      return createSession("codex", { ...config, isTransportAvailable: route => route.source === "acpBridge" })
    })
    expect(session.binding).toBeUndefined()
    expect((await run()).at(-1)).toMatchObject({ type: "turn_completed" })
    await session.close()
    const serialized = JSON.stringify(session.binding)
    expect(serialized).not.toContain("sensitive")
    const resume = JSON.parse(serialized)
    expect(resume).toMatchObject({ agentId: "codex", transport: "acp-v1", source: "acpBridge", sessionId: "acp-session" })
    const isTransportAvailable = vi.fn(() => true)
    const config = { ...original, options: auto, resume, isTransportAvailable }
    const next = createSession("codex", config)
    try {
      await next.sendTurn(turn)
      for await (const event of next) {
        if (event.type === "turn_completed" || event.type === "error") {
          expect(event).toMatchObject({ type: "turn_completed" })
          break
        }
      }
      expect(next.binding).toEqual(resume)
      expect(isTransportAvailable).toHaveBeenCalledExactlyOnceWith(next.route)
      expect(trace().map(frame => frame.method)).toEqual([
        "initialize", "session/new", "session/prompt", "initialize", "session/load", "session/prompt",
      ])
    } finally {
      await next.close()
    }
    const spawnTransport = vi.fn<SpawnTransport>()
    for (const overrides of [
      { sessionId: "wrong-id" }, { profileId: "account-b" }, { transport: "codex-app-server" as const },
      { profile: { ...config.profile, env: { ACCOUNT: "other" } } }, { envOverrides: { TOKEN: "other" } },
      { acpBridge: { ...acpBridge, command: "other" } }, { isolation: { profileDir: "/another-profile" } },
      { options: { ...auto, trustProfile: "external-sandbox" as const } }, { options: oneshot },
      { requiredCapabilities: { midTurnSteer: true } }, { isTransportAvailable: () => false },
    ]) {
      expect(() => createSession("codex", { ...config, ...overrides, spawnTransport })).toThrow(UnsupportedCapabilityError)
    }
    expect(() => createSession("claude", { ...config, spawnTransport })).toThrow(UnsupportedCapabilityError)
    expect(spawnTransport).not.toHaveBeenCalled()
  })

  it("does not reseat an unavailable native resume or switch an explicit ACP launch to a bridge", async () => {
    const isTransportAvailable = vi.fn(() => false)
    expect(() => createSession("codex", {
      ...input, options: native, sessionId: "original", acpBridge, isTransportAvailable,
    })).toThrow(UnsupportedCapabilityError)
    expect(isTransportAvailable).toHaveBeenCalledExactlyOnceWith({
      agentId: "codex", transport: "codex-app-server", source: "profile",
    })
    const { run, pids, trace } = fixture("opencode", {
      sessionId: "original", acpBridge, envOverrides: { SCENARIO: "no-load" },
    })
    expect((await run()).at(-1)).toMatchObject({ type: "error", error: { code: "unsupported_capability" } })
    expect(pids).toHaveLength(1)
    expect(trace().map(frame => frame.method)).toEqual(["initialize"])
  })

  it("does not invent a binding when a oneshot handle is unavailable", async () => {
    vi.mocked(captureProcessStartTime).mockReturnValueOnce(undefined)
    const session = createSession("codex", { ...input, envOverrides: { STDOUT: lines({ result: "done" }) } })
    await session.sendTurn(turn)
    expect((await collect(session)).at(-1)).toMatchObject({ type: "turn_completed" })
    expect(session.handle).toBeUndefined()
    expect(session.binding).toBeUndefined()
  })

  it("pins an authoritative oneshot ID when an interactive resume would require a different protocol", async () => {
    const config = { ...input, profileId: "original", envOverrides: {
      STDOUT: lines({ type: "thread.started", thread_id: "saved" }, { result: "done" }),
    } }
    vi.mocked(captureProcessStartTime).mockReturnValueOnce("fingerprint")
    const session = createSession("codex", config)
    await session.sendTurn(turn)
    expect((await collect(session)).at(-1)).toMatchObject({ type: "turn_completed" })
    const resume = session.binding!
    expect(resume).toMatchObject({ sessionId: "saved", agentId: "codex", transport: "oneshot" })
    expect(() => createSession("codex", { ...config, resume, requiredCapabilities: { nativeCancel: true } }))
      .toThrow(UnsupportedCapabilityError)
    const restored = createSession("codex", { ...config, resume })
    expect(restored.route?.transport).toBe("oneshot")
    await restored.close()
  })
})
