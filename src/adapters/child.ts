import { createInterface } from "node:readline"
import type { SessionOptions } from "../contracts/index.js"
import { classifyCliError, UnsupportedCapabilityError } from "../core/index.js"
import { recognizeCliError } from "../core/errors.js"
import { checkWorkspaceTools, profileDirectory } from "../isolation/directories.js"
import { prepareIsolatedProfile } from "../isolation/profile.js"
import { replacementEnvironment } from "../process/environment.js"
import { spawnProcessGroup, stopProcessGroup, type SpawnSpec, type SpawnTransport } from "../process/index.js"
import { mergeProbeEnv, stripAnsi } from "./probe.js"
import type { AdapterProfile, CreateSessionInput, DiscoveredModel, LaunchOptions, ListModelsOptions, ListModelsResult } from "./types.js"

const diagnosticLimit = 64 * 1024
const defaultListModelsTimeoutMs = 10_000
const listModelsOutputLimit = 512 * 1024

export function scopedServers(options: SessionOptions, supported: boolean) {
  const servers = structuredClone(options.attachMcpServers ?? [])
  if (servers.length && !supported) throw new UnsupportedCapabilityError("attachMcpServers")
  if (new Set(servers.map(server => server.name)).size !== servers.length) {
    throw new TypeError("Duplicate MCP server name")
  }
  return servers
}

export function launchEnvironment(kind: string, profile: AdapterProfile, options: LaunchOptions, cwd?: string) {
  const envOverrides = { ...profile.env, ...options.envOverrides }
  if (options.isolation === undefined) {
    return { clearEnv: false as const, env: envOverrides, prepare: () => ({ envOverrides }) }
  }
  const { profileDir, env } = prepareIsolatedProfile(options.isolation, kind, envOverrides)
  if (cwd) checkWorkspaceTools(kind, cwd)
  return {
    profileDir,
    clearEnv: true as const,
    env,
    prepare() {
      // Sessions launch lazily. Earlier probes may also have changed the profile.
      profileDirectory(profileDir, true, kind)
      if (cwd) checkWorkspaceTools(kind, cwd)
      return { clearEnv: true, envOverrides: replacementEnvironment({ ...env }) }
    },
  }
}

export function sessionEnvironment(kind: string, input: CreateSessionInput, cwd: string) {
  const { trustProfile } = input.options
  if (trustProfile !== "host-workspace" && !(trustProfile === "isolated-app" && input.isolation)
    && !(trustProfile === "external-sandbox" && typeof input.spawnTransport === "function")) {
    throw new UnsupportedCapabilityError(trustProfile)
  }
  if (input.isolation) {
    const unmanaged = unmanagedConfigFlags.get(kind)
    if (unmanaged && input.profile.extraArgs?.some(arg => unmanaged.test(arg))) {
      throw new TypeError("Unmanaged CLI configuration in isolated profile")
    }
  }
  return launchEnvironment(kind, input.profile, input, cwd)
}

const unmanagedConfigFlags = new Map([
  ["codex", /^(?:-[cp]|--(?:config|profile|enable|remote)(?:=|$))/],
  ["claude", /^--(?:mcp-config|plugin-dir|plugin-url|settings|setting-sources)(?:=|$)/],
  ["antigravity", /^--(?:app[-_]data[-_]dir|cli[-_]dir[-_]name|ide[-_]mcp[-_]port|settings)(?:=|$)/],
  ["opencode", /^--(?:attach|server)(?:=|$)/],
])

interface RunOptions {
  transport?: SpawnTransport | undefined
  signal?: AbortSignal
  timeoutMs?: number | undefined
  stdin?: string | undefined
  started?(pid: number): void
  line?(line: string): void
}

export interface CliExit {
  exitCode: number | null
  stdout: string
  stderr: string
  stopped: boolean
}

export async function runCli(spec: SpawnSpec, options: RunOptions): Promise<CliExit> {
  const child = spawnProcessGroup(spec, options.transport)
  let stdout = ""
  let stderr = ""
  let failed = false
  let stopping: Promise<void> | undefined
  let rejectStop: (error: unknown) => void
  const closed = new Promise<number | null>((resolve, reject) => {
    rejectStop = reject
    child.once("close", resolve)
    child.on("error", error => {
      failed = true
      stderr = error.message
    })
  })
  function stop() {
    stopping ??= stopProcessGroup(child).catch(rejectStop)
  }

  // Drain both pipes through close. A reaped leader may leave a descendant holding stdout.
  const lines = options.line && createInterface({ input: child.stdout, crlfDelay: Infinity })
  lines?.on("line", line => {
    if (stopping) return
    try {
      options.line?.(line)
    } catch {
      stop()
    }
  })
  lines?.on("error", stop)
  if (!lines) child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
    stdout = (stdout + chunk).slice(-diagnosticLimit)
  }).on("error", stop)
  child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
    stderr = (stderr + chunk).slice(-diagnosticLimit)
  }).on("error", stop)
  child.stdin.on("error", () => { failed = true })
  const timer = options.timeoutMs === undefined ? undefined : setTimeout(stop, options.timeoutMs)
  options.signal?.addEventListener("abort", stop, { once: true })
  try {
    if (child.pid !== undefined) options.started?.(child.pid)
    if (options.signal?.aborted) stop()
    child.stdin.end(options.stdin)
    const code = await closed
    await stopping
    return { exitCode: failed ? null : code, stdout, stderr, stopped: !!stopping }
  } finally {
    clearTimeout(timer)
    options.signal?.removeEventListener("abort", stop)
    lines?.close()
  }
}

export async function runListModelsCommand(
  kind: string,
  profile: AdapterProfile,
  options: ListModelsOptions,
  resolveSpec: (commandEnv: NodeJS.ProcessEnv, cwd: string) => { command: string; args: readonly string[] } | undefined,
  parse: (lines: readonly string[]) => DiscoveredModel[],
): Promise<ListModelsResult> {
  const timeoutMs = options.timeoutMs ?? defaultListModelsTimeoutMs
  if (!Number.isInteger(timeoutMs) || timeoutMs < 0 || timeoutMs > 0x7fffffff) {
    throw new RangeError("Invalid timeoutMs")
  }
  const environment = launchEnvironment(kind, profile, options)
  const cwd = environment.profileDir ?? process.cwd()
  const prepared = environment.prepare()
  const commandEnv = mergeProbeEnv(process.env, prepared.envOverrides, environment.clearEnv)
  const resolved = resolveSpec(commandEnv, cwd)
  if (!resolved?.command) return { supported: true, models: [], reason: "CLI unavailable." }

  const lines: string[] = []
  let collectedBytes = 0
  try {
    const exit = await runCli(
      { command: resolved.command, args: [...(profile.commandArgs ?? []), ...resolved.args], cwd, ...prepared },
      {
        timeoutMs,
        transport: options.spawnTransport,
        line(line) {
          if (collectedBytes >= listModelsOutputLimit) return
          collectedBytes += line.length + 1
          lines.push(line)
        },
      },
    )
    if (exit.stopped) return { supported: true, models: [], reason: "Model listing timed out." }
    const combined = stripAnsi(lines.join("\n") + "\n" + exit.stderr).trim()
    if (exit.exitCode !== 0) {
      const error = recognizeCliError(combined)
      return { supported: true, models: [], reason: error?.message ?? "Model listing failed." }
    }
    const models = parse(lines)
    if (!models.length) {
      const error = recognizeCliError(combined)
      if (error) return { supported: true, models: [], reason: error.message }
    }
    return { supported: true, models }
  } catch (reason) {
    return { supported: true, models: [], reason: classifyCliError(reason).message }
  }
}
