"""Provider-agnostic quota probing helpers, normalization primitives, and bounded subprocess runner."""

from __future__ import annotations

import asyncio
import math
import os
import re
from datetime import datetime, timezone
from typing import Any

from ._cli import run_cli
from ._probe import (
    merge_probe_env, probe_cli_help_outcome_async, probe_cli_help_outcome_sync,
    resolve_executable_path, strip_ansi,
)
from .core import classify_cli_error, parse_cli_envelopes, recognize_cli_error
from .isolation import launch_environment

DEFAULT_QUOTA_TIMEOUT_MS = 15_000
_QUOTA_OUTPUT_LIMIT = 512 * 1024
_UNKNOWN_COMMAND = re.compile(
    r"\b(?:unknown|unrecognized|invalid)\s+(?:sub)?command\b|\bno such (?:sub)?command\b|\bunknown command\b",
    re.I,
)


def _is_finite_number(value: Any) -> bool:
    if not isinstance(value, (int, float)) or isinstance(value, bool):
        return False
    try:
        return math.isfinite(float(value))
    except OverflowError:
        return False


def now_iso() -> str:
    return datetime.now(timezone.utc).isoformat(timespec="milliseconds").replace("+00:00", "Z")


def is_quota_aborted(options: dict | None = None) -> bool:
    if not options:
        return False
    signal = options.get("signal")
    return bool(signal is not None and signal.is_set())


def validate_quota_options(options: dict | None = None) -> None:
    if not options:
        return
    if "timeoutMs" in options and options["timeoutMs"] is not None:
        timeout_ms = options["timeoutMs"]
        if type(timeout_ms) is not int or not 1 <= timeout_ms <= 0x7FFFFFFF:
            raise ValueError("Invalid timeoutMs")
    if "days" in options and options["days"] is not None:
        days = options["days"]
        if type(days) is not int or not 0 <= days <= 0x7FFFFFFF:
            raise ValueError("Invalid days")


def format_balance(value: Any) -> str | None:
    if value is None or isinstance(value, bool):
        return None
    if isinstance(value, (int, float)):
        try:
            fval = float(value)
        except OverflowError:
            return None
        if not math.isfinite(fval):
            return None
        if isinstance(value, float) and fval.is_integer():
            return str(int(fval))
        return str(value)
    if isinstance(value, str):
        return non_empty_string(value)
    return None


def parse_json_envelopes_safe(stdout: str) -> list[dict]:
    try:
        return parse_cli_envelopes(stdout)
    except (ValueError, OverflowError, RecursionError):
        return []


def clamp_percent(value: Any) -> float | None:
    if not _is_finite_number(value):
        return None
    return min(100.0, max(0.0, float(value)))


def round_percent(value: float) -> int | float:
    clamped = min(100.0, max(0.0, float(value)))
    rounded = math.floor(clamped * 10.0 + 0.5) / 10.0
    if rounded == 0.0:
        return 0
    return int(rounded) if rounded.is_integer() else rounded


def complement_percent(percent: int | float) -> int | float:
    return round_percent(100.0 - float(percent))


def finite_non_negative(value: Any) -> int | float | None:
    if not _is_finite_number(value) or value < 0:
        return None
    return value


def non_empty_string(value: Any) -> str | None:
    if not isinstance(value, str):
        return None
    trimmed = value.strip()
    return trimmed if trimmed else None


def epoch_to_iso(value: Any) -> str | None:
    if isinstance(value, str):
        return non_empty_string(value)
    if not _is_finite_number(value) or value <= 0:
        return None
    seconds = float(value) / 1000.0 if value >= 1e12 else float(value)
    try:
        dt = datetime.fromtimestamp(seconds, tz=timezone.utc)
    except (OverflowError, OSError, ValueError):
        return None
    return dt.isoformat(timespec="milliseconds").replace("+00:00", "Z")


def format_window_duration(minutes: Any) -> tuple[str, str] | None:
    if not _is_finite_number(minutes) or minutes <= 0:
        return None
    mins = int(math.floor(float(minutes) + 0.5))
    if mins == 300:
        return ("5h", "5-hour limit")
    if mins == 1440:
        return ("daily", "Daily limit")
    if mins == 10080:
        return ("weekly", "Weekly limit")
    if mins == 43200:
        return ("monthly", "Monthly limit")
    if mins % 10080 == 0:
        weeks = mins // 10080
        return (f"{weeks}w", f"{weeks}-week limit")
    if mins % 1440 == 0:
        days = mins // 1440
        return (f"{days}d", f"{days}-day limit")
    if mins % 60 == 0:
        hours = mins // 60
        return (f"{hours}h", f"{hours}-hour limit")
    return (f"{mins}m", f"{mins}-minute limit")


def slugify_window_id(*parts: str | None) -> str:
    joined = "-".join(part.strip() for part in parts if isinstance(part, str) and part.strip())
    slug = re.sub(r"[^a-z0-9]+", "-", joined.lower()).strip("-")
    return slug or "quota"


def is_unknown_subcommand_text(text: str) -> bool:
    return _UNKNOWN_COMMAND.search(text) is not None


def quota_unsupported(adapter: str, note: str, checked_at: str | None = None) -> dict:
    return {
        "adapter": adapter,
        "status": "unsupported",
        "kind": "unsupported",
        "checkedAt": checked_at or now_iso(),
        "windows": [],
        "note": note,
    }


def quota_unavailable(
    adapter: str,
    kind: str,
    error: str = "CLI unavailable.",
    checked_at: str | None = None,
) -> dict:
    return {
        "adapter": adapter,
        "status": "unavailable",
        "kind": kind,
        "checkedAt": checked_at or now_iso(),
        "windows": [],
        "error": error,
    }


def quota_needs_auth(
    adapter: str,
    kind: str,
    error: str = "Authentication required.",
    checked_at: str | None = None,
) -> dict:
    return {
        "adapter": adapter,
        "status": "needs_auth",
        "kind": kind,
        "checkedAt": checked_at or now_iso(),
        "windows": [],
        "error": error,
    }


def quota_error(
    adapter: str,
    kind: str,
    error: str = "Executor process failed.",
    checked_at: str | None = None,
) -> dict:
    return {
        "adapter": adapter,
        "status": "error",
        "kind": kind,
        "checkedAt": checked_at or now_iso(),
        "windows": [],
        "error": error,
    }


def classify_quota_diagnostic(
    adapter: str,
    kind: str,
    diagnostic: Any,
    checked_at: str | None = None,
    unsupported_note: str | None = None,
    fallback_error: str | None = None,
) -> dict:
    ts = checked_at or now_iso()
    text = strip_ansi(diagnostic) if isinstance(diagnostic, str) else ""
    if unsupported_note and text and is_unknown_subcommand_text(text):
        return quota_unsupported(adapter, unsupported_note, ts)
    recognized = recognize_cli_error(diagnostic)
    if recognized:
        if recognized["code"] == "needs_auth":
            return quota_needs_auth(adapter, kind, recognized["message"], ts)
        if recognized["code"] == "transient_network":
            return quota_unavailable(adapter, kind, recognized["message"], ts)
        if recognized["code"] == "unsupported_capability":
            return quota_unsupported(adapter, unsupported_note or recognized["message"], ts)
        return quota_error(adapter, kind, recognized["message"], ts)
    return quota_error(adapter, kind, fallback_error or classify_cli_error(diagnostic)["message"], ts)


def prepare_quota_launch(
    kind: str,
    default_command: str,
    profile: dict,
    options: dict,
    resolve_command=None,
) -> dict | None:
    if profile.get("command") == "":
        return None
    prepare = launch_environment(kind, profile, options)
    cwd = options["isolation"]["profileDir"] if options.get("isolation") else os.getcwd()
    prepared = prepare()
    clear_env = bool(prepared.get("clearEnv"))
    use_custom_base = options.get("isolation") is None and options.get("probeEnv") is not None
    if clear_env:
        command_env = merge_probe_env(None, prepared.get("envOverrides"), True)
    else:
        base_env = options["probeEnv"] if use_custom_base else None
        command_env = merge_probe_env(base_env, prepared.get("envOverrides"), False)

    # Never probe host PATH to rewrite the command when a custom spawnTransport owns execution.
    if profile.get("command") is not None:
        command = profile["command"]
    elif options.get("spawnTransport") is not None:
        command = default_command
    elif resolve_command is not None:
        command = resolve_command(profile, command_env)
    else:
        command = default_command
    if not command:
        return None

    if options.get("spawnTransport") is None and not resolve_executable_path(command, command_env, cwd):
        return None

    spawn_env = {"clearEnv": True, "envOverrides": dict(command_env)} if use_custom_base else prepared
    return {
        "command": command,
        "commandArgs": list(profile.get("commandArgs", ())),
        "cwd": cwd,
        "commandEnv": command_env,
        "spawnEnv": spawn_env,
    }


def probe_quota_help(launch: dict, help_args: list[str] | tuple[str, ...], options: dict) -> dict[str, str]:
    if options.get("cliHelp") is not None:
        return {"status": "ok", "text": options["cliHelp"]}
    if options.get("skipCliProbe") or options.get("spawnTransport") is not None:
        return {"status": "skipped"}
    raw_timeout = options.get("timeoutMs") if options.get("timeoutMs") is not None else DEFAULT_QUOTA_TIMEOUT_MS
    timeout_ms = max(1, min(raw_timeout, 3000))
    outcome = probe_cli_help_outcome_sync(
        launch["command"],
        help_args,
        command_args=launch["commandArgs"],
        env=launch["commandEnv"],
        cwd=launch["cwd"],
        timeout_ms=timeout_ms,
        cache_non_zero=False,
    )
    if outcome["status"] == "ok":
        return {"status": "ok", "text": outcome["text"]}
    if outcome["status"] == "timed_out":
        return {"status": "timed_out"}
    if outcome["status"] == "failed":
        return {"status": "failed", "text": outcome["text"]}
    return {"status": "unavailable"}


async def probe_quota_help_async(
    launch: dict,
    help_args: list[str] | tuple[str, ...],
    options: dict,
) -> dict[str, str]:
    if is_quota_aborted(options):
        return {"status": "aborted"}
    if options.get("cliHelp") is not None:
        return {"status": "ok", "text": options["cliHelp"]}
    if options.get("skipCliProbe") or options.get("spawnTransport") is not None:
        return {"status": "skipped"}
    raw_timeout = options.get("timeoutMs") if options.get("timeoutMs") is not None else DEFAULT_QUOTA_TIMEOUT_MS
    timeout_ms = max(1, min(raw_timeout, 3000))
    outcome = await probe_cli_help_outcome_async(
        launch["command"],
        help_args,
        command_args=launch["commandArgs"],
        env=launch["commandEnv"],
        cwd=launch["cwd"],
        timeout_ms=timeout_ms,
        cache_non_zero=False,
        signal=options.get("signal"),
    )
    if outcome["status"] == "ok":
        return {"status": "ok", "text": outcome["text"]}
    if outcome["status"] == "aborted":
        return {"status": "aborted"}
    if outcome["status"] == "timed_out":
        return {"status": "timed_out"}
    if outcome["status"] == "failed":
        return {"status": "failed", "text": outcome["text"]}
    return {"status": "unavailable"}


async def run_quota_cli(
    launch: dict,
    args: list[str] | tuple[str, ...],
    options: dict,
    default_timeout_ms: int = DEFAULT_QUOTA_TIMEOUT_MS,
) -> dict:
    signal = options.get("signal")
    if signal is not None and signal.is_set():
        return {
            "exitCode": None,
            "stdout": "",
            "stderr": "",
            "timedOut": False,
            "aborted": True,
            "missingExecutable": False,
        }

    timeout_ms = options["timeoutMs"] if options.get("timeoutMs") is not None else default_timeout_ms
    lines: list[str] = []
    collected_bytes = 0

    def collect(text: str) -> None:
        nonlocal collected_bytes
        if collected_bytes >= _QUOTA_OUTPUT_LIMIT:
            return
        collected_bytes += len(text) + 1
        lines.append(text)

    spec = {
        "command": launch["command"],
        "args": [*launch["commandArgs"], *args],
        "cwd": launch["cwd"],
        **launch["spawnEnv"],
    }

    run_task = asyncio.create_task(
        run_cli(spec, transport=options.get("spawnTransport"), timeout_ms=timeout_ms, line=collect),
    )
    abort_task = asyncio.create_task(signal.wait()) if signal is not None else None

    async def cancel_pending() -> None:
        if abort_task is not None and not abort_task.done():
            abort_task.cancel()
        if not run_task.done():
            run_task.cancel()
        pending = [t for t in (abort_task, run_task) if t is not None]
        if pending:
            await asyncio.gather(*pending, return_exceptions=True)

    try:
        if abort_task is not None:
            done, _ = await asyncio.wait((run_task, abort_task), return_when=asyncio.FIRST_COMPLETED)
            if abort_task in done and not run_task.done():
                run_task.cancel()
                await asyncio.gather(run_task, return_exceptions=True)
                return {
                    "exitCode": None,
                    "stdout": "",
                    "stderr": "",
                    "timedOut": False,
                    "aborted": True,
                    "missingExecutable": False,
                }
        exit_info = await run_task
        aborted = bool(signal is not None and signal.is_set())
        return {
            "exitCode": exit_info["exitCode"],
            "stdout": "\n".join(lines),
            "stderr": exit_info["stderr"],
            "timedOut": not aborted and bool(exit_info["stopped"]),
            "aborted": aborted,
            "missingExecutable": False,
        }
    except FileNotFoundError:
        return {
            "exitCode": None,
            "stdout": "",
            "stderr": "",
            "timedOut": False,
            "aborted": False,
            "missingExecutable": True,
        }
    except Exception as exc:
        return {
            "exitCode": None,
            "stdout": "",
            "stderr": str(exc),
            "timedOut": False,
            "aborted": bool(signal is not None and signal.is_set()),
            "missingExecutable": False,
        }
    finally:
        if (abort_task is not None and not abort_task.done()) or not run_task.done():
            cleanup = asyncio.create_task(cancel_pending())
            try:
                await asyncio.shield(cleanup)
            except asyncio.CancelledError:
                await asyncio.shield(cleanup)
                raise
