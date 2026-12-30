import { chmodSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs"
import { homedir, tmpdir } from "node:os"
import { dirname, isAbsolute, join, parse, relative, resolve, sep } from "node:path"

const roots = ["home", "xdg", "xdg/config", "xdg/data", "xdg/cache", "tmp",
  "codex", "claude", "opencode", "antigravity", "cursor"]
const codexConfig = 'cli_auth_credentials_store = "file"\nmcp_oauth_credentials_store = "file"\n'

function inspect(path: string, root?: string) {
  const stat = lstatSync(path, { throwIfNoEntry: false })
  if (stat?.isSymbolicLink()) {
    // Even --version leaves per-process executable aliases. Never traverse them or exempt config paths.
    if (root && /^codex\/tmp\/arg0(?:-\w+)?\/codex-arg0[\w-]+\/(?:apply_patch|applypatch|codex-linux-sandbox)$/
      .test(relative(root, path).split(sep).join("/"))) return
    throw new TypeError("Symlink in isolated profile path")
  }
  if (stat?.isFile() && stat.nlink > 1) throw new TypeError("Hard link in isolated profile")
  return stat
}

function directory(path: string, create: boolean, privateMode: boolean): boolean {
  let stat = inspect(path)
  if (!stat && create) {
    mkdirSync(path, { mode: 0o700 })
    stat = inspect(path)
  }
  if (!stat) return false
  if (!stat.isDirectory()) throw new TypeError("Expected an isolated profile directory")
  if (privateMode && create && (stat.mode & 0o7777) !== 0o700 && process.platform !== "win32") {
    chmodSync(path, 0o700)
  }
  return true
}

function contains(parent: string, child: string): boolean {
  const path = relative(parent, child)
  return !isAbsolute(path) && path !== ".." && !path.startsWith(".." + sep)
}

function checkTree(root: string) {
  const directories = [root]
  while (directories.length) {
    const parent = directories.pop()!
    for (const name of readdirSync(parent)) {
      const child = join(parent, name)
      if (inspect(child, root)?.isDirectory()) directories.push(child)
    }
  }
}

// Recursive mkdir would traverse an intermediate link before we could check the destination.
export function directoryPath(root: string, create = false): boolean {
  const volume = parse(root).root
  let current = volume
  for (const part of root.slice(volume.length).split(sep)) {
    current = join(current, part)
    if (!directory(current, create, false)) return false
  }
  const canonical = realpathSync.native(root)
  if (relative(root, canonical)) throw new TypeError("Unexpected isolated profile location")
  return true
}

function rejectRegistrations(dir: string, files: string[], pluginDirs: string[] = []): void {
  if (!directory(dir, false, false)) return
  for (const file of files) {
    if (inspect(join(dir, file))) throw new TypeError("Unmanaged MCP configuration in isolated launch")
  }
  for (const name of pluginDirs) {
    const plugins = join(dir, name)
    if (directory(plugins, false, false) && readdirSync(plugins).length) {
      throw new TypeError("Unmanaged plugins in isolated launch")
    }
  }
}

// Cursor uses the Git worktree root for discovery even when started in a nested package.
// Both .git directories and linked-worktree files mark the boundary without launching Git.
function workspaceRoots(cwd: string): string[] {
  const start = realpathSync.native(cwd)
  let dir = start
  while (!lstatSync(join(dir, ".git"), { throwIfNoEntry: false })) {
    const parent = dirname(dir)
    if (parent === dir) return [start]
    dir = parent
  }
  return dir === start ? [start] : [start, dir]
}

export function checkWorkspaceTools(kind: string, cwd: string): void {
  if (kind !== "cursor" && kind !== "antigravity") return
  for (const root of workspaceRoots(cwd)) {
    if (kind === "cursor") rejectRegistrations(join(root, ".cursor"), ["mcp.json"])
    else rejectRegistrations(join(root, ".agents"), ["mcp_config.json"], ["plugins"])
  }
}

function checkProfileTools(kind: string, root: string): void {
  checkWorkspaceTools(kind, root)
  if (kind === "cursor") {
    rejectRegistrations(join(root, "home/.cursor"), ["mcp.json"])
    rejectRegistrations(join(root, "cursor"), ["mcp.json"])
  } else if (kind === "antigravity") {
    for (const path of ["home/.gemini/config", "home/.gemini/antigravity-cli"]) {
      rejectRegistrations(join(root, path), ["mcp_config.json"], ["plugins"])
    }
  } else if (kind === "opencode") {
    for (const path of ["xdg/config/opencode", "opencode"]) {
      rejectRegistrations(join(root, path), ["config.json", "opencode.json", "opencode.jsonc"], ["plugin", "plugins"])
    }
  }
}

export function profileDirectory(path: string, create: boolean, kind: string): string {
  if (typeof path !== "string" || !isAbsolute(path) || path.includes("\0") || path.split(/[/\\]/).includes("..")) {
    throw new TypeError("Expected an absolute isolation.profileDir without NUL or parent traversal")
  }
  const root = resolve(path)
  const home = homedir()
  const hostConfigs = [".codex", ".claude", ".cursor", ".gemini", ".config/opencode"].map(name => join(home, name))
  const overrides = ["CODEX_HOME", "CLAUDE_CONFIG_DIR", "OPENCODE_CONFIG_DIR", "CURSOR_CONFIG_DIR"]
    .map(name => process.env[name]).filter((dir): dir is string => !!dir && isAbsolute(dir))
  if (root === parse(root).root || contains(root, home) || contains(root, process.cwd()) || contains(root, tmpdir())
    || [...hostConfigs, ...overrides].some(config => contains(config, root))) {
    throw new TypeError("Expected a dedicated app-owned isolation.profileDir")
  }
  if (!directoryPath(root, create)) return root
  checkTree(root)
  checkProfileTools(kind, root)
  directory(root, create, true)
  for (const name of roots) directory(join(root, name), create, true)
  const configPath = join(root, "codex", "config.toml")
  const config = inspect(configPath)
  // Codex merges table overrides, so an empty -c mcp_servers={} cannot clear saved registrations.
  if (config && (!config.isFile() || config.size !== codexConfig.length || readFileSync(configPath, "utf8") !== codexConfig)) {
    throw new TypeError("Unexpected configuration in managed Codex profile")
  }
  if (!config && create) writeFileSync(configPath, codexConfig, { flag: "wx", mode: 0o600 })
  return root
}
