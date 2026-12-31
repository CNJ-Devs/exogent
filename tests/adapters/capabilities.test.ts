import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { delimiter, join } from "node:path"
import { afterEach, describe, expect, it, vi } from "vitest"
import { claudeStreamArgs } from "../../src/adapters/claude.js"
import {
  antigravityAdapter, claudeAdapter, clearCliHelpCache, createOneshotSession, cursorAdapter,
  opencodeAdapter, type InvocationContext,
} from "../../src/adapters/index.js"
import { UnsupportedCapabilityError } from "../../src/core/index.js"
import type { SpawnTransport } from "../../src/process/index.js"
import { createSession } from "../../src/session/index.js"
import { fake } from "./helpers.js"

const tempDirs: string[] = []

function makeTempDir(): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "exogent-caps-")))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  clearCliHelpCache()
  vi.unstubAllEnvs()
  while (tempDirs.length) rmSync(tempDirs.pop()!, { recursive: true, force: true })
})

function ctx(overrides: Partial<InvocationContext> = {}): InvocationContext {
  return {
    profile: {},
    cwd: "/workspace",
    turn: { turnId: "t1", prompt: "fix tests" },
    sessionId: undefined,
    model: undefined,
    effort: undefined,
    ephemeral: false,
    sandbox: "workspace-write",
    isolated: false,
    mcpServers: [],
    writeJson: () => "/tmp/mock.json",
    skipCliProbe: true,
    ...overrides,
  }
}

const agyModernHelp = `
Usage of agy:
  --effort   Reasoning effort (none|low|medium|high|xhigh|max)
  --mode     Set the agent execution mode (accept-edits, auto, plan)
  --model    Model for the current CLI session
  --sandbox  Run in a sandbox with terminal restrictions enabled
`

const agyLegacyHelp = `
Usage of agy:
  --effort   Reasoning effort (none|low|medium|high|xhigh|max)
  --mode     Set the agent execution mode (accept-edits, auto, plan)
  --model    Model for the current CLI session
`

const claudeModernHelp = `
Options:
  --output-format <format>   Output format
  --permission-mode <mode>   Permission mode to use for the session
                             (choices: "acceptEdits", "auto",
                             "bypassPermissions", "manual",
                             "dontAsk", "plan")
  --plugin-dir <paths...>    Load plugins from directories
`

const claudeLegacyHelp = `
Options:
  --output-format <format>   Output format
  --permission-mode <mode>   Permission mode to use for the session
                             (choices: "acceptEdits", "bypassPermissions",
                             "default", "dontAsk", "plan")
  --plugin-dir <paths...>    Load plugins from directories
`

const cursorModernHelp = `
Options:
  --output-format <format>   Output format
  --mode <mode>              Start in execution mode (choices: "plan", "ask")
  -f, --force                Force allow commands unless explicitly denied
  --yolo                     Alias for --force
  --sandbox <mode>           Enable or disable sandbox (choices: "enabled", "disabled")
  --trust                    Trust the current workspace without prompting
  --workspace <path>         Workspace directory
`

const cursorLegacyHelp = `
Options:
  --output-format <format>   Output format
  --mode <mode>              Start in execution mode (choices: "plan", "ask")
  --sandbox <mode>           Enable or disable sandbox (choices: "enabled", "disabled")
  --workspace <path>         Workspace directory
`

const opencodeV1Help = `
opencode run [message..]
Options:
  --format     Output format (default, json)
  --agent      Agent to use
  --session    Session ID
  --model, -m  Model to use
  --variant    Reasoning variant
`

const opencodeV2Help = `
USAGE
  opencode run [flags] [<message...>]

FLAGS
  --session, -s string   Session ID
  --model, -m string     Model to use in the format provider/model#variant
  --agent string         Agent to use
  --format choice        Output format (choices: default, json)
  --auto                 Auto-approve permissions that are not explicitly denied

GLOBAL FLAGS
  --standalone           Run with a private server instead of the background service
  --server string        Connect to a server URL instead of the background service
`

describe("per-provider headless permissions and multi-version capability probing (#29)", () => {
  describe("Antigravity", () => {
    it("maps read-only, workspace-write, and danger-full-access with --sandbox probing", () => {
      const wsModern = antigravityAdapter.buildInvocation(ctx({ sandbox: "workspace-write", cliHelp: agyModernHelp }))
      expect(wsModern.args).toEqual(["chat", "--mode", "auto", "--output-format", "stream-json", "--sandbox", "--print=fix tests"])

      const wsUnprobed = antigravityAdapter.buildInvocation(ctx({ sandbox: "workspace-write" }))
      expect(wsUnprobed.args).toContain("--mode")
      expect(wsUnprobed.args[wsUnprobed.args.indexOf("--mode") + 1]).toBe("auto")
      expect(wsUnprobed.args).toContain("--sandbox")

      expect(() => antigravityAdapter.buildInvocation(ctx({
        sandbox: "workspace-write", cliHelp: agyLegacyHelp,
      }))).toThrow(UnsupportedCapabilityError)
      expect(() => antigravityAdapter.buildInvocation(ctx({
        sandbox: "workspace-write", cliHelp: agyLegacyHelp,
      }))).toThrow(/does not support --sandbox/i)

      const danger = antigravityAdapter.buildInvocation(ctx({ sandbox: "danger-full-access", cliHelp: agyLegacyHelp }))
      expect(danger.args).toEqual(["chat", "--mode", "auto", "--output-format", "stream-json", "--print=fix tests"])
      expect(danger.args).not.toContain("--sandbox")

      const ro = antigravityAdapter.buildInvocation(ctx({ sandbox: "read-only", cliHelp: agyLegacyHelp }))
      expect(ro.args).toEqual(["chat", "--mode", "plan", "--output-format", "stream-json", "--print=fix tests"])
      expect(ro.args).not.toContain("--sandbox")

      const dedup = antigravityAdapter.buildInvocation(ctx({
        sandbox: "workspace-write", cliHelp: agyModernHelp, profile: { extraArgs: ["--sandbox", "--sandbox"] },
      }))
      expect(dedup.args.filter(arg => arg === "--sandbox")).toHaveLength(1)
    })

    it("omits --effort when model suffix matches and rejects conflicting effort tiers", () => {
      const matching = antigravityAdapter.buildInvocation(ctx({
        model: "gemini-4-neon-high", effort: "HIGH",
        profile: { extraArgs: ["--effort=low", "--", "--effort=literal"] },
      }))
      const before = matching.args.slice(0, matching.args.indexOf("--"))
      expect(before).toContain("--model")
      expect(before).toContain("gemini-4-neon-high")
      expect(before).not.toContain("--effort")
      expect(before.some(a => a.startsWith("--effort="))).toBe(false)
      expect(matching.args.slice(matching.args.indexOf("--"))).toEqual(["--", "--effort=literal"])

      expect(() => antigravityAdapter.buildInvocation(ctx({
        model: "gemini-4-neon-high", effort: "max",
      }))).toThrow(UnsupportedCapabilityError)
      expect(() => antigravityAdapter.buildInvocation(ctx({
        model: "gemini-4-neon-high", effort: "max",
      }))).toThrow(/conflicts with Antigravity model gemini-4-neon-high/i)

      const untiered = antigravityAdapter.buildInvocation(ctx({
        model: "gemini-pro-orchestrator-neon", effort: "high",
      }))
      expect(untiered.args).toContain("--effort")
      expect(untiered.args[untiered.args.indexOf("--effort") + 1]).toBe("high")
    })
  })

  describe("Claude Code", () => {
    it("uses --permission-mode auto when supported or unprobed and fails fast on older CLIs lacking auto", () => {
      const modern = claudeAdapter.buildInvocation(ctx({ sandbox: "workspace-write", cliHelp: claudeModernHelp }))
      expect(modern.args[modern.args.indexOf("--permission-mode") + 1]).toBe("auto")

      const unprobed = claudeAdapter.buildInvocation(ctx({ sandbox: "workspace-write" }))
      expect(unprobed.args[unprobed.args.indexOf("--permission-mode") + 1]).toBe("auto")

      expect(() => claudeAdapter.buildInvocation(ctx({
        sandbox: "workspace-write", cliHelp: claudeLegacyHelp,
      }))).toThrow(UnsupportedCapabilityError)
      expect(() => claudeAdapter.buildInvocation(ctx({
        sandbox: "workspace-write", cliHelp: claudeLegacyHelp,
      }))).toThrow(/does not support --permission-mode auto/i)

      const ro = claudeAdapter.buildInvocation(ctx({ sandbox: "read-only", cliHelp: claudeLegacyHelp }))
      expect(ro.args[ro.args.indexOf("--permission-mode") + 1]).toBe("plan")

      const danger = claudeAdapter.buildInvocation(ctx({ sandbox: "danger-full-access", cliHelp: claudeLegacyHelp }))
      expect(danger.args[danger.args.indexOf("--permission-mode") + 1]).toBe("bypassPermissions")
    })

    it("keeps interactive stream-json mode on acceptEdits with stdio permission prompts", () => {
      const streamArgs = claudeStreamArgs({
        profile: {}, cwd: "/workspace", sandbox: "workspace-write",
        options: { executionMode: "session", trustProfile: "host-workspace" },
      }, [])
      expect(streamArgs).toContain("--permission-prompt-tool")
      expect(streamArgs[streamArgs.indexOf("--permission-mode") + 1]).toBe("acceptEdits")
    })
  })

  describe("Cursor / Grok Build", () => {
    it("maps headless permissions, deduplicates force/yolo/trust, and strips force in read-only", () => {
      const ws = cursorAdapter.buildInvocation(ctx({
        sandbox: "workspace-write", cliHelp: cursorModernHelp,
        profile: { extraArgs: ["-f", "--yolo", "--trust", "--", "--force"] },
      }))
      const wsBefore = ws.args.slice(0, ws.args.indexOf("--"))
      expect(wsBefore).toContain("--sandbox")
      expect(wsBefore[wsBefore.indexOf("--sandbox") + 1]).toBe("enabled")
      expect(wsBefore.filter(arg => arg === "--force" || arg === "-f" || arg === "--yolo")).toEqual(["--force"])
      expect(wsBefore.filter(arg => arg === "--trust")).toEqual(["--trust"])

      const danger = cursorAdapter.buildInvocation(ctx({ sandbox: "danger-full-access", cliHelp: cursorModernHelp }))
      expect(danger.args[danger.args.indexOf("--sandbox") + 1]).toBe("disabled")
      expect(danger.args).toContain("--force")
      expect(danger.args).toContain("--trust")

      const ro = cursorAdapter.buildInvocation(ctx({
        sandbox: "read-only", cliHelp: cursorModernHelp,
        profile: { extraArgs: ["-f", "--force", "--yolo", "--", "--force"] },
      }))
      const roBefore = ro.args.slice(0, ro.args.indexOf("--"))
      expect(roBefore).toContain("--mode")
      expect(roBefore[roBefore.indexOf("--mode") + 1]).toBe("plan")
      expect(roBefore[roBefore.indexOf("--sandbox") + 1]).toBe("enabled")
      expect(roBefore).toContain("--trust")
      expect(roBefore).not.toContain("--force")
      expect(roBefore).not.toContain("-f")
      expect(roBefore).not.toContain("--yolo")
      expect(ro.args.slice(ro.args.indexOf("--"))).toEqual(["--", "--force", "fix tests"])

      const legacy = cursorAdapter.buildInvocation(ctx({ sandbox: "workspace-write", cliHelp: cursorLegacyHelp }))
      expect(legacy.args).not.toContain("--force")
      expect(legacy.args).not.toContain("--trust")
    })

    it("resolves cursor-agent first, falls back to agent on PATH, and defaults to cursor-agent", () => {
      const root = makeTempDir()
      const onlyAgentDir = join(root, "only-agent")
      const bothDir = join(root, "both")
      const emptyDir = join(root, "empty")
      mkdirSync(onlyAgentDir)
      mkdirSync(bothDir)
      mkdirSync(emptyDir)

      const makeBin = (dir: string, name: string) => {
        const file = join(dir, name)
        writeFileSync(file, "#!/bin/sh\necho ok\n")
        if (process.platform !== "win32") chmodSync(file, 0o755)
      }
      makeBin(onlyAgentDir, "agent")
      makeBin(bothDir, "agent")
      makeBin(bothDir, "cursor-agent")

      expect(cursorAdapter.resolveCommand!({}, { PATH: bothDir })).toBe("cursor-agent")
      expect(cursorAdapter.resolveCommand!({}, { PATH: onlyAgentDir })).toBe("agent")
      expect(cursorAdapter.resolveCommand!({}, { PATH: emptyDir })).toBe("cursor-agent")
      expect(cursorAdapter.resolveCommand!({ command: "/custom/agent" }, { PATH: onlyAgentDir })).toBe("/custom/agent")
      expect(cursorAdapter.resolveCommand!({ command: "" }, { PATH: onlyAgentDir })).toBe("")
      expect(cursorAdapter.resolveCommand!({ env: { PATH: [emptyDir, onlyAgentDir].join(delimiter) } }, { PATH: emptyDir }))
        .toBe("agent")
    })

    it("keeps cursor-agent under spawnTransport and respects isolated envAllowlist PATH in router", async () => {
      const root = makeTempDir()
      const onlyAgentDir = join(root, "only-agent")
      mkdirSync(onlyAgentDir)
      const agentBin = join(onlyAgentDir, "agent")
      writeFileSync(agentBin, "#!/bin/sh\necho ok\n")
      if (process.platform !== "win32") chmodSync(agentBin, 0o755)
      vi.stubEnv("PATH", onlyAgentDir)

      let seenCommand = ""
      const transport: SpawnTransport = (spec, launch) => {
        seenCommand = spec.command
        return launch({
          command: process.execPath,
          args: fake.commandArgs!,
          cwd: spec.cwd,
          envOverrides: { STDOUT: JSON.stringify({ result: "ok" }) + "\n" },
        })
      }
      const oneshot = createOneshotSession(cursorAdapter, {
        profile: {},
        cwd: root,
        options: { executionMode: "oneshot", trustProfile: "external-sandbox" },
        spawnTransport: transport,
      })
      await oneshot.sendTurn({ turnId: "t1", prompt: "hi" })
      for await (const _ of oneshot) { /* drain */ }
      expect(seenCommand).toBe("cursor-agent")

      // Without spawnTransport, isolated envAllowlist: ["PATH"] propagates PATH into command resolution.
      const profileDir = join(root, "iso-profile")
      const session = createSession("cursor", {
        profile: {},
        cwd: root,
        isolation: { profileDir, baseEnvKeys: [], envAllowlist: ["PATH"], isolatedKeychain: true },
        options: { executionMode: "oneshot", trustProfile: "isolated-app" },
      })
      expect(session.route?.transport).toBe("oneshot")
      await session.close()
    })
  })

  describe("OpenCode", () => {
    it("supports v1 help snapshots with --variant and v2 help snapshots with --auto, --standalone, and #variant", () => {
      const v1 = opencodeAdapter.buildInvocation(ctx({
        sandbox: "workspace-write", model: "openai/gpt-5", effort: "high", sessionId: "s1",
        isolated: true, cliHelp: opencodeV1Help, profile: { extraArgs: ["--variant=low"] },
      }))
      expect(v1.args).toEqual([
        "run", "--format", "json", "--agent", "build", "--session", "s1",
        "--model", "openai/gpt-5", "--variant", "high", "--", "fix tests",
      ])

      const v2 = opencodeAdapter.buildInvocation(ctx({
        sandbox: "workspace-write", model: "anthropic/claude-sonnet-4#low", effort: "high", sessionId: "s2",
        isolated: true, cliHelp: opencodeV2Help, profile: { extraArgs: ["--auto", "--standalone"] },
      }))
      expect(v2.args).toEqual([
        "run", "--format", "json", "--agent", "build", "--auto", "--standalone",
        "--session", "s2", "--model", "anthropic/claude-sonnet-4#high", "--", "fix tests",
      ])

      const v2Ro = opencodeAdapter.buildInvocation(ctx({
        sandbox: "read-only", cliHelp: opencodeV2Help, profile: { extraArgs: ["--auto", "--", "--auto"] },
      }))
      const v2RoBefore = v2Ro.args.slice(0, v2Ro.args.indexOf("--"))
      expect(v2RoBefore).toEqual(["run", "--format", "json", "--agent", "plan"])
      expect(v2Ro.args.slice(v2Ro.args.indexOf("--"))).toEqual(["--", "--auto", "fix tests"])

      expect(() => opencodeAdapter.buildInvocation(ctx({
        effort: "high", cliHelp: opencodeV2Help,
      }))).toThrow(UnsupportedCapabilityError)
      expect(() => opencodeAdapter.buildInvocation(ctx({
        effort: "high", cliHelp: opencodeV2Help,
      }))).toThrow(/provider\/model#variant/i)
    })
  })
})
