"""Private CLI profiles owned and coordinated by the calling application."""

from __future__ import annotations

import os
import re
import stat
import sys
import tempfile
from pathlib import Path

from .core import UnsupportedCapabilityError

_DIRECTORIES = (
    "home", "xdg", "xdg/config", "xdg/data", "xdg/cache", "tmp",
    "codex", "claude", "opencode", "antigravity", "cursor",
)
_CODEX_CONFIG = b'cli_auth_credentials_store = "file"\nmcp_oauth_credentials_store = "file"\n'
_CODEX_ALIAS = re.compile(
    r"codex/tmp/arg0(?:-\w+)?/codex-arg0[\w-]+/(?:apply_patch|applypatch|codex-linux-sandbox)",
    re.ASCII,
)
_CONFIG_KEYS = {
    "codex": "CODEX_HOME", "claude": "CLAUDE_CONFIG_DIR",
    "opencode": "OPENCODE_CONFIG_DIR", "cursor": "CURSOR_CONFIG_DIR",
}
_BASELINE = ["PATH", "LANG", "LC_ALL", "LC_CTYPE", "TERM", "NO_COLOR"]
if os.name == "nt":
    _BASELINE.extend(("SYSTEMROOT", "COMSPEC"))


def _inspect(path, root=None):
    try:
        metadata = path.lstat()
    except FileNotFoundError:
        return None
    if stat.S_ISLNK(metadata.st_mode):
        # Codex leaves these executable aliases after probes. Do not traverse them.
        if root and _CODEX_ALIAS.fullmatch(path.relative_to(root).as_posix()):
            return None
        raise TypeError("Symlink in isolated profile path")
    if stat.S_ISREG(metadata.st_mode) and metadata.st_nlink > 1:
        raise TypeError("Hard link in isolated profile")
    return metadata


def _directory(path, create=False, private=False):
    metadata = _inspect(path)
    if metadata is None and create:
        path.mkdir(mode=0o700)
        metadata = _inspect(path)
    if metadata is None:
        return False
    if not stat.S_ISDIR(metadata.st_mode):
        raise TypeError("Expected an isolated profile directory")
    if private and create and os.name != "nt" and stat.S_IMODE(metadata.st_mode) != 0o700:
        path.chmod(0o700)
    return True


def directory_path(root, create=False):
    # Recursive mkdir would traverse an intermediate link before we could reject it.
    root = Path(root)
    if not root.is_absolute() or ".." in root.parts:
        raise TypeError("Expected an absolute directory path without parent traversal")
    for directory in (*reversed(root.parents), root):
        if not _directory(directory, create):
            return False
    if root != root.resolve(strict=True):
        raise TypeError("Unexpected isolated profile location")
    return True


def _check_tree(root):
    directories = [root]
    while directories:
        for child in directories.pop().iterdir():
            metadata = _inspect(child, root)
            if metadata and stat.S_ISDIR(metadata.st_mode):
                directories.append(child)


def _reject_registrations(directory, files, plugins=()):
    if not _directory(directory):
        return
    if any(_inspect(directory / name) for name in files):
        raise TypeError("Unmanaged MCP configuration in isolated launch")
    for name in plugins:
        path = directory / name
        if _directory(path) and any(path.iterdir()):
            raise TypeError("Unmanaged plugins in isolated launch")


def check_workspace_tools(kind, cwd):
    if kind not in ("cursor", "antigravity"):
        return
    start = Path(cwd).resolve(strict=True)
    roots = [start]
    # Nested workspaces can inherit registrations up to the enclosing worktree.
    for parent in (start, *start.parents):
        try:
            (parent / ".git").lstat()
        except FileNotFoundError:
            continue
        if parent != start:
            roots.append(parent)
        break
    for root in roots:
        if kind == "cursor":
            _reject_registrations(root / ".cursor", ["mcp.json"])
        else:
            _reject_registrations(root / ".agents", ["mcp_config.json"], ["plugins"])


def _check_profile_tools(kind, root):
    check_workspace_tools(kind, root)
    if kind == "cursor":
        for name in ("home/.cursor", "cursor"):
            _reject_registrations(root / name, ["mcp.json"])
    elif kind == "antigravity":
        for name in ("home/.gemini/config", "home/.gemini/antigravity-cli"):
            _reject_registrations(root / name, ["mcp_config.json"], ["plugins"])
    elif kind == "opencode":
        for name in ("xdg/config/opencode", "opencode"):
            _reject_registrations(
                root / name, ["config.json", "opencode.json", "opencode.jsonc"], ["plugin", "plugins"],
            )


def profile_directory(path, create, kind):
    if not isinstance(path, str) or "\0" in path or ".." in re.split(r"[/\\]", path) or not os.path.isabs(path):
        raise TypeError("Expected an absolute isolation.profileDir without NUL or parent traversal")
    root = Path(path)
    home = Path.home().resolve()
    host_dirs = [home / name for name in (".codex", ".claude", ".cursor", ".gemini", ".config/opencode")]
    for key in _CONFIG_KEYS.values():
        value = os.environ.get(key)
        if value and os.path.isabs(value):
            host_dirs.append(Path(value))
    protected = [home, Path.cwd(), Path(tempfile.gettempdir()).resolve()]
    if (root == root.parent or any(item.is_relative_to(root) for item in protected)
            or any(root.is_relative_to(item.resolve()) for item in host_dirs)):
        raise TypeError("Expected a dedicated app-owned isolation.profileDir")
    if not directory_path(root, create):
        return str(root)
    _check_tree(root)
    _check_profile_tools(kind, root)
    _directory(root, create, private=True)
    for name in _DIRECTORIES:
        _directory(root / name, create, private=True)
    config = root / "codex/config.toml"
    metadata = _inspect(config)
    # Codex merges tables, so an empty table override cannot erase saved tools.
    if metadata:
        if (not stat.S_ISREG(metadata.st_mode) or metadata.st_size != len(_CODEX_CONFIG)
                or config.read_bytes() != _CODEX_CONFIG):
            raise TypeError("Unexpected configuration in managed Codex profile")
    elif create:
        with os.fdopen(os.open(config, os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600), "wb") as stream:
            stream.write(_CODEX_CONFIG)
    return str(root)


def _env_key(name):
    if not isinstance(name, str) or not name or "=" in name or "\0" in name:
        raise TypeError("Invalid environment variable name")
    return name.upper() if os.name == "nt" else name


def _locations(root, kind):
    env = {
        "HOME": str(root / "home"), "TMPDIR": str(root / "tmp"),
        "XDG_CONFIG_HOME": str(root / "xdg/config"), "XDG_DATA_HOME": str(root / "xdg/data"),
        "XDG_CACHE_HOME": str(root / "xdg/cache"),
    }
    if os.name == "nt":
        env.update(USERPROFILE=env["HOME"], APPDATA=env["XDG_CONFIG_HOME"], LOCALAPPDATA=env["XDG_DATA_HOME"],
                   TMP=env["TMPDIR"], TEMP=env["TMPDIR"])
    if kind in _CONFIG_KEYS:
        env[_CONFIG_KEYS[kind]] = str(root / kind)
    if kind == "opencode":
        env.update(OPENCODE_DISABLE_PROJECT_CONFIG="1", OPENCODE_DISABLE_DEFAULT_PLUGINS="1")
    if kind == "antigravity":
        env["AGY_CLI_FORCE_FILE_TOKEN_STORAGE"] = "true"
    return env


def _isolated_profile(config, kind, overrides, create):
    if not isinstance(config, dict):
        raise UnsupportedCapabilityError("isolated-app")
    if config.get("allowHostAuthFallback", False) is not False or config.get("disableGlobalMcp", True) is not True:
        raise TypeError("An isolated profile cannot inherit host auth or global MCP")
    if kind == "cursor" and sys.platform == "darwin" and config.get("isolatedKeychain") is not True:
        raise UnsupportedCapabilityError("Cursor requires a caller-isolated macOS Keychain")

    base = config.get("baseEnvKeys", _BASELINE)
    extra = config.get("envAllowlist", [])
    if (not isinstance(base, list) or not isinstance(extra, list)
            or any(_env_key(name) not in _BASELINE for name in base)):
        raise TypeError("Invalid isolated environment allowlist")
    keys = [_env_key(name) for name in base + extra]
    env = {key: os.environ[key] for key in keys if key in os.environ}
    for source in (config.get("envOverrides", {}), overrides):
        for name, value in source.items():
            key = _env_key(name)
            if value is None:
                env.pop(key, None)
            elif not isinstance(value, str) or "\0" in value:
                raise TypeError("Invalid environment variable value")
            else:
                env[key] = value
    if kind == "opencode" and ("OPENCODE_CONFIG" in env or "OPENCODE_CONFIG_CONTENT" in env):
        raise TypeError("Unmanaged OpenCode configuration in isolated launch")
    root = profile_directory(config.get("profileDir"), create, kind)
    env.update(_locations(Path(root), kind))
    return {"profileDir": root, "env": env}


def prepare_isolated_profile(config: dict, adapter_or_kind="custom", env_overrides=None) -> dict:
    kind = adapter_or_kind if isinstance(adapter_or_kind, str) else adapter_or_kind.kind
    return _isolated_profile(config, kind, env_overrides or {}, True)


def create_isolated_sign_in_spec(adapter_or_kind, isolation: dict, profile: dict | None = None) -> dict:
    """Describe a sign-in launch without creating a profile or running a command."""
    from .adapters import get_builtin_adapter

    adapter = get_builtin_adapter(adapter_or_kind) if isinstance(adapter_or_kind, str) else adapter_or_kind
    profile = profile or {}
    defaults = {
        "codex": ["login"], "claude": ["auth", "login"], "opencode": ["auth", "login"],
        "cursor": ["login"], "antigravity": ["login"],
    }
    args = profile.get("signInArgs", defaults.get(adapter.kind))
    explicit_command = profile.get("command")
    if explicit_command == "" or (explicit_command is None and not adapter.command and adapter.kind != "cursor") or args is None:
        raise UnsupportedCapabilityError("signIn")
    prepared = _isolated_profile(isolation, adapter.kind, profile.get("env", {}), False)
    command = explicit_command if explicit_command is not None else adapter.resolve_command(profile, prepared["env"])
    if not command:
        raise UnsupportedCapabilityError("signIn")
    return {**prepared, "command": command, "args": [*profile.get("commandArgs", []), *args],
            "cwd": prepared["profileDir"]}


def launch_environment(kind, profile, config, cwd=None):
    overrides = {**profile.get("env", {}), **config.get("envOverrides", {})}
    if "isolation" not in config:
        return lambda: {"envOverrides": overrides.copy()}
    prepared = prepare_isolated_profile(config["isolation"], kind, overrides)
    if cwd:
        check_workspace_tools(kind, cwd)

    def prepare():
        # Earlier probes and lazy launches can leave a previously safe path untrusted.
        profile_directory(prepared["profileDir"], True, kind)
        if cwd:
            check_workspace_tools(kind, cwd)
        return {"clearEnv": True, "envOverrides": prepared["env"].copy()}

    return prepare


_UNMANAGED = {
    "codex": r"^(?:-[cp]|--(?:config|profile|enable|remote)(?:=|$))",
    "claude": r"^--(?:mcp-config|plugin-dir|plugin-url|settings|setting-sources)(?:=|$)",
    "antigravity": r"^--(?:app[-_]data[-_]dir|cli[-_]dir[-_]name|ide[-_]mcp[-_]port|settings)(?:=|$)",
    "opencode": r"^--(?:attach|server)(?:=|$)",
}


def session_environment(kind, config):
    trust = config["options"]["trustProfile"]
    profile = config.get("profile", {})
    if (trust != "host-workspace" and not (trust == "isolated-app" and config.get("isolation") is not None)
            and not (trust == "external-sandbox" and callable(config.get("spawnTransport")))):
        raise UnsupportedCapabilityError(trust)
    if "isolation" in config and kind in _UNMANAGED:
        if any(re.match(_UNMANAGED[kind], arg) for arg in profile.get("extraArgs", [])):
            raise TypeError("Unmanaged CLI configuration in isolated profile")
    return launch_environment(kind, profile, config, config["cwd"])
