import { chmodSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, expect, it, vi } from "vitest"
import { parseAntigravityQuotaJson, parseAntigravityQuotaText } from "../../src/adapters/antigravity.js"
import { parseClaudeAuthQuota } from "../../src/adapters/claude.js"
import { parseCodexRateLimits } from "../../src/adapters/codex.js"
import { parseCursorQuotaJson, parseCursorQuotaText } from "../../src/adapters/cursor.js"
import {
  clearCliHelpCache, getBuiltinAdapter, probeQuota, type OneshotCliAdapter,
} from "../../src/adapters/index.js"
import { parseOpenCodeUsageStats } from "../../src/adapters/opencode.js"
import type { SpawnTransport } from "../../src/process/index.js"

const tempDirs: string[] = []
const fixedCheckedAt = "2026-12-31T15:00:00.000Z"

function makeTempDir(): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "exogent-quota-")))
  tempDirs.push(dir)
  return dir
}

function writeExecutable(dir: string, name: string, jsBody: string): string {
  const scriptPath = join(dir, `${name}.mjs`)
  writeFileSync(scriptPath, jsBody)
  if (process.platform === "win32") {
    const cmdPath = join(dir, `${name}.cmd`)
    writeFileSync(cmdPath, `@echo off\r\n"${process.execPath}" "${scriptPath}" %*\r\n`)
    return cmdPath
  }
  const binPath = join(dir, name)
  writeFileSync(binPath, `#!/bin/sh\nexec "${process.execPath}" "${scriptPath}" "$@"\n`)
  chmodSync(binPath, 0o755)
  return binPath
}

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM"
  }
}

async function waitUntilDead(pid: number, timeoutMs = 1000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (!pidAlive(pid)) return true
    await new Promise(resolve => setTimeout(resolve, 15))
  }
  return !pidAlive(pid)
}

afterEach(() => {
  clearCliHelpCache()
  vi.unstubAllEnvs()
  while (tempDirs.length) rmSync(tempDirs.pop()!, { recursive: true, force: true })
})

const AGY_JSON_PAYLOAD = {
  status: "SUCCESS",
  command: {
    name: "usage",
    data: {
      groups: [
        {
          name: "Gemini Models",
          buckets: [
            {
              id: "gemini-weekly",
              name: "Weekly Limit Remaining",
              window: "weekly",
              remaining_fraction: 0.51137966,
              reset_time: "2027-01-01T05:12:35Z",
            },
            {
              id: "gemini-5h",
              name: "Five Hour Limit Remaining",
              window: "5h",
              remaining_fraction: 0.85097945,
              reset_time: "2026-12-31T15:51:42Z",
            },
          ],
        },
        {
          name: "Claude and GPT models",
          buckets: [
            {
              id: "3p-weekly",
              name: "Weekly Limit Remaining",
              window: "weekly",
              remaining_fraction: 0.10525544,
              reset_time: "2027-01-04T13:05:57Z",
            },
            {
              id: "3p-5h",
              name: "Five Hour Limit Remaining",
              window: "5h",
              remaining_fraction: 1,
            },
          ],
        },
      ],
    },
  },
}

const AGY_TEXT_OUTPUT = [
  "\r⠋ Fetching usage...\r⠙ Fetching usage...\rQuota:",
  "Gemini Models          Weekly Limit Remaining     51%   2027-01-01 13:12 CST",
  "Gemini Models          Five Hour Limit Remaining  84%   2026-12-31 23:51 CST",
  "Claude and GPT models  Weekly Limit Remaining     11%   2027-01-04 21:05 CST",
  "Claude and GPT models  Five Hour Limit Remaining  100%  ",
].join("\n")

const CURSOR_JSON_PAYLOAD = {
  status: "ok",
  plan: "Pro+",
  period: "monthly",
  usedPercent: 3.4401337792642144,
  resetsAt: "2027-01-07T18:31:56Z",
  payAsYouGo: { mode: "disabled" },
  partialFailure: null,
}

const CODEX_RPC_RESULT = {
  ordinaryUsageAllowed: false,
  rateLimits: {
    limitId: "codex",
    limitName: null,
    primary: { usedPercent: 100, windowDurationMins: 10080, resetsAt: 1799199578 },
    secondary: null,
    credits: { hasCredits: false, unlimited: false, balance: "0" },
    planType: "pro",
    rateLimitReachedType: "rate_limit_reached",
  },
  rateLimitsByLimitId: {
    codex: {
      limitId: "codex",
      limitName: null,
      primary: { usedPercent: 100, windowDurationMins: 10080, resetsAt: 1799199578 },
      secondary: null,
      credits: { hasCredits: false, unlimited: false, balance: "0" },
      planType: "pro",
      rateLimitReachedType: "rate_limit_reached",
    },
  },
  accountId: "sensitive-account-id-1234",
}

const CLAUDE_AUTH_PAYLOAD = {
  loggedIn: true,
  authMethod: "claude.ai",
  email: "sensitive-user@example.invalid",
  orgId: "sensitive-org-id",
  orgName: "Sensitive Org",
  subscriptionType: "max",
  planTier: "max_5x",
  loginExpiresAt: "2027-01-30T04:10:07.826Z",
}

const OPENCODE_STATS_PAYLOAD = {
  range: { from: 1798128000000, to: 1798729376566 },
  sessions: 1,
  prompts: 1,
  steps: 2,
  tokens: {
    input: 19305,
    output: 104,
    reasoning: 28,
    cache: { read: 3072, write: 0 },
  },
  cost: 0,
  activeDays: 1,
  models: [
    {
      model: { id: "deepseek-v4.1-flash-free", providerID: "opencode", variant: "default" },
      steps: 2,
      tokens: { input: 19305, output: 104, reasoning: 28, cache: { read: 3072, write: 0 } },
      cost: 0,
    },
  ],
}

describe("per-provider quota parsers (#37)", () => {
  it("normalizes Antigravity JSON buckets, exhaustion semantics, and text fallback", () => {
    const parsed = parseAntigravityQuotaJson(AGY_JSON_PAYLOAD, fixedCheckedAt)
    expect(parsed).toEqual({
      adapter: "antigravity",
      status: "ok",
      kind: "quota",
      checkedAt: fixedCheckedAt,
      exhausted: false,
      windows: [
        {
          id: "gemini-weekly",
          group: "Gemini Models",
          label: "Weekly Limit Remaining",
          window: "weekly",
          remainingPercent: 51.1,
          usedPercent: 48.9,
          resetsAt: "2027-01-01T05:12:35Z",
        },
        {
          id: "gemini-5h",
          group: "Gemini Models",
          label: "Five Hour Limit Remaining",
          window: "5h",
          remainingPercent: 85.1,
          usedPercent: 14.9,
          resetsAt: "2026-12-31T15:51:42Z",
        },
        {
          id: "3p-weekly",
          group: "Claude and GPT models",
          label: "Weekly Limit Remaining",
          window: "weekly",
          remainingPercent: 10.5,
          usedPercent: 89.5,
          resetsAt: "2027-01-04T13:05:57Z",
        },
        {
          id: "3p-5h",
          group: "Claude and GPT models",
          label: "Five Hour Limit Remaining",
          window: "5h",
          remainingPercent: 100,
          usedPercent: 0,
        },
      ],
    })

    // Multi-group exhaustion: exhausted only when all groups have an exhausted bucket.
    const partialExhausted = parseAntigravityQuotaJson({
      status: "SUCCESS",
      command: {
        name: "usage",
        data: {
          groups: [
            { name: "Group A", buckets: [{ id: "a", name: "Weekly", remaining_fraction: 0 }] },
            { name: "Group B", buckets: [{ id: "b", name: "Weekly", remaining_fraction: 0.4 }] },
          ],
        },
      },
    }, fixedCheckedAt)
    expect(partialExhausted?.exhausted).toBe(false)

    const fullyExhausted = parseAntigravityQuotaJson({
      status: "SUCCESS",
      command: {
        name: "usage",
        data: {
          groups: [
            { name: "Group A", buckets: [{ id: "a", name: "Weekly", remaining_fraction: -0.2 }] },
            { name: "Group B", buckets: [{ id: "b", name: "Weekly", remaining_fraction: 0 }] },
          ],
        },
      },
    }, fixedCheckedAt)
    expect(fullyExhausted?.exhausted).toBe(true)
    expect(fullyExhausted?.windows[0]?.remainingPercent).toBe(0)
    expect(fullyExhausted?.windows[0]?.usedPercent).toBe(100)

    // Text fallback parses spinner-prefixed real output.
    const parsedText = parseAntigravityQuotaText(AGY_TEXT_OUTPUT, fixedCheckedAt)
    expect(parsedText).toEqual({
      adapter: "antigravity",
      status: "ok",
      kind: "quota",
      checkedAt: fixedCheckedAt,
      exhausted: false,
      windows: [
        {
          id: "gemini-models-weekly",
          group: "Gemini Models",
          label: "Weekly Limit Remaining",
          window: "weekly",
          remainingPercent: 51,
          usedPercent: 49,
          resetsAt: "2027-01-01 13:12 CST",
        },
        {
          id: "gemini-models-5h",
          group: "Gemini Models",
          label: "Five Hour Limit Remaining",
          window: "5h",
          remainingPercent: 84,
          usedPercent: 16,
          resetsAt: "2026-12-31 23:51 CST",
        },
        {
          id: "claude-and-gpt-models-weekly",
          group: "Claude and GPT models",
          label: "Weekly Limit Remaining",
          window: "weekly",
          remainingPercent: 11,
          usedPercent: 89,
          resetsAt: "2027-01-04 21:05 CST",
        },
        {
          id: "claude-and-gpt-models-5h",
          group: "Claude and GPT models",
          label: "Five Hour Limit Remaining",
          window: "5h",
          remainingPercent: 100,
          usedPercent: 0,
        },
      ],
    })

    expect(parseAntigravityQuotaJson({ status: "ERROR", response: "Please log in" }, fixedCheckedAt)).toBeUndefined()
  })

  it("normalizes Cursor/Grok JSON (clamping & credits) and text fallback", () => {
    expect(parseCursorQuotaJson(CURSOR_JSON_PAYLOAD, fixedCheckedAt)).toEqual({
      adapter: "cursor",
      status: "ok",
      kind: "quota",
      checkedAt: fixedCheckedAt,
      plan: "Pro+",
      exhausted: false,
      windows: [
        {
          id: "monthly",
          label: "Monthly limit",
          window: "monthly",
          usedPercent: 3.4,
          remainingPercent: 96.6,
          resetsAt: "2027-01-07T18:31:56Z",
        },
      ],
    })

    // Clamping > 100 and pay-as-you-go enabled credits.
    expect(parseCursorQuotaJson({
      status: "ok",
      plan: "Pro+",
      period: "monthly",
      usedPercent: 112.7,
      payAsYouGo: { mode: "enabled", balance: "25.00" },
    }, fixedCheckedAt)).toEqual({
      adapter: "cursor",
      status: "ok",
      kind: "quota",
      checkedAt: fixedCheckedAt,
      plan: "Pro+",
      exhausted: true,
      windows: [
        {
          id: "monthly",
          label: "Monthly limit",
          window: "monthly",
          usedPercent: 100,
          remainingPercent: 0,
        },
      ],
      credits: { hasCredits: true, unlimited: false, balance: "25.00" },
    })

    // Real grok text output.
    expect(parseCursorQuotaText("Plan: Pro+\nMonthly limit: 3%\nNext reset: January 8, 02:31\n", fixedCheckedAt)).toEqual({
      adapter: "cursor",
      status: "ok",
      kind: "quota",
      checkedAt: fixedCheckedAt,
      plan: "Pro+",
      exhausted: false,
      windows: [
        {
          id: "monthly",
          label: "Monthly limit",
          window: "monthly",
          usedPercent: 3,
          remainingPercent: 97,
          resetsAt: "January 8, 02:31",
        },
      ],
    })
  })

  it("normalizes Codex rate limits, deduplicates limit IDs, and redacts account metadata", () => {
    const parsed = parseCodexRateLimits(CODEX_RPC_RESULT, fixedCheckedAt)
    expect(parsed).toEqual({
      adapter: "codex",
      status: "ok",
      kind: "quota",
      checkedAt: fixedCheckedAt,
      plan: "pro",
      exhausted: true,
      windows: [
        {
          id: "codex-primary",
          group: "codex",
          label: "Weekly limit",
          window: "weekly",
          usedPercent: 100,
          remainingPercent: 0,
          resetsAt: "2027-01-06T01:39:38.000Z",
        },
      ],
      credits: { hasCredits: false, unlimited: false, balance: "0" },
    })
    expect(JSON.stringify(parsed)).not.toContain("sensitive-account-id")

    // Multi-limit + primary & secondary windows.
    const multi = parseCodexRateLimits({
      ordinaryUsageAllowed: true,
      rateLimits: {
        limitId: "codex",
        primary: { usedPercent: 25, windowDurationMins: 300, resetsAt: 1799000000 },
        secondary: { usedPercent: 60.45, windowDurationMins: 10080, resetsAt: 1799199578 },
        planType: "plus",
      },
      rateLimitsByLimitId: {
        codex: {
          limitId: "codex",
          primary: { usedPercent: 25, windowDurationMins: 300, resetsAt: 1799000000 },
        },
        codex_spark: {
          limitId: "codex_spark",
          limitName: "Spark Models",
          primary: { usedPercent: 100, windowDurationMins: 1440, resetsAt: 1799050000 },
        },
      },
    }, fixedCheckedAt)
    expect(multi.status).toBe("ok")
    expect(multi.exhausted).toBe(false)
    expect(multi.windows).toEqual([
      {
        id: "codex-primary",
        group: "codex",
        label: "5-hour limit",
        window: "5h",
        usedPercent: 25,
        remainingPercent: 75,
        resetsAt: "2027-01-03T18:13:20.000Z",
      },
      {
        id: "codex-secondary",
        group: "codex",
        label: "Weekly limit",
        window: "weekly",
        usedPercent: 60.5,
        remainingPercent: 39.5,
        resetsAt: "2027-01-06T01:39:38.000Z",
      },
      {
        id: "codex-spark-primary",
        group: "Spark Models",
        label: "Daily limit",
        window: "daily",
        usedPercent: 100,
        remainingPercent: 0,
        resetsAt: "2027-01-04T08:06:40.000Z",
      },
    ])

    // Null rateLimits -> unsupported.
    expect(parseCodexRateLimits({ rateLimits: null, rateLimitsByLimitId: {} }, fixedCheckedAt)).toMatchObject({
      adapter: "codex",
      status: "unsupported",
      kind: "unsupported",
      windows: [],
    })
  })

  it("normalizes Claude auth status honestly as plan_only without leaking PII", () => {
    const parsed = parseClaudeAuthQuota(CLAUDE_AUTH_PAYLOAD, fixedCheckedAt)
    expect(parsed).toEqual({
      adapter: "claude",
      status: "ok",
      kind: "plan_only",
      checkedAt: fixedCheckedAt,
      plan: "max_5x",
      windows: [],
      note: "Claude CLI exposes subscription tier only; live usage percentage is unavailable via CLI.",
    })
    expect(JSON.stringify(parsed)).not.toContain("sensitive")

    expect(parseClaudeAuthQuota({ loggedIn: true, subscriptionType: "pro" }, fixedCheckedAt)?.plan).toBe("pro")
    expect(parseClaudeAuthQuota({ loggedIn: false }, fixedCheckedAt)).toEqual({
      adapter: "claude",
      status: "needs_auth",
      kind: "plan_only",
      checkedAt: fixedCheckedAt,
      windows: [],
      error: "Authentication required.",
    })
    expect(parseClaudeAuthQuota({}, fixedCheckedAt)).toBeUndefined()
  })

  it("normalizes OpenCode usage statistics including zero values", () => {
    const parsed = parseOpenCodeUsageStats(OPENCODE_STATS_PAYLOAD, 7, fixedCheckedAt)
    expect(parsed).toEqual({
      adapter: "opencode",
      status: "ok",
      kind: "usage_stats",
      checkedAt: fixedCheckedAt,
      windows: [],
      usageStats: {
        periodDays: 7,
        from: "2026-12-24T16:00:00.000Z",
        to: "2026-12-31T15:02:56.566Z",
        sessions: 1,
        prompts: 1,
        steps: 2,
        activeDays: 1,
        costUsd: 0,
        tokens: {
          input: 19305,
          output: 104,
          reasoning: 28,
          cacheRead: 3072,
          cacheWrite: 0,
          total: 22509,
        },
        models: [
          {
            id: "deepseek-v4.1-flash-free",
            provider: "opencode",
            variant: "default",
            steps: 2,
            costUsd: 0,
            tokens: {
              input: 19305,
              output: 104,
              reasoning: 28,
              cacheRead: 3072,
              cacheWrite: 0,
              total: 22509,
            },
          },
        ],
      },
    })

    // Zero activity is still valid usage_stats.
    const empty = parseOpenCodeUsageStats({ sessions: 0, prompts: 0, steps: 0, cost: 0, models: [] }, 7, fixedCheckedAt)
    expect(empty?.status).toBe("ok")
    expect(empty?.usageStats).toEqual({ periodDays: 7, sessions: 0, prompts: 0, steps: 0, costUsd: 0, models: [] })
    expect(parseOpenCodeUsageStats({ unrelated: true }, 7, fixedCheckedAt)).toBeUndefined()
  })
})

describe("hermetic subprocess probeQuota flows (#37)", () => {
  it("probes Antigravity JSON, legacy text fallback, unsupported subcommand, and auth failure", async () => {
    const dir = makeTempDir()
    const modernAgy = join(dir, "agy-modern.mjs")
    writeFileSync(modernAgy, `
      const args = process.argv.slice(2).join(" ")
      if (args === "usage --help") {
        process.stdout.write("Usage: agy usage [flags]\\n  --json  Output as JSON\\n")
      } else if (args === "usage --json") {
        process.stdout.write(${JSON.stringify(JSON.stringify(AGY_JSON_PAYLOAD))} + "\\n")
      } else {
        process.exitCode = 1
      }
    `)
    const modern = await probeQuota("antigravity", { command: process.execPath, commandArgs: [modernAgy] })
    expect(modern.status).toBe("ok")
    expect(modern.kind).toBe("quota")
    expect(modern.windows).toHaveLength(4)
    expect(modern.windows[0]?.remainingPercent).toBe(51.1)

    const legacyAgy = join(dir, "agy-legacy.mjs")
    writeFileSync(legacyAgy, `
      const args = process.argv.slice(2).join(" ")
      if (args === "usage --help") {
        process.stdout.write("Usage: agy usage\\nShow account quota usage\\n")
      } else if (args === "usage") {
        process.stdout.write(${JSON.stringify(AGY_TEXT_OUTPUT)} + "\\n")
      } else {
        process.exitCode = 1
      }
    `)
    const legacy = await probeQuota("antigravity", { command: process.execPath, commandArgs: [legacyAgy] })
    expect(legacy.status).toBe("ok")
    expect(legacy.windows).toHaveLength(4)
    expect(legacy.windows[1]?.remainingPercent).toBe(84)

    const ancientAgy = join(dir, "agy-ancient.mjs")
    writeFileSync(ancientAgy, `
      process.stderr.write("Error: unknown command \\"usage\\"\\n")
      process.exitCode = 1
    `)
    const ancient = await probeQuota("antigravity", { command: process.execPath, commandArgs: [ancientAgy] })
    expect(ancient).toMatchObject({ adapter: "antigravity", status: "unsupported", kind: "unsupported", windows: [] })

    const authFailAgy = join(dir, "agy-auth.mjs")
    writeFileSync(authFailAgy, `
      const args = process.argv.slice(2).join(" ")
      if (args === "usage --help") process.stdout.write("Usage: agy usage\\n  --json\\n")
      else process.stdout.write('{"status":"ERROR","response":"Please log in (secret-token-xyz)"}\\n')
    `)
    const authFail = await probeQuota("antigravity", { command: process.execPath, commandArgs: [authFailAgy] })
    expect(authFail).toMatchObject({ adapter: "antigravity", status: "needs_auth", kind: "quota", windows: [] })
    expect(JSON.stringify(authFail)).not.toContain("secret-token-xyz")
  })

  it("probes Cursor/Grok on isolated PATH, falls back to text, rejects legacy cursor-agent cleanly, and respects spawnTransport", async () => {
    const grokOnlyDir = makeTempDir()
    writeExecutable(grokOnlyDir, "grok", `
      const args = process.argv.slice(2).join(" ")
      if (args === "usage --help") {
        process.stdout.write("Usage: grok usage [OPTIONS]\\nOptions:\\n  --json  Print the plan's usage limit as JSON\\n")
      } else if (args === "usage --json") {
        process.stdout.write(${JSON.stringify(JSON.stringify(CURSOR_JSON_PAYLOAD))} + "\\n")
      } else {
        process.exitCode = 1
      }
    `)

    const grokRes = await probeQuota("cursor", {}, { probeEnv: { PATH: grokOnlyDir } })
    expect(grokRes).toMatchObject({
      adapter: "cursor",
      status: "ok",
      kind: "quota",
      plan: "Pro+",
      exhausted: false,
      windows: [{ id: "monthly", label: "Monthly limit", window: "monthly", usedPercent: 3.4, remainingPercent: 96.6 }],
    })

    // Legacy cursor-agent printing top-level help for `usage --help` -> unsupported.
    const legacyDir = makeTempDir()
    writeExecutable(legacyDir, "cursor-agent", `
      process.stdout.write("Usage: cursor-agent [options]\\n  --output-format <fmt>\\n  --workspace <dir>\\n  --sandbox <mode>\\n")
    `)
    const legacyRes = await probeQuota("cursor", {}, { probeEnv: { PATH: legacyDir } })
    expect(legacyRes).toMatchObject({ adapter: "cursor", status: "unsupported", kind: "unsupported", windows: [] })

    // Cursor usage without --json -> text fallback.
    const textDir = makeTempDir()
    const textScript = join(textDir, "grok-text.mjs")
    writeFileSync(textScript, `
      const args = process.argv.slice(2).join(" ")
      if (args === "usage --help") process.stdout.write("Usage: grok usage\\nPrint plan usage limit\\n")
      else if (args === "usage") process.stdout.write("Plan: Pro+\\nMonthly limit: 3%\\nNext reset: January 8, 02:31\\n")
      else process.exitCode = 1
    `)
    const textRes = await probeQuota("cursor", { command: process.execPath, commandArgs: [textScript] })
    expect(textRes).toMatchObject({
      adapter: "cursor",
      status: "ok",
      kind: "quota",
      plan: "Pro+",
      windows: [{ id: "monthly", usedPercent: 3, remainingPercent: 97, resetsAt: "January 8, 02:31" }],
    })

    // Under spawnTransport, host PATH must NOT rewrite cursor-agent to grok.
    vi.stubEnv("PATH", grokOnlyDir)
    const seenCommands: string[] = []
    const transportScript = join(textDir, "transport-cursor.mjs")
    writeFileSync(transportScript, `
      process.stdout.write(${JSON.stringify(JSON.stringify(CURSOR_JSON_PAYLOAD))} + "\\n")
    `)
    const transport: SpawnTransport = (spec, launch) => {
      seenCommands.push(spec.command)
      return launch({
        command: process.execPath,
        args: [transportScript, ...(spec.args ?? [])],
        cwd: spec.cwd,
      })
    }
    const transportRes = await probeQuota("cursor", {}, { spawnTransport: transport })
    expect(transportRes.status).toBe("ok")
    expect(seenCommands).toEqual(["cursor-agent"])
  })

  it("probes Codex via short-lived app-server JSON-RPC and tears down the entire process group (including grandchildren)", async () => {
    const dir = makeTempDir()
    const pidFile = join(dir, "pids.json")
    const fakeCodex = join(dir, "fake-codex.mjs")
    writeFileSync(fakeCodex, `
      import { spawn } from "node:child_process"
      import { writeFileSync } from "node:fs"
      import { createInterface } from "node:readline"

      const scenario = process.env.CODEX_SCENARIO || "ok"
      if (scenario === "no-subcommand") {
        process.stderr.write("error: unrecognized subcommand 'app-server'\\n")
        process.exit(2)
      }

      let grandchildPid = null
      if (scenario === "ok" || scenario === "hang") {
        // Spawn a stubborn grandchild that ignores SIGTERM to prove process-group teardown kills it.
        const child = spawn(process.execPath, ["-e", "process.on('SIGTERM', () => {}); setInterval(() => {}, 1000)"], {
          stdio: "ignore",
        })
        grandchildPid = child.pid
        writeFileSync(${JSON.stringify(pidFile)}, JSON.stringify({ serverPid: process.pid, grandchildPid }))
      }

      const rl = createInterface({ input: process.stdin, crlfDelay: Infinity })
      rl.on("line", line => {
        if (scenario === "hang") return
        const msg = JSON.parse(line)
        if (msg.method === "initialize") {
          // Send a notification and an unsolicited server request to test protocol resilience.
          process.stdout.write(JSON.stringify({ method: "account/status", params: {} }) + "\\n")
          process.stdout.write(JSON.stringify({ id: "srv-1", method: "unknown/ping", params: {} }) + "\\n")
          process.stdout.write(JSON.stringify({ id: msg.id, result: { userAgent: "fake-codex" } }) + "\\n")
        } else if (msg.method === "account/rateLimits/read") {
          if (scenario === "unsupported-method") {
            process.stdout.write(JSON.stringify({ id: msg.id, error: { code: -32601, message: "Method not found" } }) + "\\n")
          } else if (scenario === "unauthorized") {
            process.stdout.write(JSON.stringify({ id: msg.id, error: { codexErrorInfo: "unauthorized", message: "token-leak" } }) + "\\n")
          } else {
            process.stdout.write(JSON.stringify({ id: msg.id, result: ${JSON.stringify(CODEX_RPC_RESULT)} }) + "\\n")
          }
        }
      })
    `)

    const ok = await probeQuota("codex", { command: process.execPath, commandArgs: [fakeCodex] })
    expect(ok).toMatchObject({
      adapter: "codex",
      status: "ok",
      kind: "quota",
      plan: "pro",
      exhausted: true,
      credits: { hasCredits: false, unlimited: false, balance: "0" },
      windows: [{ id: "codex-primary", window: "weekly", usedPercent: 100, remainingPercent: 0 }],
    })
    const pids = JSON.parse(readFileSync(pidFile, "utf8")) as { serverPid: number; grandchildPid: number }
    expect(await waitUntilDead(pids.serverPid)).toBe(true)
    if (process.platform !== "win32") expect(await waitUntilDead(pids.grandchildPid)).toBe(true)

    // Method not found -> unsupported.
    const unsupportedMethod = await probeQuota("codex", {
      command: process.execPath, commandArgs: [fakeCodex], env: { CODEX_SCENARIO: "unsupported-method" },
    })
    expect(unsupportedMethod).toMatchObject({ adapter: "codex", status: "unsupported", kind: "unsupported", windows: [] })

    // Unauthorized RPC error -> needs_auth (redacted).
    const unauth = await probeQuota("codex", {
      command: process.execPath, commandArgs: [fakeCodex], env: { CODEX_SCENARIO: "unauthorized" },
    })
    expect(unauth).toMatchObject({ adapter: "codex", status: "needs_auth", kind: "quota", error: "Authentication required." })
    expect(JSON.stringify(unauth)).not.toContain("token-leak")

    // Missing app-server subcommand -> unsupported.
    const noSub = await probeQuota("codex", {
      command: process.execPath, commandArgs: [fakeCodex], env: { CODEX_SCENARIO: "no-subcommand" },
    })
    expect(noSub).toMatchObject({ adapter: "codex", status: "unsupported", kind: "unsupported", windows: [] })

    // Timeout tears down hanging server and stubborn grandchild.
    const timedOut = await probeQuota(
      "codex",
      { command: process.execPath, commandArgs: [fakeCodex], env: { CODEX_SCENARIO: "hang" } },
      { timeoutMs: 120 },
    )
    expect(timedOut).toMatchObject({
      adapter: "codex", status: "unavailable", kind: "quota", error: "Quota probe timed out.",
    })
    const hangPids = JSON.parse(readFileSync(pidFile, "utf8")) as { serverPid: number; grandchildPid: number }
    expect(await waitUntilDead(hangPids.serverPid)).toBe(true)
    if (process.platform !== "win32") expect(await waitUntilDead(hangPids.grandchildPid)).toBe(true)

    // Mid-flight AbortSignal cancels cleanly and tears down server.
    const controller = new AbortController()
    setTimeout(() => controller.abort(), 80)
    const cancelled = await probeQuota(
      "codex",
      { command: process.execPath, commandArgs: [fakeCodex], env: { CODEX_SCENARIO: "hang" } },
      { timeoutMs: 5000, signal: controller.signal },
    )
    expect(cancelled).toMatchObject({
      adapter: "codex", status: "error", kind: "quota", error: "Quota probe cancelled.",
    })
    const cancelPids = JSON.parse(readFileSync(pidFile, "utf8")) as { serverPid: number; grandchildPid: number }
    expect(await waitUntilDead(cancelPids.serverPid)).toBe(true)
    if (process.platform !== "win32") expect(await waitUntilDead(cancelPids.grandchildPid)).toBe(true)
  })

  it("probes Claude auth status, OpenCode stats (including --days and isolated --standalone), and Custom unsupported", async () => {
    const dir = makeTempDir()
    const fakeClaude = join(dir, "fake-claude.mjs")
    writeFileSync(fakeClaude, `
      const mode = process.env.CLAUDE_MODE || "ok"
      if (mode === "ok") process.stdout.write(${JSON.stringify(JSON.stringify(CLAUDE_AUTH_PAYLOAD))} + "\\n")
      else if (mode === "logged-out") {
        process.stdout.write(JSON.stringify({ loggedIn: false }) + "\\n")
        process.exitCode = 1
      } else {
        process.stdout.write("{}\\n")
      }
    `)
    const claudeOk = await probeQuota("claude", { command: process.execPath, commandArgs: [fakeClaude] })
    expect(claudeOk).toMatchObject({
      adapter: "claude",
      status: "ok",
      kind: "plan_only",
      plan: "max_5x",
      windows: [],
    })
    expect(JSON.stringify(claudeOk)).not.toContain("sensitive-user")

    const claudeLoggedOut = await probeQuota("claude", {
      command: process.execPath, commandArgs: [fakeClaude], env: { CLAUDE_MODE: "logged-out" },
    })
    expect(claudeLoggedOut).toMatchObject({ adapter: "claude", status: "needs_auth", kind: "plan_only" })

    const claudeMalformed = await probeQuota("claude", {
      command: process.execPath, commandArgs: [fakeClaude], env: { CLAUDE_MODE: "malformed" },
    })
    expect(claudeMalformed).toMatchObject({
      adapter: "claude", status: "error", kind: "plan_only", error: "Invalid executor response.",
    })

    // OpenCode: supports --days, --json, and passes --standalone under isolation without leaking host env.
    vi.stubEnv("OPENAI_API_KEY", "host-secret-openai-key")
    const fakeOpenCode = join(dir, "fake-opencode.mjs")
    writeFileSync(fakeOpenCode, `
      const args = process.argv.slice(2).join(" ")
      const mode = process.env.OC_MODE || "ok"
      if (args === "stats --help") {
        if (mode === "no-json") process.stdout.write("USAGE\\n  opencode stats [flags]\\n  --days integer\\n")
        else if (mode === "no-stats") { process.stderr.write("unknown command 'stats'\\n"); process.exit(1) }
        else process.stdout.write("USAGE\\n  opencode stats [flags]\\n  --days integer\\n  --json\\n  --standalone\\n")
      } else if (args === "stats --days 14 --json") {
        process.stdout.write(${JSON.stringify(JSON.stringify(OPENCODE_STATS_PAYLOAD))} + "\\n")
      } else if (args === "stats --days 7 --json --standalone") {
        if (process.env.OPENAI_API_KEY) { process.stderr.write("LEAKED"); process.exit(1) }
        process.stdout.write(${JSON.stringify(JSON.stringify(OPENCODE_STATS_PAYLOAD))} + "\\n")
      } else {
        process.exitCode = 1
      }
    `)
    const ocCustomDays = await probeQuota(
      "opencode",
      { command: process.execPath, commandArgs: [fakeOpenCode] },
      { days: 14 },
    )
    expect(ocCustomDays).toMatchObject({
      adapter: "opencode",
      status: "ok",
      kind: "usage_stats",
      windows: [],
      usageStats: { periodDays: 14, sessions: 1, costUsd: 0 },
    })

    const ocIsolated = await probeQuota(
      "opencode",
      { command: process.execPath, commandArgs: [fakeOpenCode] },
      { isolation: { profileDir: join(dir, "oc-iso"), baseEnvKeys: [] } },
    )
    expect(ocIsolated.status).toBe("ok")
    expect(ocIsolated.kind).toBe("usage_stats")

    const ocNoJsonScript = join(dir, "fake-opencode-no-json.mjs")
    writeFileSync(ocNoJsonScript, `process.stdout.write("USAGE\\n  opencode stats [flags]\\n  --days integer\\n")`)
    const ocNoJson = await probeQuota(
      "opencode",
      { command: process.execPath, commandArgs: [ocNoJsonScript] },
    )
    expect(ocNoJson).toMatchObject({ adapter: "opencode", status: "unsupported", kind: "unsupported", windows: [] })

    const ocNoStatsScript = join(dir, "fake-opencode-no-stats.mjs")
    writeFileSync(ocNoStatsScript, `process.stderr.write("unknown command 'stats'\\n"); process.exit(1)`)
    const ocNoStats = await probeQuota(
      "opencode",
      { command: process.execPath, commandArgs: [ocNoStatsScript] },
    )
    expect(ocNoStats).toMatchObject({ adapter: "opencode", status: "unsupported", kind: "unsupported", windows: [] })

    // Custom adapter returns unsupported cleanly without spawning.
    expect(await probeQuota("custom", { command: "missing-cli" })).toMatchObject({
      adapter: "custom", status: "unsupported", kind: "unsupported", windows: [],
    })
  })

  it("handles missing binaries, empty commands, timeouts, pre-aborted signals, and invalid options cleanly", async () => {
    for (const kind of ["antigravity", "cursor", "codex", "claude", "opencode"] as const) {
      expect(await probeQuota(kind, { command: "missing-exogent-quota-binary" })).toMatchObject({
        adapter: kind, status: "unavailable", windows: [], error: "CLI unavailable.",
      })
      expect(await probeQuota(kind, { command: "" })).toMatchObject({
        adapter: kind, status: "unavailable", windows: [], error: "CLI unavailable.",
      })
    }

    const dir = makeTempDir()
    const hangScript = join(dir, "hang.mjs")
    writeFileSync(hangScript, "setInterval(() => {}, 1000)")
    const timedOut = await probeQuota(
      "claude",
      { command: process.execPath, commandArgs: [hangScript] },
      { timeoutMs: 80 },
    )
    expect(timedOut).toMatchObject({
      adapter: "claude", status: "unavailable", kind: "plan_only", error: "Quota probe timed out.",
    })

    const aborted = new AbortController()
    aborted.abort()
    expect(await probeQuota(
      "claude",
      { command: process.execPath, commandArgs: [hangScript] },
      { signal: aborted.signal },
    )).toMatchObject({
      adapter: "claude", status: "error", kind: "plan_only", error: "Quota probe cancelled.",
    })

    // Custom OneshotCliAdapter without probeQuota degrades cleanly to unsupported.
    const minimalAdapter: OneshotCliAdapter = {
      kind: "minimal",
      command: "minimal",
      capabilities: getBuiltinAdapter("custom").capabilities,
      buildInvocation: () => ({ args: [] }),
      checkHealth: async () => ({ status: "ready", available: true }),
    }
    expect(await probeQuota(minimalAdapter)).toMatchObject({
      adapter: "minimal", status: "unsupported", kind: "unsupported", windows: [],
    })

    // Invalid options throw RangeError.
    await expect(probeQuota("codex", {}, { timeoutMs: -1 })).rejects.toThrow(RangeError)
    await expect(probeQuota("opencode", {}, { days: -5 })).rejects.toThrow(RangeError)
    await expect(probeQuota("unknown-provider")).rejects.toThrow(RangeError)
  })
})
