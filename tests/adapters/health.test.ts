import { chmodSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, expect, it, vi } from "vitest"
import { clearCliHelpCache, getBuiltinAdapter, type HealthProbeObservation } from "../../src/adapters/index.js"
import type { SpawnTransport } from "../../src/process/index.js"
import { fake, kinds } from "./helpers.js"

const tempDirs: string[] = []
afterEach(() => {
  clearCliHelpCache()
  vi.unstubAllEnvs()
  while (tempDirs.length) rmSync(tempDirs.pop()!, { recursive: true, force: true })
})

const probes = {
  codex: "login status", claude: "auth status", antigravity: "usage --json", opencode: "auth list",
  cursor: "status", custom: "--version",
}
const version = { stdout: "Example CLI v1.2.3\n" }
const ready = {
  codex: { stderr: "Logged in" }, claude: { stdout: '{"loggedIn":true}' },
  antigravity: { stdout: 'header\n{"status":"OK","response":"Models\\tWeekly remaining\\t72%\\nother"}' },
  opencode: { stdout: "2 credentials" }, cursor: { stdout: "\x1b[32mLogged in\x1b[0m" }, custom: version,
}

function check(kind: keyof typeof probes, response: unknown, models?: string) {
  const PROBES = JSON.stringify({ "--version": version, [probes[kind]]: response, models: { stdout: models } })
  return getBuiltinAdapter(kind).checkHealth({ ...fake, env: { PROBES } })
}

describe("read-only health probes", () => {
  it("exposes unredacted diagnostics only to the opt-in observer", async () => {
    const payload = { loggedIn: false, token: "fixture-sensitive-token", metadata: { enabled: false, count: 0 } }
    const stdout = "banner\r\n{}\r\n" + JSON.stringify(payload)
    const stderr = "\x1b[31mHTTP 401\x1b[0m\r\nBearer fixture-sensitive-secret"
    const PROBES = JSON.stringify({ "--version": { stdout: "v1.2.3\r\n" }, "auth status": { stdout, stderr, code: 3 } })
    const observations: HealthProbeObservation[] = []
    const adapter = getBuiltinAdapter("claude")
    const result = await adapter.checkHealth({ ...fake, env: { PROBES } }, {
      onProbe: probe => observations.push(probe),
    })
    expect(observations).toStrictEqual([
      { phase: "version", exitCode: 0, stopped: false, stdout: "v1.2.3\r\n", stderr: "" },
      { phase: "auth", exitCode: 3, stopped: false, stdout, stderr, payload },
    ])
    expect(result).toStrictEqual({ status: "needs_auth", available: false, message: "Authentication required.", version: "v1.2.3" })
    expect(JSON.stringify(result)).not.toContain("fixture-sensitive")
    expect(await adapter.checkHealth({ ...fake, env: { PROBES } })).toStrictEqual(result)
  })

  it("uses a separate observation object for decisions and reports every OpenCode fallback probe", async () => {
    const PROBES = JSON.stringify({
      "--version": { stdout: 'banner\n{\n  "version": "1.2.3"\n}' }, "auth list": { stdout: "0 credentials" },
      models: { stdout: "local/model\n" },
    })
    const phases: string[] = []
    const result = await getBuiltinAdapter("opencode").checkHealth({ ...fake, env: { PROBES } }, {
      onProbe(probe) {
        phases.push(probe.phase)
        probe.exitCode = 1
        if (probe.payload) probe.payload.error = "HTTP 401"
      },
    })
    expect(phases).toEqual(["version", "auth", "models"])
    expect(result).toStrictEqual({ status: "ready", available: true, version: "1.2.3" })
  })

  it("stops after a failed version probe and keeps malformed payloads out of public errors", async () => {
    const observations: HealthProbeObservation[] = []
    const stdout = '{"token":"sensitive"'
    const PROBES = JSON.stringify({ "--version": { stdout, code: 1, stderr: "sensitive network failure\n" } })
    const result = await getBuiltinAdapter("codex").checkHealth({ ...fake, env: { PROBES } }, {
      onProbe: probe => observations.push(probe),
    })
    expect(observations).toStrictEqual([
      { phase: "version", stopped: false, exitCode: 1, stdout, stderr: "sensitive network failure\n" },
    ])
    expect(result).toMatchObject({ status: "unavailable", available: false })
    expect(JSON.stringify(result)).not.toContain("sensitive")
  })

  it("does not let an interrupted NDJSON row hide a later auth failure", async () => {
    const stdout = '{"loggedIn":true}\n{"progress":"interrupted"\n{"loggedIn":false}'
    const PROBES = JSON.stringify({ "--version": version, "auth status": { stdout } })
    const probes: HealthProbeObservation[] = []
    const result = await getBuiltinAdapter("claude").checkHealth({ ...fake, env: { PROBES } }, {
      onProbe: probe => probes.push(probe),
    })
    expect(result).toMatchObject({ status: "needs_auth", available: false })
    expect(probes.at(-1)).toMatchObject({ phase: "auth", stdout, payload: { loggedIn: false } })
  })

  it.each(kinds)("runs the %s probe and returns a version when ready", async kind => {
    const result = await check(kind, ready[kind])
    expect(result).toMatchObject({ status: "ready", available: true, version: "v1.2.3" })
    if (kind === "antigravity") expect(result.quotaSummary).toBe("Models Weekly remaining 72%")
  })

  it.each(kinds)("does not accept exit 0 when %s reports missing auth", async kind => {
    const response = kind === "claude" ? { stdout: '{"loggedIn":false}' }
      : kind === "antigravity" ? { stdout: '{"status":"ERROR","response":"Please log in"}' }
      : { stderr: "\x1b[31mNot logged in\x1b[0m (sensitive)" }
    const result = await check(kind, response)
    expect(result).toMatchObject({ status: "needs_auth", available: false })
    expect(JSON.stringify(result)).not.toContain("sensitive")
  })

  it.each(kinds)("reports unavailable for a missing %s binary", async kind => {
    const result = await getBuiltinAdapter(kind).checkHealth({ command: "missing-test-executable-exogent" })
    expect(result).toMatchObject({ status: "unavailable", available: false })
  })

  it("checks local OpenCode providers when the credential list is empty (v1 and v2)", async () => {
    for (const authOutput of ["0 credentials", "No authenticated integrations"]) {
      const response = { stdout: authOutput }
      expect(await check("opencode", response, "opencode/free")).toMatchObject({ status: "needs_auth", available: false })
      expect(await check("opencode", response, "local/model")).toMatchObject({ status: "ready", available: true })
    }
    const dir = realpathSync(mkdtempSync(join(tmpdir(), "exogent-health-")))
    tempDirs.push(dir)
    const script = join(dir, "opencode-v2.mjs")
    writeFileSync(script, `
      const args = process.argv.slice(2).join(" ")
      if (args === "--version") process.stdout.write("2.7.0\\n")
      else if (args === "auth list") process.stdout.write("No authenticated integrations\\n")
      else if (args === "models --help") process.stdout.write("GLOBAL FLAGS\\n  --standalone  Private server\\n")
      else if (args === "models --standalone") process.stdout.write("ollama/llama3.2:3b\\n")
      else process.exitCode = 1
    `)
    const result = await getBuiltinAdapter("opencode").checkHealth({ command: process.execPath, commandArgs: [script] })
    expect(result).toEqual({ status: "ready", available: true, version: "2.7.0" })
  })

  it("recognizes CURSOR_API_KEY, GROK_BUILD_API_KEY, and XAI_API_KEY for Cursor without overriding explicit auth rejections", async () => {
    const notLoggedIn = JSON.stringify({ "--version": version, status: { stderr: "Not logged in" } })
    const rejections = [
      { code: 1, stderr: "HTTP 401 Invalid API key" },
      { code: 1, stderr: "API key is invalid" },
      { code: 1, stderr: "Authentication failed: bad key" },
      { code: 1, stderr: "Invalid credentials" },
      { code: 1, stderr: "Token revoked" },
      { code: 1, stderr: "HTTP 403 Forbidden" },
      { code: 1, stderr: "Token has expired" },
      { code: 1, stderr: "Unauthorized" },
    ]
    for (const key of ["CURSOR_API_KEY", "GROK_BUILD_API_KEY", "XAI_API_KEY"] as const) {
      expect(await getBuiltinAdapter("cursor").checkHealth({ ...fake, env: { PROBES: notLoggedIn, [key]: "sk-test" } }))
        .toEqual({ status: "ready", available: true, version: "v1.2.3" })
      for (const failure of rejections) {
        const PROBES = JSON.stringify({ "--version": version, status: failure })
        const result = await getBuiltinAdapter("cursor").checkHealth({ ...fake, env: { PROBES, [key]: "sk-bad" } })
        expect(result.available).toBe(false)
      }
    }
    expect(await getBuiltinAdapter("cursor").checkHealth({ command: "" })).toMatchObject({
      status: "unavailable", available: false,
    })

    // Under spawnTransport, checkHealth must not inspect host PATH to rewrite cursor-agent to agent.
    const dir = realpathSync(mkdtempSync(join(tmpdir(), "exogent-cursor-path-")))
    tempDirs.push(dir)
    const agentBin = join(dir, "agent")
    writeFileSync(agentBin, "#!/bin/sh\necho ok\n")
    if (process.platform !== "win32") chmodSync(agentBin, 0o755)
    vi.stubEnv("PATH", dir)
    const seen: string[] = []
    const transport: SpawnTransport = (spec, launch) => {
      seen.push(spec.command)
      return launch({
        command: process.execPath,
        args: [...fake.commandArgs!, ...(spec.args ?? [])],
        cwd: spec.cwd,
        envOverrides: { PROBES: JSON.stringify({ "--version": version, status: { stdout: "Logged in" } }) },
      })
    }
    const res = await getBuiltinAdapter("cursor").checkHealth({}, { spawnTransport: transport })
    expect(res).toEqual({ status: "ready", available: true, version: "v1.2.3" })
    expect(seen).toEqual(["cursor-agent", "cursor-agent"])
  })

  it("preserves availability failures separately from auth failures", async () => {
    for (const stderr of ["ECONNRESET", "HTTP 429", "Unknown command"]) {
      expect(await check("codex", { code: 1, stderr })).toMatchObject({ status: "unavailable", available: false })
    }
    expect(await check("claude", { code: 1, stderr: "HTTP 401" })).toMatchObject({ status: "needs_auth", available: false })
    expect(await check("antigravity", { stdout: '{"error":"quota exhausted"}' }))
      .toMatchObject({ status: "unavailable", available: false })
  })

  it.each(["HTTP 429", "Usage limit reached", "HTTP 403", '{"status":"unavailable"}'])(
    "does not report ready on exit-zero probe failure %s", async stdout => {
      expect(await check("codex", { stdout })).toMatchObject({ status: "unavailable", available: false })
    },
  )

  it.each(["", "{}", '{"loggedIn":false', '{"loggedIn":"false"}', '{"ok":true,"loggedIn":null}'])(
    "does not infer Claude authentication from malformed or missing evidence %j", async stdout => {
      expect(await check("claude", { stdout })).toMatchObject({ status: "unavailable", available: false })
    },
  )

  it("uses custom health arguments without substituting run templates", async () => {
    const result = await getBuiltinAdapter("custom").checkHealth({
      ...fake, healthcheckArgs: ["probe", "literal"], runArgs: ["{{prompt}}"],
      env: { PROBES: JSON.stringify({ "probe literal": { stdout: '{"ok":true,"quotaSummary":"85%"}' } }) },
    })
    expect(result).toEqual({ status: "ready", available: true, quotaSummary: "85%" })
  })
})
