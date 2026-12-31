"""Provider-agnostic executable lookup, ANSI/zero-width stripping, and cached CLI help probing."""

from __future__ import annotations

import os
import re
import subprocess
from collections.abc import Mapping, Sequence
from pathlib import Path

_ANSI = re.compile(r"\x1b(?:\[[0-9;?]*[ -/]*[@-~]|\][^\x07\x1b]*(?:\x07|\x1b\\)|[@-Z\\-_])")
_ZERO_WIDTH = re.compile(r"[\u200B-\u200D\uFEFF]")
_HELP_MAX_BYTES = 512 * 1024
_DEFAULT_HELP_TIMEOUT_MS = 3000
_MAX_CACHE_ENTRIES = 256
_USAGE_OR_HELP_OUTPUT = re.compile(
    r"\b(?:usage:|options:|flags:|commands:|unknown (?:sub)?command|unrecognized (?:sub)?command|"
    r"invalid (?:sub)?command|no such (?:sub)?command|unknown (?:option|flag)|unrecognized arguments?|"
    r"unsupported (?:option|flag))\b",
    re.I,
)

_help_cache: dict[tuple, dict[str, str]] = {}


def strip_ansi(text: str) -> str:
    return _ANSI.sub("", text)


def strip_zero_width(text: str) -> str:
    return _ZERO_WIDTH.sub("", text)


def merge_probe_env(
    base_env: Mapping[str, str] | None = None,
    overrides: Mapping[str, str | None] | None = None,
    clear_env: bool = False,
) -> dict[str, str]:
    result = {} if clear_env else dict(os.environ if base_env is None else base_env)
    if not overrides:
        return result
    for key, value in overrides.items():
        if value is None:
            result.pop(key, None)
        else:
            result[key] = value
    return result


def _windows_extensions(env: Mapping[str, str]) -> list[str]:
    raw = next((v for k, v in env.items() if k.upper() == "PATHEXT"), ".COM;.EXE;.BAT;.CMD")
    return [ext.strip() for ext in raw.split(";") if ext.strip()]


def _try_resolve_executable(candidate: str, is_win: bool) -> str | None:
    try:
        path = Path(candidate)
        if not path.is_file():
            return None
        if not is_win and not os.access(candidate, os.X_OK):
            return None
        try:
            return os.path.realpath(candidate)
        except OSError:
            return os.path.abspath(candidate)
    except OSError:
        return None


def _candidate_paths(base: str, is_win: bool, extensions: Sequence[str]) -> list[str]:
    if not is_win or os.path.splitext(base)[1]:
        return [base]
    return [base, *(base + ext for ext in extensions)]


def resolve_executable_path(
    command: str,
    env: Mapping[str, str] | None = None,
    cwd: str | None = None,
) -> str | None:
    """Resolve an explicit path or PATH entry to a real executable path without spawning."""
    if not isinstance(command, str) or not command.strip() or "\0" in command:
        return None
    effective_env = os.environ if env is None else env
    is_win = os.name == "nt"
    extensions = _windows_extensions(effective_env) if is_win else []
    if "/" in command or "\\" in command:
        base = command if os.path.isabs(command) else os.path.abspath(os.path.join(cwd or os.getcwd(), command))
        for candidate in _candidate_paths(base, is_win, extensions):
            resolved = _try_resolve_executable(candidate, is_win)
            if resolved:
                return resolved
        return None
    path_value = (
        next((v for k, v in effective_env.items() if k.upper() == "PATH"), None)
        if is_win else effective_env.get("PATH")
    )
    if not path_value:
        return None
    for raw_dir in path_value.split(os.pathsep):
        directory = raw_dir.strip('"') if is_win else raw_dir
        if not directory:
            continue
        for candidate in _candidate_paths(os.path.join(directory, command), is_win, extensions):
            resolved = _try_resolve_executable(candidate, is_win)
            if resolved:
                return resolved
    return None


def _cache_key(
    command_path: str,
    command_args: Sequence[str],
    help_args: Sequence[str],
    cwd: str | None = None,
) -> tuple | None:
    try:
        st = os.stat(command_path)
    except OSError:
        return None
    arg0_key = ""
    if command_args:
        first_arg = command_args[0]
        if isinstance(first_arg, str) and first_arg and "\0" not in first_arg:
            arg_path = first_arg if os.path.isabs(first_arg) else os.path.abspath(os.path.join(cwd or os.getcwd(), first_arg))
            try:
                arg_st = os.stat(arg_path)
                if os.path.isfile(arg_path):
                    arg_real = os.path.realpath(arg_path)
                    arg0_key = f"{arg_real}:{arg_st.st_mtime_ns}:{arg_st.st_size}"
            except OSError:
                pass
    return (command_path, st.st_mtime_ns, st.st_size, arg0_key, tuple(command_args), tuple(help_args))


def probe_cli_help_outcome_sync(
    command: str,
    help_args: Sequence[str],
    *,
    command_args: Sequence[str] = (),
    env: Mapping[str, str] | None = None,
    cwd: str | None = None,
    timeout_ms: int = _DEFAULT_HELP_TIMEOUT_MS,
    cache_non_zero: bool = True,
) -> dict[str, str]:
    """Run a bounded, cached CLI help probe and distinguish timeouts/unavailability from empty failures."""
    effective_env = dict(os.environ) if env is None else dict(env)
    command_path = resolve_executable_path(command, effective_env, cwd)
    if not command_path:
        return {"status": "unavailable"}
    key = _cache_key(command_path, command_args, help_args, cwd)
    if key is None:
        return {"status": "unavailable"}
    cached = _help_cache.get(key)
    if cached is not None:
        return {"status": "ok", **cached}
    effective_timeout_ms = timeout_ms if timeout_ms > 0 else _DEFAULT_HELP_TIMEOUT_MS
    try:
        proc = subprocess.run(
            [command_path, *command_args, *help_args],
            stdin=subprocess.DEVNULL,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            timeout=effective_timeout_ms / 1000,
            env=effective_env,
            cwd=cwd,
            check=False,
        )
    except subprocess.TimeoutExpired:
        return {"status": "timed_out"}
    except (OSError, subprocess.SubprocessError):
        return {"status": "unavailable"}
    stdout = (proc.stdout or b"")[:_HELP_MAX_BYTES].decode("utf-8", errors="replace")
    stderr = (proc.stderr or b"")[:_HELP_MAX_BYTES].decode("utf-8", errors="replace")
    combined = "\n".join(part for part in (stdout, stderr) if part)
    text = strip_ansi(combined)
    # Treat an empty non-zero exit (e.g. unknown probe) as unprobed instead of caching a failure.
    if proc.returncode != 0 and not text.strip():
        return {"status": "empty_failure"}
    # Never cache transient non-zero runtime errors (e.g. ENOSPC) when strict help probing is requested.
    if proc.returncode != 0 and not cache_non_zero and _USAGE_OR_HELP_OUTPUT.search(text) is None:
        return {"status": "failed", "text": text}
    entry = {"commandPath": command_path, "text": text}
    if len(_help_cache) >= _MAX_CACHE_ENTRIES:
        _help_cache.pop(next(iter(_help_cache)))
    _help_cache[key] = entry
    return {"status": "ok", **entry}


def probe_cli_help_sync(
    command: str,
    help_args: Sequence[str],
    *,
    command_args: Sequence[str] = (),
    env: Mapping[str, str] | None = None,
    cwd: str | None = None,
    timeout_ms: int = _DEFAULT_HELP_TIMEOUT_MS,
) -> dict[str, str] | None:
    """Run a bounded, cached CLI help probe. Returns None when the binary is absent or fails."""
    outcome = probe_cli_help_outcome_sync(
        command,
        help_args,
        command_args=command_args,
        env=env,
        cwd=cwd,
        timeout_ms=timeout_ms,
    )
    if outcome["status"] != "ok":
        return None
    return {"commandPath": outcome["commandPath"], "text": outcome["text"]}


def clear_cli_help_cache() -> None:
    _help_cache.clear()
