import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, expect, it, vi } from "vitest"
import { parseAntigravityModels } from "../../src/adapters/antigravity.js"
import { parseCursorModels } from "../../src/adapters/cursor.js"
import { clearCliHelpCache, getBuiltinAdapter, listModels } from "../../src/adapters/index.js"
import { parseOpenCodeModels } from "../../src/adapters/opencode.js"
import { fake } from "./helpers.js"

const tempDirs: string[] = []

function makeTempDir(): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "exogent-models-")))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  clearCliHelpCache()
  vi.unstubAllEnvs()
  while (tempDirs.length) rmSync(tempDirs.pop()!, { recursive: true, force: true })
})

describe("dynamic CLI model discovery (#30)", () => {
  it("parses real Antigravity models output with ANSI, status lines, and embedded effort tiers", () => {
    const raw = [
      "\x1b[2mFetching available models...\x1b[0m",
      "",
      "Note: using default account",
      "Info:  cached model catalog",
      "1. gemini-4-neon-high",
      "1.2  release notes",
      "Warning:  quota low",
      "gemini-4-neon-high\tGemini Neon (High)",
      "gemini-4-neon-xhigh\tGemini Neon (XHigh)",
      "gemini-pro-orchestrator-neon\tOrchestrator (Neon)",
      "claude-opus-5-5-medium  Claude Opus 5.5 (Medium)",
      "gemini-4-neon-high\tDuplicate Should Be Ignored",
    ]
    expect(parseAntigravityModels(raw)).toEqual([
      { id: "gemini-4-neon-high", label: "Gemini Neon (High)", efforts: ["high"] },
      { id: "gemini-4-neon-xhigh", label: "Gemini Neon (XHigh)", efforts: ["xhigh"] },
      { id: "gemini-pro-orchestrator-neon", label: "Orchestrator (Neon)" },
      { id: "claude-opus-5-5-medium", label: "Claude Opus 5.5 (Medium)", efforts: ["medium"] },
    ])
  })

  it("parses real Cursor models output in both legacy and unified grok 2.0 bulleted formats", () => {
    const legacy = [
      "\x1b[1mAvailable models\x1b[0m",
      "",
      "⠋ Loading models...",
      "auto - Auto (default)",
      "composer-2.5 - Composer 2.5 (current)",
      "grok-4.7-low-fast - Grok 4.7 Low Fast\u200b\u200b",
      "claude-fable-5-thinking-high - Claude Fable 5 1M Thinking (NO ZDR)",
      "",
      "Tip: use --model <id> to switch.",
    ]
    expect(parseCursorModels(legacy)).toEqual([
      { id: "auto", label: "Auto", default: true },
      { id: "composer-2.5", label: "Composer 2.5" },
      { id: "grok-4.7-low-fast", label: "Grok 4.7 Low Fast" },
      { id: "claude-fable-5-thinking-high", label: "Claude Fable 5 1M Thinking (NO ZDR)" },
    ])

    const unified = [
      "You are logged in with cursor.com.",
      "",
      "Default model: grok-4.7",
      "",
      "\x1b[1mAvailable models:\x1b[0m",
      "  - default",
      "  \x1b[32m*\x1b[0m \x1b[1mgrok-4.7\x1b[0m (default)\u200b",
      "  - grok-4.7",
      "  - grok-4.6",
      "  - composer-2.5 (current)",
      "  * claude-opus-5-6",
      "  - Run grok login to switch accounts",
      "  - Note:",
    ]
    expect(parseCursorModels(unified)).toEqual([
      { id: "default" },
      { id: "grok-4.7", default: true },
      { id: "grok-4.6" },
      { id: "composer-2.5" },
      { id: "claude-opus-5-6", default: true },
    ])
  })

  it("parses real OpenCode models output ignoring non-model status lines", () => {
    const raw = [
      "",
      "\x1b[33mNo plugins were active in /workspace after 5s, so the result would be incomplete\x1b[0m",
      "ollama/llama3.2:3b",
      "opencode/big-pickle",
      "ollama/llama3.2:3b",
    ]
    expect(parseOpenCodeModels(raw)).toEqual([
      { id: "ollama/llama3.2:3b", provider: "ollama" },
      { id: "opencode/big-pickle", provider: "opencode" },
    ])
  })

  it("runs Antigravity, Cursor, and OpenCode listModels through subprocesses and handles failures cleanly", async () => {
    const agyProbes = JSON.stringify({
      models: { stdout: "Fetching available models...\ngemini-4-neon-high\tGemini Neon (High)\n" },
    })
    expect(await listModels("antigravity", { ...fake, env: { PROBES: agyProbes } })).toEqual({
      supported: true,
      models: [{ id: "gemini-4-neon-high", label: "Gemini Neon (High)", efforts: ["high"] }],
    })

    const cursorProbes = JSON.stringify({
      models: { stdout: "Available models\n\nauto - Auto (default)\ngrok-4.7-high-fast - Grok 4.7 High Fast\u200b\n" },
    })
    expect(await listModels(getBuiltinAdapter("cursor"), { ...fake, env: { PROBES: cursorProbes } })).toEqual({
      supported: true,
      models: [
        { id: "auto", label: "Auto", default: true },
        { id: "grok-4.7-high-fast", label: "Grok 4.7 High Fast" },
      ],
    })

    const grokProbes = JSON.stringify({
      models: {
        stdout: "You are logged in with cursor.com.\n\nDefault model: grok-4.7\n\nAvailable models:\n  - default\n  * grok-4.7 (default)\n  - claude-opus-5-6\n",
      },
    })
    expect(await listModels("cursor", { ...fake, env: { PROBES: grokProbes } })).toEqual({
      supported: true,
      models: [
        { id: "default" },
        { id: "grok-4.7", default: true },
        { id: "claude-opus-5-6" },
      ],
    })

    // OpenCode passes --standalone when models --help advertises --standalone.
    const root = makeTempDir()
    const opencodeScript = join(root, "fake-opencode.mjs")
    writeFileSync(opencodeScript, `
      const args = process.argv.slice(2).join(" ")
      if (args === "models --help") {
        process.stdout.write("USAGE\\n  opencode models [flags]\\nGLOBAL FLAGS\\n  --standalone  Private server\\n")
      } else if (args === "models --standalone") {
        process.stdout.write("ollama/qwen2.5:3b\\nopencode/big-pickle\\n")
      } else {
        process.exitCode = 1
      }
    `)
    expect(await listModels("opencode", { command: process.execPath, commandArgs: [opencodeScript] })).toEqual({
      supported: true,
      models: [
        { id: "ollama/qwen2.5:3b", provider: "ollama" },
        { id: "opencode/big-pickle", provider: "opencode" },
      ],
    })

    // Auth failure returns redacted structured reason.
    const authFail = JSON.stringify({
      models: { code: 1, stderr: "HTTP 401 secret-bearer-token" },
    })
    const failed = await listModels("antigravity", { ...fake, env: { PROBES: authFail } })
    expect(failed).toEqual({ supported: true, models: [], reason: "Authentication required." })
    expect(JSON.stringify(failed)).not.toContain("secret-bearer-token")

    // Timeout returns clean structured timeout reason without throwing.
    const timedOut = await listModels("cursor", { ...fake, env: { SCENARIO: "hang" } }, { timeoutMs: 80 })
    expect(timedOut).toEqual({ supported: true, models: [], reason: "Model listing timed out." })

    // Isolated listModels never leaks host credentials into the child process.
    vi.stubEnv("GROK_BUILD_API_KEY", "host-secret-key")
    vi.stubEnv("OPENAI_API_KEY", "host-openai-secret")
    const isolatedScript = join(root, "isolated-models.mjs")
    writeFileSync(isolatedScript, `
      if (process.env.GROK_BUILD_API_KEY || process.env.OPENAI_API_KEY) {
        process.stderr.write("LEAKED HOST KEY")
        process.exit(1)
      }
      process.stdout.write("gemini-4-neon-high\\tGemini Neon (High)\\n")
    `)
    const isolatedResult = await listModels(
      "antigravity",
      { command: process.execPath, commandArgs: [isolatedScript] },
      { isolation: { profileDir: join(root, "isolated-profile"), baseEnvKeys: [] } },
    )
    expect(isolatedResult).toEqual({
      supported: true,
      models: [{ id: "gemini-4-neon-high", label: "Gemini Neon (High)", efforts: ["high"] }],
    })

    // Explicit empty command fails cleanly without falling back to default binary.
    expect(await listModels("cursor", { command: "" })).toEqual({
      supported: true, models: [], reason: "CLI unavailable.",
    })

    // Invalid timeout throws RangeError.
    await expect(listModels("antigravity", fake, { timeoutMs: -1 })).rejects.toThrow(RangeError)
    await expect(listModels("unknown-provider")).rejects.toThrow(RangeError)
  })

  it.each(["claude", "codex", "custom"] as const)("reports supported: false cleanly for %s without spawning", async kind => {
    const result = await listModels(kind, { command: "missing-exogent-cli" })
    expect(result.supported).toBe(false)
    expect(result.models).toEqual([])
    expect(result.reason).toBeTruthy()
  })
})
