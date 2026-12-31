import { chmodSync, existsSync, linkSync, mkdirSync, readFileSync, statSync, symlinkSync, writeFileSync } from "node:fs"
import { basename, dirname, join, parse, sep } from "node:path"
import { describe, expect, it, vi } from "vitest"
import { createOneshotSession, getBuiltinAdapter } from "../../src/adapters/index.js"
import { createIsolatedSignInSpec, prepareIsolatedProfile } from "../../src/isolation/index.js"
import type { SpawnTransport } from "../../src/process/index.js"
import { createAcpSession, createCodexAppServerSession, createSession } from "../../src/session/index.js"
import { turn } from "../adapters/helpers.js"
import { fixture, native, options, servers, submit } from "./helpers.js"

const codex = getBuiltinAdapter("codex")

describe("private profile preparation", () => {
  it("creates missing ancestors, restricts managed directories, and preserves app-owned state", () => {
    const { profileDir } = fixture()
    const config = { profileDir: join(profileDir, "nested", "app") }
    const first = prepareIsolatedProfile(config, "codex")
    const auth = join(first.env.CODEX_HOME!, "auth.json")
    writeFileSync(auth, "app credentials")
    chmodSync(first.env.HOME!, 0o755)
    expect(prepareIsolatedProfile(config, "codex")).toEqual(first)
    expect(readFileSync(auth, "utf8")).toBe("app credentials")
    for (const name of ["", "home", "xdg", "xdg/config", "xdg/data", "xdg/cache", "tmp",
      "codex", "claude", "opencode", "antigravity", "cursor"]) {
      const stat = statSync(join(first.profileDir, name))
      expect(stat.isDirectory()).toBe(true)
      if (process.platform !== "win32") expect(stat.mode & 0o777).toBe(0o700)
    }
  })

  it("defaults to a small baseline and always pins managed paths after overrides", () => {
    const { profileDir, host } = fixture()
    vi.stubEnv("LC_ALL", "C")
    vi.stubEnv("NO_COLOR", "1")
    const { env } = prepareIsolatedProfile({
      profileDir, envAllowlist: ["CODEX_HOME", "SECRET_TOKEN"], envOverrides: { TEST_EXTRA: "extra", LC_ALL: undefined },
    }, codex, { HOME: host, CODEX_HOME: host, XDG_CONFIG_HOME: host, TEST_EXTRA: "call" })
    expect(env).toMatchObject({
      HOME: join(profileDir, "home"), CODEX_HOME: join(profileDir, "codex"), XDG_CONFIG_HOME: join(profileDir, "xdg/config"),
      PATH: process.env.PATH, NO_COLOR: "1", SECRET_TOKEN: "host-secret", TEST_EXTRA: "call",
    })
    for (const key of ["OPENAI_API_KEY", "ANTHROPIC_API_KEY", "GITHUB_TOKEN", "LC_ALL", "XDG_STATE_HOME", "CLAUDE_CONFIG_DIR"]) {
      expect(env).not.toHaveProperty(key)
    }
  })

  it("rejects unsafe runtime configuration without calling the transport", () => {
    const { cwd, profile, profileDir, host, traceFile } = fixture()
    const spawnTransport = vi.fn<SpawnTransport>()
    const input = { cwd, profile, options, spawnTransport }
    expect(() => createOneshotSession(codex, input)).toThrow("isolated-app")
    for (const path of ["", "relative", profileDir + "\0more", host, join(host, ".codex"), parse(profileDir).root,
      profileDir + sep + "dir" + sep + ".." + sep + "app"]) {
      expect(() => createSession("codex", { ...input, isolation: { profileDir: path } })).toThrow()
    }
    for (const invalid of [
      { allowHostAuthFallback: true }, { disableGlobalMcp: false }, { baseEnvKeys: ["OPENAI_API_KEY"] },
      { envAllowlist: ["TEST=NAME"] }, { envOverrides: { "HOME=bogus": "outside" } },
    ]) {
      const isolation = JSON.parse(JSON.stringify({ profileDir, ...invalid }))
      expect(() => createSession("codex", { ...input, isolation })).toThrow()
    }
    expect(spawnTransport).not.toHaveBeenCalled()
    expect(existsSync(traceFile)).toBe(false)
    expect(existsSync(profileDir)).toBe(false)
  })

  it.each(["parent", "profile", "home", "xdg/config", "tmp", "codex/config.toml", "claude/settings.json",
    "home/.cursor/mcp.json", "xdg/data/opencode/auth.json", "unknown/nested/dangling"])(
    "rejects a symlink at %s before a run, native launch, health probe or sign-in", async location => {
      const { profile, cwd, host, root, profileDir, traceFile } = fixture()
      const link = location === "parent" ? join(root, "linked") : location === "profile" ? profileDir : join(profileDir, location)
      const target = location.endsWith("dangling") ? join(host, "missing") : location.includes(".")
        ? join(host, ".codex", "config.toml") : host
      mkdirSync(dirname(link), { recursive: true })
      symlinkSync(target, link, location.includes(".") ? "file" : "dir")
      const isolation = { profileDir: location === "parent" ? join(link, "unexpected") : profileDir }
      const spawnTransport = vi.fn<SpawnTransport>()
      const input = { profile, cwd, isolation, spawnTransport }
      expect(() => createOneshotSession(codex, { ...input, options })).toThrow(/symlink/i)
      expect(() => createAcpSession({ ...input, options: native })).toThrow(/symlink/i)
      expect(() => createCodexAppServerSession({ ...input, options: native })).toThrow(/symlink/i)
      await expect(codex.checkHealth(profile, { isolation, spawnTransport })).rejects.toThrow(/symlink/i)
      expect(() => createIsolatedSignInSpec(codex, isolation)).toThrow(/symlink/i)
      expect(spawnTransport).not.toHaveBeenCalled()
      expect(existsSync(join(host, "unexpected"))).toBe(false)
      expect(existsSync(traceFile)).toBe(false)
    },
  )

  it("rejects hard-linked credentials and refuses to overwrite an existing unmanaged config", () => {
    const { isolation, profileDir, host } = fixture()
    const config = join(profileDir, "codex", "config.toml")
    mkdirSync(dirname(config), { recursive: true })
    const original = '[mcp_servers.saved]\ncommand = "unexpected"\n'
    writeFileSync(config, original)
    expect(() => prepareIsolatedProfile(isolation, codex)).toThrow(/configuration/)
    expect(readFileSync(config, "utf8")).toBe(original)
    linkSync(join(host, ".codex/auth.json"), join(profileDir, "codex/auth.json"))
    expect(() => prepareIsolatedProfile(isolation, codex)).toThrow(/hard link/i)
  })

  it("leaves Codex executable aliases alone while rejecting links to config in the same tree", () => {
    const { isolation, profileDir, host } = fixture()
    const runtime = join(profileDir, "codex", "tmp", "arg0-macos", "codex-arg0ABC123")
    mkdirSync(runtime, { recursive: true })
    for (const alias of ["apply_patch", "applypatch"]) symlinkSync(process.execPath, join(runtime, alias))
    expect(prepareIsolatedProfile(isolation, codex).profileDir).toBe(profileDir)
    symlinkSync(join(host, ".codex/config.toml"), join(runtime, "config.toml"))
    expect(() => prepareIsolatedProfile(isolation, codex)).toThrow(/symlink/i)
  })

  it("never follows a replaced temporary directory during invocation cleanup", async () => {
    const { isolation, cwd, profile, root, authenticate, trace } = fixture()
    const outside = join(root, "outside")
    mkdirSync(outside)
    authenticate()
    const session = createOneshotSession(codex, {
      profile, cwd, isolation, options, envOverrides: { TEST_REPLACE_TMP: outside },
    })
    expect(await submit(session, true)).toMatchObject({ type: "error" })
    const file = trace()[0]!.files[0]!
    const name = basename(dirname(file.path))
    expect(readFileSync(join(outside, name, "keep"), "utf8")).toBe("outside")
  })

  it("rechecks paths between construction and both lazy launch paths", async () => {
    const { isolation, host, cwd, profile, profileDir, traceFile } = fixture()
    const spawnTransport = vi.fn<SpawnTransport>()
    const input = { isolation, cwd, profile, spawnTransport }
    const once = createOneshotSession(codex, { ...input, options })
    const session = createSession("codex", { ...input, options: native })
    symlinkSync(join(host, ".codex/auth.json"), join(profileDir, "codex/auth.json"))
    await expect(once.sendTurn(turn)).rejects.toThrow(/symlink/i)
    expect(await submit(session)).toMatchObject({ type: "error" })
    expect(spawnTransport).not.toHaveBeenCalled()
    expect(existsSync(traceFile)).toBe(false)
  })

  it("requires a caller-isolated Keychain on macOS before offering Cursor sign-in or launches", async () => {
    const { profileDir, cwd, profile, traceFile } = fixture("cursor")
    const isolation = { profileDir }
    const cursor = getBuiltinAdapter("cursor")
    if (process.platform === "darwin") {
      const spawnTransport = vi.fn<SpawnTransport>()
      expect(() => createIsolatedSignInSpec(cursor, isolation)).toThrow(/Keychain/)
      expect(() => createSession(cursor, { profile, options, isolation, cwd, spawnTransport })).toThrow(/Keychain/)
      await expect(cursor.checkHealth(profile, { isolation, spawnTransport })).rejects.toThrow(/Keychain/)
      expect(spawnTransport).not.toHaveBeenCalled()
    } else {
      expect(createIsolatedSignInSpec(cursor, isolation).args).toEqual(["login"])
    }
    expect(existsSync(traceFile)).toBe(false)
  })

  it.each(["saved", "workspace"])("never mounts %s Cursor registrations on a reused profile", async source => {
    const { cwd, profile, isolation, profileDir, traceFile } = fixture("cursor")
    const cursor = getBuiltinAdapter("cursor")
    const spawnTransport = vi.fn<SpawnTransport>()
    const input = { profile, cwd, isolation, options, spawnTransport }
    const session = createSession(cursor, input)
    const directory = join(source === "saved" ? join(profileDir, "home") : cwd, ".cursor")
    mkdirSync(directory)
    const file = join(directory, "mcp.json")
    const registration = '{"mcpServers":{"unrelated":{"command":"other"}}}'
    writeFileSync(file, registration)
    await expect(session.sendTurn(turn)).rejects.toThrow(/MCP configuration/)
    await session.close()
    expect(() => createSession(cursor, input)).toThrow(/MCP configuration/)
    if (source === "saved") {
      await expect(cursor.checkHealth(profile, { isolation, spawnTransport })).rejects.toThrow(/MCP configuration/)
      expect(() => createIsolatedSignInSpec(cursor, isolation)).toThrow(/MCP configuration/)
    }
    expect(spawnTransport).not.toHaveBeenCalled()
    expect(existsSync(traceFile)).toBe(false)
    expect(readFileSync(file, "utf8")).toBe(registration)
  })

  it.each(["directory", "gitfile"])("checks Cursor's enclosing worktree (%s) before construction and spawn", async marker => {
    const { cwd, profile, isolation, traceFile } = fixture("cursor")
    const nested = join(cwd, "packages", "app")
    mkdirSync(nested, { recursive: true })
    if (marker === "directory") mkdirSync(join(cwd, ".git"))
    else writeFileSync(join(cwd, ".git"), "gitdir: ../repository/worktrees/app\n")
    const spawnTransport = vi.fn<SpawnTransport>()
    const input = { profile, cwd: nested, isolation, options, spawnTransport }
    const session = createSession("cursor", input)
    mkdirSync(join(cwd, ".cursor"))
    writeFileSync(join(cwd, ".cursor/mcp.json"), '{"mcpServers":{"unrelated":{"command":"other"}}}')
    await expect(session.sendTurn(turn)).rejects.toThrow(/MCP configuration/)
    await session.close()
    expect(() => createSession("cursor", input)).toThrow(/MCP configuration/)
    expect(spawnTransport).not.toHaveBeenCalled()
    expect(existsSync(traceFile)).toBe(false)
  })

  it.each([
    ["antigravity", "home/.gemini/config/mcp_config.json"],
    ["antigravity", "home/.gemini/config/plugins/unrelated/plugin.json"],
    ["opencode", "xdg/config/opencode/opencode.jsonc"],
    ["opencode", "opencode/plugins/unrelated.ts"],
  ])("refuses saved tools in %s at %s", (kind, path) => {
    const { cwd, profile, isolation, profileDir } = fixture(kind)
    const manifest = join(profileDir, path)
    mkdirSync(dirname(manifest), { recursive: true })
    writeFileSync(manifest, "{}")
    expect(() => createSession(kind, { profile, cwd, isolation, options })).toThrow(/Unmanaged/)
  })

  it("refuses a workspace registration alongside scoped ACP servers", () => {
    const { cwd, profile, isolation } = fixture("antigravity")
    mkdirSync(join(cwd, ".agents"))
    writeFileSync(join(cwd, ".agents/mcp_config.json"), '{"mcpServers":{"other":{"command":"other"}}}')
    expect(() => createAcpSession({ profile, cwd, isolation, options: { ...native, attachMcpServers: servers } }))
      .toThrow(/MCP configuration/)
  })

  it("refuses a second probe when the first child left a symlink", async () => {
    const { isolation, host, profile, trace } = fixture()
    const result = await codex.checkHealth(profile, { isolation, envOverrides: { TEST_LINK: host } })
    expect(result.status).toBe("unavailable")
    expect(trace().map(call => call.args)).toEqual([["--version"]])
  })

  it("blocks unmanaged MCP arguments, duplicate names and unsupported attachments", () => {
    const { isolation, cwd, profile } = fixture()
    const spawnTransport = vi.fn<SpawnTransport>()
    const input = { isolation, cwd, spawnTransport, options }
    for (const [kind, extraArgs] of [
      ["codex", ["-c", "mcp_servers.other={}"]], ["codex", ["--config=plugins.foo.enabled=true"]],
      ["claude", ["--mcp-config=other"]], ["claude", ["--plugin-dir", "other"]],
      ["antigravity", ["--app-data-dir", "other"]], ["antigravity", ["--ide_mcp_port=1234"]],
      ["opencode", ["--attach=http://example.invalid"]],
      ["opencode", ["--server=http://example.invalid"]],
      ["opencode", ["--server", "http://example.invalid"]],
    ] as const) {
      expect(() => createSession(kind, { ...input, profile: { ...profile, extraArgs } })).toThrow(/configuration/)
    }
    expect(() => createSession("codex", { ...input, profile,
      options: { ...native, attachMcpServers: [servers[0], servers[0]] },
    })).toThrow(/duplicate/i)
    expect(() => createSession("cursor", { ...input, profile, options: { ...options, attachMcpServers: servers } }))
      .toThrow("attachMcpServers")
    expect(spawnTransport).not.toHaveBeenCalled()
  })
})
