import { describe, expect, it } from "vitest"
import { getBuiltinAdapter } from "../../src/adapters/index.js"
import { fake, kinds } from "./helpers.js"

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

  it("checks local OpenCode providers when the credential list is empty", async () => {
    const response = { stdout: "0 credentials" }
    expect(await check("opencode", response, "opencode/free")).toMatchObject({ status: "needs_auth", available: false })
    expect(await check("opencode", response, "local/model")).toMatchObject({ status: "ready", available: true })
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
