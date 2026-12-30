import { verifyCliOutput } from "../core/index.js"
import { isObject, recognizeCliError } from "../core/errors.js"
import type { SpawnSpec, SpawnTransport } from "../process/index.js"
import { launchEnvironment, runCli } from "./child.js"
import type { AdapterProfile, HealthCheckOptions, HealthCheckResult } from "./types.js"

const unavailable: HealthCheckResult = { status: "unavailable", available: false, message: "CLI unavailable." }

async function probe(spec: SpawnSpec, transport?: SpawnTransport) {
  let stdout = ""
  const exit = await runCli(spec, {
    timeoutMs: 5000, transport,
    line(line) { stdout = (stdout + line + "\n").slice(-64 * 1024) },
  })
  const text = (stdout + exit.stderr).replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, "").trim()
  let payload: Record<string, unknown> | undefined
  for (const raw of [stdout, ...stdout.trim().split("\n").reverse()]) {
    if (!raw.trimStart().startsWith("{")) continue
    try {
      const value: unknown = JSON.parse(raw)
      if (isObject(value)) {
        payload = value
        break
      }
    } catch {
      // Some versions print a banner before their JSON status.
    }
  }
  return { ...exit, text, payload }
}

function status({ stopped, exitCode, text, payload, stderr }: Awaited<ReturnType<typeof probe>>, auth?: string): HealthCheckResult {
  if (stopped) return { ...unavailable, message: "CLI probe timed out." }
  const affirmative = payload?.loggedIn === true || payload?.authenticated === true || payload?.available === true
    || payload?.status === "ready" || (!auth && typeof payload?.version === "string")
  const envelope = payload ? { ...(affirmative && { ok: true }), ...payload } : { result: text }
  const verified = verifyCliOutput({ exitCode, envelope, stderr: text })
  const diagnostic = payload ? payload.message ?? payload.response ?? stderr : text
  const error = verified.ok ? recognizeCliError(diagnostic) : verified.error
  if (payload?.loggedIn === false || payload?.authenticated === false || error?.code === "needs_auth") {
    return { status: "needs_auth", available: false, message: "Authentication required." }
  }
  if (payload?.status === "unavailable" || payload?.available === false) return { ...unavailable }
  if (!payload && /^\s*\{/m.test(text)) return { ...unavailable }
  if (auth === "claude" && !(payload ? payload.loggedIn === true : /\b(logged in|authenticated)\b/i.test(text))) {
    return { ...unavailable }
  }
  const summary = payload?.quotaSummary ?? payload?.quota_summary ?? (auth === "agy" ? payload?.response : undefined)
  const quota = typeof summary === "string" ? summary.trim().split("\n")[0]?.replace(/\t+/g, " ").slice(0, 160) : undefined
  const quotaTable = verified.ok && quota && /\bremaining\b/i.test(quota) && /\d+%/.test(quota)
  if (error && !(error.code === "quota_exhausted" && quotaTable)) {
    return { ...unavailable, message: error.message }
  }
  return { status: "ready", available: true, ...(quota && { quotaSummary: quota }) }
}

export function healthCheck(defaultCommand: string, authArgs?: readonly string[], kind = defaultCommand) {
  return async (profile: AdapterProfile, options: HealthCheckOptions = {}): Promise<HealthCheckResult> => {
    const command = profile.command ?? defaultCommand
    if (!command) return { ...unavailable }
    const environment = launchEnvironment(kind, profile, options)
    const cwd = environment.profileDir ?? process.cwd()
    const check = (args: readonly string[]) => probe({
      command, args: [...profile.commandArgs ?? [], ...args], cwd, ...environment.prepare(),
    }, options.spawnTransport)
    try {
      const versionProbe = await check(profile.healthcheckArgs ?? ["--version"])
      const versionStatus = status(versionProbe)
      if (!versionStatus.available) return versionStatus
      const version = /\bv?\d+(?:\.\d+)+(?:[-+][\w.-]+)?\b/.exec(versionProbe.text)?.[0]
      let result = versionStatus
      if (authArgs) {
        const auth = await check(authArgs)
        result = status(auth, defaultCommand)
        if (defaultCommand === "opencode" && result.available && /\b0 credentials?\b/i.test(auth.text)) {
          const models = await check(["models"])
          if (models.exitCode !== 0 || models.stopped) result = status(models)
          else if (!/^(?!opencode\/)\S+\/\S+/m.test(models.text)) {
            result = { status: "needs_auth", available: false, message: "No provider configured." }
          }
        }
      }
      return { ...result, ...(version && { version }) }
    } catch {
      return { ...unavailable }
    }
  }
}
