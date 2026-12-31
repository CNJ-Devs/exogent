import { mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import { expect, onTestFinished, vi } from "vitest"
import type { AdapterProfile } from "../../src/adapters/index.js"
import type { ExogentSession } from "../../src/contracts/index.js"
import { turn } from "../adapters/helpers.js"

export const options = { executionMode: "oneshot", trustProfile: "isolated-app" } as const
export const native = { ...options, executionMode: "session" } as const
export const servers = [
  { name: "scoped", type: "stdio", command: "tool", args: ["arg"], env: { KEY: "explicit" } },
  { name: "remote", type: "http", url: "https://example.invalid/tools", headers: { Header: "value" } },
] as const

interface Trace {
  args: string[]
  keys: string[]
  cwd: string
  values: Record<string, string>
  config?: string
  files: { path: string; content: unknown }[]
  method?: string
  params?: Record<string, unknown>
}

export function fixture(kind = "codex") {
  // System temp paths can themselves have symlinked ancestors on macOS.
  const root = realpathSync(mkdtempSync(join(tmpdir(), "exogent-isolation-")))
  const host = join(root, "host")
  const profileDir = join(root, "profile")
  const cwd = join(root, "workspace")
  const traceFile = join(root, "trace")
  const globals = [".auth", ".codex/auth.json", ".codex/config.toml", ".claude/settings.json", ".claude.json",
    ".config/opencode/opencode.json", ".gemini/antigravity-cli/mcp_config.json", ".cursor/mcp.json"]
  mkdirSync(cwd)
  for (const name of globals) {
    const path = join(host, name)
    mkdirSync(dirname(path), { recursive: true })
    writeFileSync(path, name.endsWith(".toml") ? '[mcp_servers.unrelated]\ncommand = "global"\n'
      : '{"unrelated":"global", "token":"mock-host-credential"}\n')
  }
  const snapshot = () => readdirSync(host, { recursive: true, withFileTypes: true })
    .filter(entry => entry.isFile()).map(entry => join(entry.parentPath, entry.name)).sort()
    .map(path => [path, readFileSync(path)])
  const before = snapshot()
  for (const [key, value] of Object.entries({
    HOME: host, CODEX_HOME: join(host, ".codex"), CLAUDE_CONFIG_DIR: join(host, ".claude"),
    XDG_CONFIG_HOME: join(host, ".config"), XDG_CACHE_HOME: host, XDG_DATA_HOME: host, XDG_STATE_HOME: host,
    OPENAI_API_KEY: "host-key", ANTHROPIC_API_KEY: "host-key", GEMINI_API_KEY: "host-key", GITHUB_TOKEN: "host-token",
    CURSOR_API_KEY: "host-key", GROK_BUILD_API_KEY: "host-key",
    OAUTH_TOKEN: "host-token", SECRET_TOKEN: "host-secret", CLAUDE_CODE_OAUTH_TOKEN: "host-token",
    TEST_ALLOWED: "allowlisted", TEST_REMOVE: "removed", TEST_EXPLICIT: "host",
  })) vi.stubEnv(key, value)
  onTestFinished(() => {
    vi.unstubAllEnvs()
    try {
      expect(snapshot()).toEqual(before)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
  const profile: AdapterProfile = {
    command: process.execPath,
    commandArgs: [fileURLToPath(new URL("./fake-agent.mjs", import.meta.url)), traceFile, kind],
    ...(kind === "custom" && { healthcheckArgs: ["probe"] }),
  }
  // The fixture executable uses only the test's mock file store on every platform.
  const isolation = { profileDir, baseEnvKeys: [], ...(kind === "cursor" && { isolatedKeychain: true as const }) }
  function authenticate() {
    mkdirSync(join(profileDir, "home"), { recursive: true })
    writeFileSync(join(profileDir, "home", ".auth"), "fixture-auth")
  }
  const trace = (): Trace[] => readFileSync(traceFile, "utf8").trim().split("\n").map(line => JSON.parse(line))
  return { host, root, profileDir, traceFile, cwd, profile, isolation, trace, authenticate }
}

export async function submit(session: ExogentSession, schema = false) {
  await session.sendTurn({ ...turn, ...(schema && { outputSchema: { type: "object" } }) })
  for await (const event of session) {
    if (event.type === "error" || event.type === "turn_completed") return event
  }
  throw new Error("No terminal event")
}
