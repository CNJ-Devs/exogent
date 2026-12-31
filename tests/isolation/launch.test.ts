import { execFileSync } from "node:child_process"
import { existsSync } from "node:fs"
import { dirname, join } from "node:path"
import { describe, expect, it, vi } from "vitest"
import { createOneshotSession, getBuiltinAdapter } from "../../src/adapters/index.js"
import type { SpawnTransport } from "../../src/process/index.js"
import { createAcpSession, createCodexAppServerSession, createSession } from "../../src/session/index.js"
import { kinds } from "../adapters/helpers.js"
import { fixture, native, options, servers, submit } from "./helpers.js"

// A pristine Node process on macOS creates __CF_USER_TEXT_ENCODING during startup.
const runtimeKeys: string[] = JSON.parse(execFileSync(process.execPath, ["-p", "JSON.stringify(Object.keys(process.env))"],
  { env: { NODE_V8_COVERAGE: undefined }, encoding: "utf8" }))
const common = [...runtimeKeys, "HOME", "XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_CACHE_HOME", "TMPDIR",
  ...process.platform === "win32" ? ["USERPROFILE", "APPDATA", "LOCALAPPDATA", "TEMP", "TMP"] : []]
const specific = {
  codex: ["CODEX_HOME"], claude: ["CLAUDE_CONFIG_DIR"], cursor: ["CURSOR_CONFIG_DIR"],
  opencode: ["OPENCODE_CONFIG_DIR", "OPENCODE_DISABLE_PROJECT_CONFIG", "OPENCODE_DISABLE_DEFAULT_PLUGINS"],
  antigravity: ["AGY_CLI_FORCE_FILE_TOKEN_STORAGE"], custom: [],
}
const scopedArgs = [
  'mcp_servers.scoped={ command = "tool", args = ["arg"], env = { "KEY" = "explicit" } }',
  'mcp_servers.remote={ url = "https://example.invalid/tools", http_headers = { "Header" = "value" } }',
]

describe("isolated subprocesses", () => {
  it.each(kinds)("runs %s with only the selected variables and private directories", async kind => {
    const { isolation, cwd, profile, authenticate, trace, profileDir, host } = fixture(kind)
    authenticate()
    vi.stubEnv("NODE_V8_COVERAGE", join(host, "coverage"))
    const spawnTransport = vi.fn<SpawnTransport>((spec, launch) => launch({ ...spec }))
    const session = createOneshotSession(getBuiltinAdapter(kind), {
      options, cwd, spawnTransport,
      profile: { ...profile, env: { TEST_EXPLICIT: "profile", HOME: host } },
      isolation: { ...isolation, envAllowlist: ["TEST_ALLOWED", "TEST_REMOVE", "MISSING_EXOGENT_KEY", "HOME"] },
      envOverrides: { TEST_REMOVE: undefined, TEST_EXPLICIT: "call", XDG_CONFIG_HOME: host, TMPDIR: host },
    })
    expect(await submit(session)).toMatchObject({ type: "turn_completed", output: "ok" })
    expect(spawnTransport).toHaveBeenCalledTimes(1)
    expect(spawnTransport.mock.calls[0]![0].clearEnv).toBe(true)
    const child = trace()[0]!
    expect(child.keys).toEqual([...common, ...specific[kind], "TEST_ALLOWED", "TEST_EXPLICIT"].sort())
    expect(child.cwd).toBe(cwd)
    expect(child.values).toMatchObject({
      HOME: join(profileDir, "home"), XDG_CONFIG_HOME: join(profileDir, "xdg/config"),
      XDG_DATA_HOME: join(profileDir, "xdg/data"), XDG_CACHE_HOME: join(profileDir, "xdg/cache"),
      TMPDIR: join(profileDir, "tmp"), TEST_ALLOWED: "allowlisted", TEST_EXPLICIT: "call",
    })
    expect(child.config ?? "").not.toContain("unrelated")
    if (kind === "claude") {
      expect(child.args).toContain("--strict-mcp-config")
      expect(child.args).not.toContain("--mcp-config")
    }
    if (kind === "codex") expect(child.args.some(arg => arg.startsWith("mcp_servers."))).toBe(false)
  })

  it.each(["claude", "codex"])("scopes %s attachments and temporary files to a single routed turn", async kind => {
    const { profile, isolation, cwd, authenticate, trace, profileDir } = fixture(kind)
    authenticate()
    const session = createSession(kind, {
      profile, isolation, cwd, options: { ...options, executionMode: "auto", attachMcpServers: servers },
    })
    expect(session.capabilities.session).toBe(false)
    expect(await submit(session, true)).toMatchObject({ type: "turn_completed" })
    const calls = trace()
    for (const call of calls) {
      expect(call.keys).not.toContain("OPENAI_API_KEY")
      expect(call.keys).not.toContain("ANTHROPIC_API_KEY")
      expect(call.values.HOME).toBe(join(profileDir, "home"))
    }
    const child = calls.at(-1)!
    expect(child.files).toHaveLength(1)
    const file = child.files[0]!
    expect(dirname(dirname(file.path))).toBe(join(profileDir, "tmp"))
    expect(existsSync(dirname(file.path))).toBe(false)
    if (kind === "codex") {
      expect(child.values.CODEX_HOME).toBe(join(profileDir, "codex"))
      expect(child.config).toContain('cli_auth_credentials_store = "file"')
      expect(child.args.filter(arg => arg.startsWith("mcp_servers."))).toEqual(scopedArgs)
      expect(child.config).not.toContain("mcp_servers")
      expect(file.content).toEqual({ type: "object" })
    } else {
      expect(child.values.CLAUDE_CONFIG_DIR).toBe(join(profileDir, "claude"))
      expect(child.args).toContain("--strict-mcp-config")
      expect(child.args.filter(arg => arg === "--mcp-config")).toHaveLength(1)
      expect(file.content).toEqual({ mcpServers: Object.fromEntries(servers.map(({ name, ...spec }) => [name, spec])) })
    }
  })

  it.each(["codex", "antigravity"] as const)("scopes native %s to the launch and negotiated session", async kind => {
    const { profile, isolation, cwd, authenticate, trace, profileDir } = fixture(kind)
    authenticate()
    const input = { options: { ...native, attachMcpServers: servers }, profile, isolation, cwd, timeoutMs: 5000 }
    const session = kind === "codex" ? createCodexAppServerSession(input) : createAcpSession(input)
    expect(await submit(session)).toMatchObject({ type: "turn_completed" })
    const [child, ...frames] = trace()
    expect(child!.keys).toEqual([...common, ...specific[kind]].sort())
    expect(child!.cwd).toBe(cwd)
    expect(child!.values.HOME).toBe(join(profileDir, "home"))
    expect(child!.config).not.toContain("unrelated")
    if (kind === "codex") {
      expect(child!.args.slice(0, 2)).toEqual(["app-server", "--stdio"])
      expect(child!.args.filter(arg => arg.startsWith("mcp_servers."))).toEqual(scopedArgs)
      expect(child!.values.CODEX_HOME).toBe(join(profileDir, "codex"))
    } else {
      expect(child!.values.AGY_CLI_FORCE_FILE_TOKEN_STORAGE).toBe("true")
      expect(frames.find(frame => frame.method === "session/new")?.params?.mcpServers).toEqual([
        { name: "scoped", command: "tool", args: ["arg"], env: [{ name: "KEY", value: "explicit" }] },
        { name: "remote", type: "http", url: servers[1].url, headers: [{ name: "Header", value: "value" }] },
      ])
    }
  })

  it("routes ACP attachments on auto and snapshots the allowlist before a session load", async () => {
    const { profile, isolation, cwd, authenticate, trace } = fixture("antigravity")
    authenticate()
    const scoped = [{ name: "allowed", type: "stdio", command: "tool" }] as const
    const attachMcpServers = [...scoped]
    const session = createSession("antigravity", {
      profile, cwd, isolation, sessionId: "saved", options: { ...native, executionMode: "auto", attachMcpServers },
    })
    attachMcpServers.length = 0
    expect(await submit(session)).toMatchObject({ type: "turn_completed" })
    expect(trace().find(frame => frame.method === "session/load")?.params).toEqual({
      cwd, sessionId: "saved", mcpServers: [{ name: "allowed", command: "tool", args: [], env: [] }],
    })
  })

  it("refuses an HTTP attachment when the ACP agent lacks that capability", async () => {
    const { profile, isolation, cwd, authenticate, trace } = fixture("antigravity")
    authenticate()
    const session = createAcpSession({
      profile, cwd, isolation, envOverrides: { TEST_NO_HTTP: "1" }, options: { ...native, attachMcpServers: servers },
    })
    expect(await submit(session)).toMatchObject({ type: "error", error: { code: "unsupported_capability" } })
    expect(trace().slice(1).map(frame => frame.method)).toEqual(["initialize"])
  })

  it("keeps the clean environment when composing an external sandbox transport", async () => {
    const { profile, isolation, cwd, authenticate, trace } = fixture()
    authenticate()
    const spawnTransport = vi.fn<SpawnTransport>(({ command, args, cwd, envOverrides }, launch) => launch({
      command, args: args ?? [], cwd, envOverrides: { ...envOverrides, TEST_WRAPPED: "yes" },
    }))
    const session = createSession("codex", {
      profile, cwd, isolation, spawnTransport, options: { ...native, trustProfile: "external-sandbox" },
    })
    expect(await submit(session)).toMatchObject({ type: "turn_completed" })
    expect(spawnTransport.mock.calls[0]![0].clearEnv).toBe(true)
    expect(trace()[0]!.keys).toEqual([...common, ...specific.codex, "TEST_WRAPPED"].sort())
  })
})
