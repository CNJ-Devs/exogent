import { join } from "node:path"
import type { AdapterProfile, OneshotCliAdapter } from "../adapters/types.js"
import { UnsupportedCapabilityError } from "../core/index.js"
import { replacementEnvironment } from "../process/environment.js"
import { profileDirectory } from "./directories.js"
import type { IsolatedAppConfig, IsolatedProfile } from "./types.js"

const windows = process.platform === "win32"
const baseline = ["PATH", "LANG", "LC_ALL", "LC_CTYPE", "TERM", "NO_COLOR",
  ...windows ? ["SYSTEMROOT", "COMSPEC"] : []]

function key(name: string): string {
  if (typeof name !== "string" || !name || /[=\0]/.test(name)) throw new TypeError("Invalid environment variable name")
  return windows ? name.toUpperCase() : name
}

function locations(root: string, kind: string): Record<string, string> {
  const home = join(root, "home")
  const tmp = join(root, "tmp")
  const env: Record<string, string> = {
    HOME: home, TMPDIR: tmp, XDG_CONFIG_HOME: join(root, "xdg/config"),
    XDG_DATA_HOME: join(root, "xdg/data"), XDG_CACHE_HOME: join(root, "xdg/cache"),
  }
  if (windows) Object.assign(env, {
    USERPROFILE: home, APPDATA: env.XDG_CONFIG_HOME, LOCALAPPDATA: env.XDG_DATA_HOME, TEMP: tmp, TMP: tmp,
  })
  switch (kind) {
    case "codex": env.CODEX_HOME = join(root, "codex"); break
    case "claude": env.CLAUDE_CONFIG_DIR = join(root, "claude"); break
    case "opencode":
      env.OPENCODE_CONFIG_DIR = join(root, "opencode")
      env.OPENCODE_DISABLE_PROJECT_CONFIG = "1"
      env.OPENCODE_DISABLE_DEFAULT_PLUGINS = "1"
      break
    case "antigravity": env.AGY_CLI_FORCE_FILE_TOKEN_STORAGE = "true"; break
    case "cursor": env.CURSOR_CONFIG_DIR = join(root, "cursor"); break
  }
  return env
}

export function isolatedProfile(config: IsolatedAppConfig, kind: string, overrides: AdapterProfile["env"],
  create: boolean): IsolatedProfile {
  if (!config) throw new UnsupportedCapabilityError("isolated-app")
  if ((config.allowHostAuthFallback ?? false) !== false || (config.disableGlobalMcp ?? true) !== true) {
    throw new TypeError("An isolated profile cannot inherit host auth or global MCP")
  }
  if (kind === "cursor" && process.platform === "darwin" && config.isolatedKeychain !== true) {
    throw new UnsupportedCapabilityError("Cursor requires a caller-isolated macOS Keychain")
  }
  const { baseEnvKeys = baseline, envAllowlist = [] } = config
  if (!Array.isArray(baseEnvKeys) || !Array.isArray(envAllowlist) || baseEnvKeys.some(name => !baseline.includes(key(name)))) {
    throw new TypeError("Invalid isolated environment allowlist")
  }
  const env = new Map<string, string>()
  for (const name of [...baseEnvKeys, ...envAllowlist]) {
    const variable = key(name)
    if (!Object.hasOwn(process.env, variable)) continue
    const value = process.env[variable]
    if (value !== undefined) env.set(variable, value)
  }
  for (const values of [config.envOverrides, overrides]) {
    for (const [name, value] of Object.entries(values ?? {})) {
      const variable = key(name)
      if (value === undefined) env.delete(variable)
      else if (typeof value !== "string" || value.includes("\0")) throw new TypeError("Invalid environment variable value")
      else env.set(variable, value)
    }
  }
  if (kind === "opencode" && (env.has("OPENCODE_CONFIG") || env.has("OPENCODE_CONFIG_CONTENT"))) {
    throw new TypeError("Unmanaged OpenCode configuration in isolated launch")
  }
  const profileDir = profileDirectory(config.profileDir, create, kind)
  return { profileDir, env: replacementEnvironment({ ...Object.fromEntries(env), ...locations(profileDir, kind) }) }
}

export function prepareIsolatedProfile(config: IsolatedAppConfig,
  adapterOrKind: string | Pick<OneshotCliAdapter, "kind"> = "custom", envOverrides?: AdapterProfile["env"]): IsolatedProfile {
  const kind = typeof adapterOrKind === "string" ? adapterOrKind : adapterOrKind.kind
  return isolatedProfile(config, kind, envOverrides, true)
}
