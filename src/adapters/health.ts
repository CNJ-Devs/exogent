import { parseCliEnvelopes, verifyCliOutput } from "../core/index.js"
import { recognizeCliError } from "../core/errors.js"
import type { SpawnSpec } from "../process/index.js"
import { launchEnvironment, runCli } from "./child.js"
import { mergeProbeEnv, probeCliHelpSync, stripAnsi } from "./probe.js"
import type { AdapterProfile, HealthCheckOptions, HealthCheckResult, HealthProbeObservation } from "./types.js"

const unavailable: HealthCheckResult = { status: "unavailable", available: false, message: "CLI unavailable." }

async function probe(
  spec: SpawnSpec,
  phase: HealthProbeObservation["phase"],
  options: HealthCheckOptions,
  timeoutMs = 5000,
) {
  const exit = await runCli(spec, { timeoutMs, transport: options.spawnTransport })
  const text = stripAnsi(exit.stdout + "\n" + exit.stderr).trim()
  const payload = parseCliEnvelopes(exit.stdout).at(-1)
  options.onProbe?.({ phase, ...exit, ...(payload && { payload: structuredClone(payload) }) })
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

type CommandResolver = string | ((profile: AdapterProfile, env?: NodeJS.ProcessEnv) => string)

export function healthCheck(defaultCommand: CommandResolver, authArgs?: readonly string[], kind?: string) {
  const defaultKind = kind ?? (typeof defaultCommand === "string" ? defaultCommand : "")
  return async (profile: AdapterProfile, options: HealthCheckOptions = {}): Promise<HealthCheckResult> => {
    if (!profile.command && typeof defaultCommand === "string" && !defaultCommand) return { ...unavailable }
    const environment = launchEnvironment(defaultKind, profile, options)
    const commandEnv = mergeProbeEnv(process.env, environment.env, environment.clearEnv)
    const command = profile.command ?? (typeof defaultCommand === "function" ? defaultCommand(profile, commandEnv) : defaultCommand)
    if (!command) return { ...unavailable }
    const cwd = environment.profileDir ?? process.cwd()
    const check = (phase: HealthProbeObservation["phase"], args: readonly string[], timeoutMs = 5000) => probe({
      command, args: [...profile.commandArgs ?? [], ...args], cwd, ...environment.prepare(),
    }, phase, options, timeoutMs)
    const authKind = typeof defaultCommand === "string" ? defaultCommand : defaultKind
    try {
      const versionProbe = await check("version", profile.healthcheckArgs ?? ["--version"])
      const versionStatus = status(versionProbe)
      if (!versionStatus.available) return versionStatus
      const version = /\bv?\d+(?:\.\d+)+(?:[-+][\w.-]+)?\b/.exec(versionProbe.text)?.[0]
      let result = versionStatus
      if (authArgs) {
        const auth = await check("auth", authArgs)
        result = status(auth, authKind)
        if (defaultKind === "opencode" && result.available
          && (/\b0 credentials?\b/i.test(auth.text) || /\bno authenticated integrations?\b/i.test(auth.text))) {
          const modelsArgs = ["models"]
          if (!options.spawnTransport) {
            const prepared = environment.prepare()
            const helpEnv = mergeProbeEnv(process.env, prepared.envOverrides, environment.clearEnv)
            const help = probeCliHelpSync(command, ["models", "--help"], {
              commandArgs: profile.commandArgs, env: helpEnv, cwd,
            })
            if (help && /(?:^|[\s,])--standalone\b/.test(help.text)) modelsArgs.push("--standalone")
          }
          const models = await check("models", modelsArgs, modelsArgs.includes("--standalone") ? 10_000 : 5000)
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
