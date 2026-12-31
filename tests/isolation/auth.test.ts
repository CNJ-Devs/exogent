import { execFileSync } from "node:child_process"
import { existsSync } from "node:fs"
import { join } from "node:path"
import { describe, expect, it, vi } from "vitest"
import { createOneshotSession, getBuiltinAdapter } from "../../src/adapters/index.js"
import { createIsolatedSignInSpec, prepareIsolatedProfile } from "../../src/isolation/index.js"
import { createSession } from "../../src/session/index.js"
import { kinds } from "../adapters/helpers.js"
import { fixture, native, options, submit } from "./helpers.js"

const needsAuth = {
  type: "error", turnId: "t1", error: { code: "needs_auth", retryable: false, message: "Authentication required." },
}

describe("isolated authentication", () => {
  it.each(kinds)("keeps host credentials out of %s health checks and turns", async kind => {
    const { profile, isolation, cwd, trace, profileDir } = fixture(kind)
    const adapter = getBuiltinAdapter(kind)
    expect(await adapter.checkHealth(profile)).toMatchObject({ status: "ready", available: true })
    const result = await adapter.checkHealth(profile, { isolation })
    expect(result).toMatchObject({ status: "needs_auth", available: false })
    const probes = trace().filter(call => call.cwd === profileDir)
    expect(probes).toHaveLength(kind === "custom" ? 1 : 2)
    for (const probe of probes) {
      expect(probe.keys).not.toContain("OPENAI_API_KEY")
      expect(probe.keys).not.toContain("ANTHROPIC_API_KEY")
      expect(probe.keys).not.toContain("CURSOR_API_KEY")
      expect(probe.keys).not.toContain("GROK_BUILD_API_KEY")
      expect(probe.keys).not.toContain("SECRET_TOKEN")
      expect(probe.values.HOME).toBe(join(profileDir, "home"))
      expect(probe.config ?? "").not.toContain("unrelated")
    }
    expect(await submit(createOneshotSession(adapter, { profile, options, isolation, cwd }))).toEqual(needsAuth)
  })

  it.each(["codex", "antigravity"])("normalizes an unauthenticated %s RPC session without retrying on the host", async kind => {
    const { profile, isolation, cwd, trace } = fixture(kind)
    const session = createSession(kind, { profile, options: native, isolation, cwd, timeoutMs: 5000 })
    expect(await submit(session)).toEqual(needsAuth)
    expect(trace().filter(call => call.args)).toHaveLength(1)
  })

  it.each([
    ["codex", "codex", ["login"]], ["claude", "claude", ["auth", "login"]],
    ["opencode", "opencode", ["auth", "login"]], ["cursor", "cursor-agent", ["login"]],
    ["antigravity", "agy", ["login"]],
  ] as const)("describes %s sign-in without launching a CLI or writing the profile", (kind, command, args) => {
    const { isolation, profileDir, traceFile } = fixture(kind)
    const spec = createIsolatedSignInSpec(kind, isolation)
    expect(spec).toEqual({ command, args, cwd: profileDir, profileDir, env: expect.objectContaining({
      HOME: join(profileDir, "home"), TMPDIR: join(profileDir, "tmp"),
    }) })
    expect(existsSync(profileDir)).toBe(false)
    expect(existsSync(traceFile)).toBe(false)
    expect(spec.env).toEqual(prepareIsolatedProfile(isolation, kind).env)
    expect(spec.env.OPENAI_API_KEY).toBeUndefined()
    expect(spec.env.GITHUB_TOKEN).toBeUndefined()
  })

  it("uses the same app-owned identity after the caller runs the sign-in descriptor", async () => {
    const { profile, isolation, cwd, profileDir } = fixture()
    const adapter = getBuiltinAdapter("codex")
    const spec = createIsolatedSignInSpec(adapter, isolation, profile)
    expect(spec).toEqual({
      command: process.execPath, args: [...profile.commandArgs!, "login"], cwd: profileDir, profileDir,
      env: prepareIsolatedProfile(isolation, adapter).env,
    })
    expect((await adapter.checkHealth(profile, { isolation })).status).toBe("needs_auth")
    execFileSync(spec.command, spec.args, { env: spec.env, cwd: spec.cwd })
    expect((await adapter.checkHealth(profile, { isolation })).status).toBe("ready")
    expect(await submit(createOneshotSession(adapter, { profile, options, isolation, cwd })))
      .toMatchObject({ type: "turn_completed" })
  })

  it("allows an explicit provider key, including across every probe, without copying its neighbors", async () => {
    const { profile, isolation, trace } = fixture()
    const result = await getBuiltinAdapter("codex").checkHealth(profile, {
      isolation: { ...isolation, envAllowlist: ["OPENAI_API_KEY"] },
    })
    expect(result.status).toBe("ready")
    expect(trace()).toHaveLength(2)
    for (const call of trace()) {
      expect(call.keys).toContain("OPENAI_API_KEY")
      expect(call.keys).not.toContain("ANTHROPIC_API_KEY")
      expect(call.keys).not.toContain("GITHUB_TOKEN")
    }
  })

  it("keeps OpenCode's fallback model probe inside the same profile", async () => {
    const { isolation, profile, profileDir, trace } = fixture("opencode")
    const result = await getBuiltinAdapter("opencode").checkHealth(profile, {
      isolation, envOverrides: { TEST_NO_PROVIDERS: "1" },
    })
    expect(result.status).toBe("needs_auth")
    expect(trace().map(call => call.args)).toEqual([["--version"], ["auth", "list"], ["models", "--help"], ["models"]])
    for (const child of trace()) {
      expect(child.cwd).toBe(profileDir)
      expect(child.values.HOME).toBe(join(profileDir, "home"))
      expect(child.keys).not.toContain("OPENAI_API_KEY")
    }
  })

  it("requires an explicit sign-in command for custom CLIs and preserves launcher arguments", () => {
    const { profile, isolation } = fixture("custom")
    expect(() => createIsolatedSignInSpec("custom", isolation, profile)).toThrow("signIn")
    expect(createIsolatedSignInSpec("custom", isolation, { ...profile, signInArgs: ["auth", "interactive"] }).args)
      .toEqual([...profile.commandArgs!, "auth", "interactive"])
  })

  it("blocks implicit Node coverage inheritance in a direct sign-in launch and respects explicit opt-in", () => {
    const { isolation, profileDir, host } = fixture("custom")
    prepareIsolatedProfile(isolation)
    vi.stubEnv("NODE_V8_COVERAGE", join(host, "coverage"))
    const spec = createIsolatedSignInSpec("custom", isolation, {
      command: process.execPath, signInArgs: ["-p", "String(process.env.NODE_V8_COVERAGE)"],
    })
    const read = (env: Record<string, string>) =>
      execFileSync(spec.command, spec.args, { cwd: spec.cwd, env, encoding: "utf8" }).trim()
    expect(read(spec.env)).toBe("undefined")
    expect(existsSync(join(host, "coverage"))).toBe(false)
    vi.stubEnv("NODE_V8_COVERAGE", join(profileDir, "coverage"))
    const allowed = createIsolatedSignInSpec("codex", { ...isolation, envAllowlist: ["NODE_V8_COVERAGE"] })
    expect(read(allowed.env)).toBe(join(profileDir, "coverage"))
  })
})
