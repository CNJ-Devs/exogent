import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, symlinkSync, writeFileSync } from "node:fs"
import { basename, dirname, join } from "node:path"
import { createInterface } from "node:readline"

const [trace, kind, ...args] = process.argv.slice(2)
const { HOME, CODEX_HOME, CLAUDE_CONFIG_DIR, XDG_CONFIG_HOME } = process.env
const credential = join(HOME, ".auth")
const authenticated = existsSync(credential) || Boolean(process.env.OPENAI_API_KEY || process.env.ANTHROPIC_API_KEY)
  || existsSync(join(CODEX_HOME ?? join(HOME, ".codex"), "auth.json"))
const record = data => appendFileSync(trace, JSON.stringify(data) + "\n")
const emit = data => process.stdout.write(JSON.stringify(data) + "\n")
const read = path => existsSync(path) ? readFileSync(path, "utf8") : ""
const configs = {
  codex: join(CODEX_HOME ?? join(HOME, ".codex"), "config.toml"),
  claude: join(CLAUDE_CONFIG_DIR ?? join(HOME, ".claude"), "settings.json"),
  opencode: join(XDG_CONFIG_HOME ?? join(HOME, ".config"), "opencode", "opencode.json"),
  cursor: join(HOME, ".cursor", "mcp.json"),
  antigravity: join(HOME, ".gemini", "antigravity-cli", "mcp_config.json"),
}
const files = args.filter(arg => /[/\\](mcp|schema)\.json$/.test(arg))
  .map(path => ({ path, content: JSON.parse(readFileSync(path, "utf8")) }))
const keys = Object.keys(process.env).sort()
const values = Object.fromEntries(keys.filter(name =>
  /^(HOME|XDG_.*|CODEX_HOME|CLAUDE_CONFIG_DIR|OPENCODE_CONFIG_DIR|CURSOR_CONFIG_DIR|AGY_CLI_FORCE_FILE_TOKEN_STORAGE|TMPDIR|TEST_.*)$/.test(name))
  .map(name => [name, process.env[name]]))
record({ args, cwd: process.cwd(), keys, values, files, config: configs[kind] && read(configs[kind]) })

if (args[0] === "--version") {
  if (process.env.TEST_LINK) symlinkSync(process.env.TEST_LINK, join(HOME, ".late"), "dir")
  emit({ version: "1.0.0" })
} else if (args.includes("--help")) {
  // Capability help probes exit cleanly without invoking auth or turn execution.
} else if (args.join(" ") === "login") {
  writeFileSync(credential, "fixture-auth")
} else if (process.env.TEST_NO_PROVIDERS && args.join(" ") === "auth list") {
  process.stdout.write("0 credentials")
} else if (process.env.TEST_NO_PROVIDERS && args[0] === "models") {
  process.stdout.write("opencode/free")
} else if (["login status", "auth status", "auth list", "usage --json", "status", "probe"].includes(args.join(" "))) {
  emit({ loggedIn: authenticated })
} else if (args[0] === "acp" || (args[0] === "app-server" && args[1] === "--stdio")) {
  const acp = args[0] === "acp"
  const send = frame => emit(acp ? { jsonrpc: "2.0", ...frame } : frame)
  for await (const line of createInterface({ input: process.stdin })) {
    const { method, id, params } = JSON.parse(line)
    record({ method, params })
    const result = data => send({ id, result: data })
    if (method === "initialize") {
      result(acp ? { protocolVersion: 1, agentCapabilities: {
        loadSession: true, mcpCapabilities: { http: !process.env.TEST_NO_HTTP },
      } } : {})
    } else if (method === "session/new" || method === "session/load") {
      if (!authenticated) send({ id, error: { code: -32000, message: "private" } })
      else result({ sessionId: params.sessionId ?? "fresh" })
    } else if (method === "thread/start" || method === "thread/resume") {
      result({ thread: { id: params.threadId ?? "fresh" } })
    } else if (method === "session/prompt") {
      result({ stopReason: "end_turn" })
    } else if (method === "turn/start") {
      result({ turn: { id: "turn" } })
      const turn = authenticated ? { id: "turn", status: "completed" }
        : { id: "turn", status: "failed", error: { codexErrorInfo: "unauthorized", message: "private" } }
      send({ method: "turn/completed", params: { threadId: params.threadId, turn } })
    }
  }
} else {
  process.stdin.resume()
  if (process.env.TEST_REPLACE_TMP) {
    const tmp = process.env.TMPDIR
    renameSync(tmp, tmp + "-old")
    const target = join(process.env.TEST_REPLACE_TMP, basename(dirname(files[0].path)))
    mkdirSync(target)
    writeFileSync(join(target, "keep"), "outside")
    symlinkSync(process.env.TEST_REPLACE_TMP, tmp, "dir")
  }
  if (authenticated) emit({ result: "ok" })
  else {
    process.stderr.write("Not logged in (private)")
    process.exitCode = 1
  }
}
