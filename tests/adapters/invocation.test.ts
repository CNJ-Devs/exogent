import { existsSync, realpathSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname } from "node:path"
import { describe, expect, it } from "vitest"
import { createAdapterRegistry, getBuiltinAdapter, type CreateSessionInput } from "../../src/adapters/index.js"
import type { AttachMcpServerSpec, TurnInput } from "../../src/contracts/index.js"
import { UnsupportedCapabilityError } from "../../src/core/index.js"
import { fake, kinds, options, run, session, turn } from "./helpers.js"

const servers: AttachMcpServerSpec[] = [
  { type: "stdio", name: "local", command: "a path", args: ["--run", "a\"b", "x\ny"], env: { "key.with.dot": "a=b" } },
  { type: "http", name: "remote", url: "https://example.invalid/mcp", headers: { "X-Key": "a\\b" } },
]
const schema = { type: "object", properties: { count: { type: "integer" } } }

interface Echo {
  args: string[]
  stdin: string
  marker?: string
  cwd: string
  files: { path: string; mode: number; directoryMode: number; content: unknown }[]
}

async function echo(kind: string, input: Partial<CreateSessionInput> = {}, request: Partial<TurnInput> = {}): Promise<Echo> {
  const events = await run(kind, {
    ...input, profile: { ...fake, ...input.profile },
    envOverrides: { ...input.envOverrides, SCENARIO: "echo" },
  }, { ...turn, ...request })
  const last = events.at(-1)
  expect(last?.type).toBe("turn_completed")
  if (last?.type !== "turn_completed" || !last.output) throw new Error("Expected the echo response")
  return JSON.parse(last.output)
}

function checkFile(file: Echo["files"][number], content: unknown) {
  expect(file.content).toEqual(content)
  expect(dirname(dirname(file.path))).toBe(tmpdir().replace(/[/\\]$/, ""))
  expect(existsSync(dirname(file.path))).toBe(false)
  if (process.platform !== "win32") {
    expect(file.mode).toBe(0o600)
    expect(file.directoryMode).toBe(0o700)
  }
}

describe("oneshot invocations", () => {
  it("keeps registry overrides local and reports honest session features", () => {
    const registry = createAdapterRegistry()
    expect([...registry.keys()].sort()).toEqual([...kinds].sort())
    registry.delete("codex")
    expect(createAdapterRegistry().get("codex")).toBe(getBuiltinAdapter("codex"))
    expect(() => getBuiltinAdapter("other")).toThrow(RangeError)
    for (const kind of kinds) {
      expect(getBuiltinAdapter(kind).capabilities).toMatchObject({
        oneshot: true, session: false, midTurnSteer: false, interactivePermission: false, nativeCancel: false,
      })
    }
  })

  it("deduplicates Codex scalars and reasoning configs without swallowing other configs or the tail", async () => {
    const result = await echo("codex", {
      profile: { model: "profile", effort: "medium", sandbox: "read-only", extraArgs: [
        "--model=old", "-m", "stale", "--json", "--sandbox", "workspace-write", "-c", "other=true",
        "-c", "model_reasoning_effort='low'", "--config=\"model_reasoning_effort\" = 'low'",
        "-cmodel_reasoning_effort='low'", "--config", "unrelated=4", "--", "-m", "opaque",
      ] },
      model: "host", effort: "low", options: { ...options, attachMcpServers: servers },
    }, { outputSchema: schema, effort: "high", ephemeral: true })
    expect(result.args).toEqual([
      "exec", "-c", "other=true", "--config", "unrelated=4", "--json", "-m", "profile",
      "-c", 'model_reasoning_effort="high"', "--output-schema", result.files[0]!.path, "--ephemeral",
      "-c", 'mcp_servers.local={ command = "a path", args = ["--run", "a\\"b", "x\\ny"], env = { "key.with.dot" = "a=b" } }',
      "-c", 'mcp_servers.remote={ url = "https://example.invalid/mcp", http_headers = { "X-Key" = "a\\\\b" } }',
      "-s", "read-only", "--", "-m", "opaque", "-",
    ])
    expect(result.stdin).toBe(turn.prompt)
    checkFile(result.files[0]!, schema)
  })

  it("keeps the sandbox on the parent exec command during Codex resume", async () => {
    const result = await echo("codex", { sessionId: "prev", model: "host", effort: "high" })
    expect(result.args).toEqual(["exec", "-s", "workspace-write", "resume", "--json", "-m", "host",
      "-c", 'model_reasoning_effort="high"', "prev", "-"])
  })

  it("preserves raw Codex configuration and model overrides when only the sandbox is managed", async () => {
    const overrides = ["--model=a", "-m", "b", "-cmodel_reasoning_effort='low'", "--config", "a=1",
      "--config=model_reasoning_effort='high'"]
    const extraArgs = [...overrides, "--sandbox=read-only", "--", "-m", "tail"]
    expect((await echo("codex", { profile: { extraArgs } })).args).toEqual([
      "exec", ...overrides, "--json", "-s", "workspace-write", "--", "-m", "tail", "-",
    ])
  })

  it.each(["claude", "cursor", "antigravity"])("opts %s into single JSON without rewriting unrelated options", async kind => {
    const streaming = kind === "claude" ? ["--verbose", "--include-partial-messages", "--include-hook-events",
      "--forward-subagent-text", "--replay-user-messages"] : kind === "cursor" ? ["--stream-partial-output"] : []
    const extraArgs = ["--model=first", "--model", "second", "--output-format=old", "--output-format", "text",
      ...streaming, "--", "--output-format=literal", "--verbose"]
    for (const outputFormat of ["json", "stream-json"] as const) {
      const { args } = await echo(kind, { profile: { outputFormat, extraArgs } })
      const before = args.slice(0, args.indexOf("--"))
      const offset = kind === "antigravity" ? 1 : 0
      expect(before.slice(offset, offset + 3)).toEqual(extraArgs.slice(0, 3))
      expect(before.filter(arg => arg.startsWith("--output-format"))).toEqual(["--output-format"])
      expect(before[before.indexOf("--output-format") + 1]).toBe(outputFormat)
      expect(before.includes("--verbose")).toBe(kind === "claude" && outputFormat === "stream-json")
      for (const flag of streaming) expect(before.includes(flag)).toBe(outputFormat === "stream-json")
      expect(args.slice(args.indexOf("--"), args.indexOf("--") + 3)).toEqual(extraArgs.slice(-3))
    }
  })

  it.each(["claude", "cursor", "antigravity", "opencode", "codex"])(
    "binds option-like %s model and session values without allowing a second option", async kind => {
      const { args } = await echo(kind, { model: "--", sessionId: "--model", profile: { extraArgs: ["--model=stale"] } })
      expect(args).toContain(kind === "codex" ? "-m--" : "--model=--")
      expect(args).not.toContain("--model=stale")
      if (kind === "codex") expect(args.slice(-3)).toEqual(["--", "--model", "-"])
      else {
        expect(args).toContain(kind === "opencode" ? "--session=--model" : "--resume=--model")
        expect(args).not.toContain("--model")
      }
    },
  )

  it("validates missing operands before removing disabled switches or adding managed flags", async () => {
    for (const extraArgs of [["--model", "--verbose", "other"], ["--effort", "--no-session-persistence", "low"]]) {
      const profile = { ...fake, outputFormat: "json", extraArgs } as const
      await expect(session("claude", { profile }).sendTurn({ ...turn, ephemeral: false })).rejects.toThrow("Missing value")
    }
  })

  it("rejects an invalid output format from an untyped profile before launch", async () => {
    const profile = { ...fake, ...JSON.parse('{"outputFormat":"--model"}') }
    await expect(session("cursor", { profile }).sendTurn(turn)).rejects.toThrow("Invalid output format")
  })

  it.each([
    ["claude", "--include-partial-messages"],
    ["cursor", "--stream-partial-output"],
    ["cursor", "--include-partial-messages"],
  ])(
    "distinguishes a raw %s streaming switch from a bound literal of the same spelling", async (kind, option) => {
      const profile = { ...fake, outputFormat: "json" } as const
      await expect(session(kind, { profile: { ...profile, extraArgs: ["--model", option] } }).sendTurn(turn))
        .rejects.toThrow("Missing value")
      expect((await echo(kind, { profile, model: option })).args).toContain("--model=" + option)
    },
  )

  it("keeps declared custom options and repeatable Codex configs from borrowing an operand across sources", async () => {
    const singletonFlags = [{ names: ["--model"], takesValue: true }] as const
    expect(() => session("custom", { profile: { ...fake, singletonFlags, runArgs: ["--model"], extraArgs: ["--other"] } }))
      .toThrow("Missing value")
    const profile = { singletonFlags, runArgs: ["--", "--model"], extraArgs: ["--other"] }
    expect((await echo("custom", { profile })).args).toEqual(["--", "--model", "--other"])
    for (const extraArgs of [["-c"], ["--config", "--", "opaque"], ["--config", "--json"], ["--model", "-c", "key=1"]]) {
      await expect(session("codex", { profile: { ...fake, extraArgs } }).sendTurn(turn)).rejects.toThrow("Missing value")
    }
  })

  it.each([["codex", "--ephemeral"], ["claude", "--no-session-persistence"]])(
    "honors an explicit false over raw %s options, leaving the tail opaque", async (kind, flag) => {
      const profile = { extraArgs: [flag, flag, "--", flag] }
      const result = await echo(kind, { profile }, { ephemeral: false })
      expect(result.args.slice(0, result.args.indexOf("--"))).not.toContain(flag)
      expect(result.args[result.args.indexOf("--") + 1]).toBe(flag)
      const inherited = await echo(kind, { profile })
      expect(inherited.args.filter(value => value === flag)).toHaveLength(2)
    },
  )

  it("scopes both MCP transports to a private Claude config and sends the schema inline", async () => {
    const result = await echo("claude", {
      profile: { effort: "high", ephemeral: true, extraArgs: [
        "--effort=low", "--verbose", "--print", "--model", "old", "--output-format=text", "-r", "old",
      ] },
      sessionId: "prev", model: "host", effort: "low", options: { ...options, attachMcpServers: servers },
    }, { outputSchema: schema, ephemeral: false })
    expect(result.args).toEqual(["-p", "--output-format", "stream-json", "--verbose", "--permission-mode",
      "auto", "--resume", "prev", "--model", "host", "--effort", "high", "--json-schema",
      JSON.stringify(schema), "--mcp-config", result.files[0]!.path])
    expect(result.stdin).toBe(turn.prompt)
    checkFile(result.files[0]!, { mcpServers: Object.fromEntries(servers.map(({ name, ...spec }) => [name, spec])) })
    expect((await echo("claude", {}, { ephemeral: true })).args).toContain("--no-session-persistence")
  })

  it("supports chat and top-level print variants of agy with an argv-safe prompt", async () => {
    const result = await echo("antigravity", {
      profile: { extraArgs: ["--mode=auto", "--model", "old", "-r", "old", "--effort=medium"] },
      sandbox: "read-only", model: "new", sessionId: "resume",
    }, { outputSchema: schema, prompt: "--model", effort: "high" })
    expect(result.args).toEqual(["chat", "--mode", "plan", "--output-format", "stream-json", "--resume", "resume",
      "--model", "new", "--effort", "high", "--json-schema", result.files[0]!.path, "--print=--model"])
    checkFile(result.files[0]!, schema)
    const print = await echo("antigravity", { profile: { antigravityCommand: "print" } })
    expect(print.args).toEqual(["--mode", "auto", "--output-format", "stream-json", "--sandbox", "--print=" + turn.prompt])
  })

  it("puts OpenCode and Cursor prompts beyond one option terminator", async () => {
    const result = await echo("opencode", {
      profile: { extraArgs: ["--auto", "-m", "old", "--format=text", "-s", "old", "--", "tail"] },
      model: "provider/m", effort: "high", sessionId: "sid",
    }, { prompt: "--unknown" })
    expect(result.args).toEqual(["run", "--format", "json", "--agent", "build", "--auto", "--session", "sid",
      "--model", "provider/m#high", "--", "tail", "--unknown"])
    const cursor = await echo("cursor", {
      profile: { model: "profile", extraArgs: ["--model=old", "--print", "--output-format", "text", "--resume=old", "--force", "--trust"] },
      sandbox: "read-only", sessionId: "sid",
    }, { prompt: "--model" })
    expect(cursor.args).toEqual(["-p", "--output-format", "stream-json", "--workspace", process.cwd(),
      "--resume", "sid", "--model", "profile", "--mode", "plan", "--sandbox", "enabled", "--trust", "--", "--model"])
    expect(cursor.args.slice(0, cursor.args.indexOf("--"))).not.toContain("--force")
  })

  it("substitutes custom placeholders once per argv entry, preserving shell metacharacters and prompt text", async () => {
    const prompt = '$(echo bad) "spaces" $& {{cwd}} | x;\n--flag'
    const result = await echo("custom", {
      profile: {
        model: "m", runArgs: ["unused"], resumeArgs: [
          "{{session_id}}", "x={{model}}/{{ effort }}", "{{cwd}}", "{{schema_file}}", "{{prompt}}",
        ], extraArgs: ["end"], env: { MARKER: "profile" },
      },
      sessionId: "sid", envOverrides: { MARKER: "call" },
    }, { outputSchema: schema, effort: "high", prompt })
    expect(result.args).toEqual(["sid", "x=m/high", process.cwd(), result.files[0]!.path, prompt, "end"])
    expect(result.stdin).toBe("")
    expect(result.marker).toBe("call")
    expect(result.cwd).toBe(realpathSync(process.cwd()))
    checkFile(result.files[0]!, schema)
    expect((await echo("custom")).stdin).toBe(turn.prompt)
  })

  it("deduplicates declared custom options before interpreting placeholders", async () => {
    const result = await echo("custom", { profile: {
      model: "new", singletonFlags: [{ names: ["--model", "-m"], takesValue: true }],
      runArgs: ["--model=stale", "--prompt", "{{prompt}}", "-m", "{{model}}", "--", "--model=literal"],
    } }, { prompt: "--model" })
    expect(result.args).toEqual(["--prompt", "--model", "-m", "new", "--", "--model=literal"])
  })

  it("binds declared custom option values before the original terminator only", async () => {
    const result = await echo("custom", { profile: {
      model: "--", singletonFlags: [{ names: ["--model", "-m"], takesValue: true }],
      runArgs: ["-m", "{{model}}", "--", "-m", "{{model}}"],
    } })
    expect(result.args).toEqual(["-m--", "--", "-m", "--"])
  })

  it.each(["antigravity", "opencode", "cursor", "custom"])("rejects unsupported scoped MCP on %s", kind => {
    expect(() => session(kind, { options: { ...options, attachMcpServers: servers } })).toThrow(UnsupportedCapabilityError)
  })

  it("rejects ambiguous scoped config and unsupported custom template features", async () => {
    expect(() => session("claude", { options: { ...options, attachMcpServers: [servers[0]!, servers[0]!] } }))
      .toThrow("Duplicate")
    const unsafe = { ...servers[0]!, name: "invalid.key" }
    await expect(session("codex", { options: { ...options, attachMcpServers: [unsafe] } }).sendTurn(turn))
      .rejects.toThrow(UnsupportedCapabilityError)
    const custom = session("custom")
    expect(custom.capabilities).toMatchObject({ outputSchema: false, supportedEfforts: [] })
    await expect(custom.sendTurn({ ...turn, outputSchema: schema })).rejects.toThrow(UnsupportedCapabilityError)
    await expect(session("custom", { sessionId: "sid" }).sendTurn(turn)).rejects.toThrow(UnsupportedCapabilityError)
  })
})
