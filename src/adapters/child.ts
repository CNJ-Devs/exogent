import { createInterface } from "node:readline"
import type { SessionOptions } from "../contracts/index.js"
import { UnsupportedCapabilityError } from "../core/index.js"
import { checkWorkspaceTools, profileDirectory } from "../isolation/directories.js"
import { prepareIsolatedProfile } from "../isolation/profile.js"
import { replacementEnvironment } from "../process/environment.js"
import { spawnProcessGroup, stopProcessGroup, type SpawnSpec, type SpawnTransport } from "../process/index.js"
import type { AdapterProfile, CreateSessionInput, HealthCheckOptions } from "./types.js"

const diagnosticLimit = 64 * 1024

export function scopedServers(options: SessionOptions, supported: boolean) {
  const servers = structuredClone(options.attachMcpServers ?? [])
  if (servers.length && !supported) throw new UnsupportedCapabilityError("attachMcpServers")
  if (new Set(servers.map(server => server.name)).size !== servers.length) {
    throw new TypeError("Duplicate MCP server name")
  }
  return servers
}

export function launchEnvironment(kind: string, profile: AdapterProfile, options: HealthCheckOptions, cwd?: string) {
  const envOverrides = { ...profile.env, ...options.envOverrides }
  if (options.isolation === undefined) return { prepare: () => ({ envOverrides }) }
  const { profileDir, env } = prepareIsolatedProfile(options.isolation, kind, envOverrides)
  if (cwd) checkWorkspaceTools(kind, cwd)
  return {
    profileDir,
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
  ["opencode", /^--attach(?:=|$)/],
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
