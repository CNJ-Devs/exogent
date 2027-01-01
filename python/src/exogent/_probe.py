"""Provider-agnostic executable lookup, ANSI/zero-width stripping, and cached CLI help probing."""

from __future__ import annotations

import asyncio
import math
import os
import re
import subprocess
import time
from collections.abc import Mapping, Sequence
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any
from weakref import WeakKeyDictionary

from .process import spawn_process_group, stop_process_group, wait_for_exit

_ANSI = re.compile(r"\x1b(?:\[[0-9;?]*[ -/]*[@-~]|\][^\x07\x1b]*(?:\x07|\x1b\\)|[@-Z\\-_])")
_ZERO_WIDTH = re.compile(r"[\u200B-\u200D\uFEFF]")
_HELP_MAX_BYTES = 512 * 1024
_DEFAULT_HELP_TIMEOUT_MS = 3000
_DEFAULT_FAILURE_BACKOFF_MS = 30_000
_HELP_STOP_GRACE_MS = 200
_MAX_CACHE_ENTRIES = 256
_USAGE_OR_HELP_OUTPUT = re.compile(
    r"\b(?:usage:|options:|flags:|commands:|unknown (?:sub)?command|unrecognized (?:sub)?command|"
    r"invalid (?:sub)?command|no such (?:sub)?command|unknown (?:option|flag)|unrecognized arguments?|"
    r"unsupported (?:option|flag))\b",
    re.I,
)

_help_cache: dict[tuple, dict[str, str]] = {}
_negative_help_cache: dict[tuple, tuple[dict[str, str], float, float]] = {}
_in_flight_help_probes: WeakKeyDictionary[asyncio.AbstractEventLoop, dict[tuple, _InFlightHelpProbe]] = WeakKeyDictionary()
_help_cache_epoch = 0


def _now_ms() -> float:
    return time.monotonic() * 1000.0


def _resolve_failure_backoff_ms(value: int | float | None) -> float:
    if value is None:
        return float(_DEFAULT_FAILURE_BACKOFF_MS)
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        return float(_DEFAULT_FAILURE_BACKOFF_MS)
    fval = float(value)
    return fval if math.isfinite(fval) and fval >= 0 else float(_DEFAULT_FAILURE_BACKOFF_MS)


def _get_negative_cache(
    key: tuple,
    cache_non_zero: bool,
    requested_backoff_ms: float,
) -> dict[str, str] | None:
    if requested_backoff_ms <= 0:
        return None
    cached = _negative_help_cache.get(key)
    if cached is None:
        return None
    outcome, recorded_ms, backoff_ms = cached
    now = _now_ms()
    effective_backoff_ms = min(backoff_ms, requested_backoff_ms)
    if now < recorded_ms or now - recorded_ms >= effective_backoff_ms:
        if now < recorded_ms or now - recorded_ms >= backoff_ms:
            _negative_help_cache.pop(key, None)
        return None
    # Strict non-zero runtime failures (`status == "failed"`) apply only when `cache_non_zero=False`.
    if outcome["status"] == "failed" and cache_non_zero:
        return None
    return dict(outcome)


def _set_negative_cache(key: tuple, outcome: dict[str, str], backoff_ms: float) -> None:
    if backoff_ms <= 0:
        return
    if key in _negative_help_cache:
        _negative_help_cache.pop(key, None)
    elif len(_negative_help_cache) >= _MAX_CACHE_ENTRIES:
        _negative_help_cache.pop(next(iter(_negative_help_cache)))
    _negative_help_cache[key] = (dict(outcome), _now_ms(), backoff_ms)


def _set_positive_cache(key: tuple, entry: dict[str, str]) -> None:
    _negative_help_cache.pop(key, None)
    if key in _help_cache:
        _help_cache.pop(key, None)
    elif len(_help_cache) >= _MAX_CACHE_ENTRIES:
        _help_cache.pop(next(iter(_help_cache)))
    _help_cache[key] = entry


def _classify_help_exit(
    command_path: str,
    returncode: int | None,
    text: str,
    cache_non_zero: bool,
) -> dict[str, str]:
    if os.name != "nt" and returncode is not None and returncode < 0:
        return {"status": "unavailable"}
    # Treat an empty non-zero exit (e.g. unknown probe) as unprobed instead of caching a failure.
    if returncode != 0 and not text.strip():
        return {"status": "empty_failure"}
    # Never permanently cache transient non-zero runtime errors (e.g. ENOSPC) when strict help probing is requested.
    if returncode != 0 and not cache_non_zero and _USAGE_OR_HELP_OUTPUT.search(text) is None:
        return {"status": "failed", "text": text}
    return {"status": "ok", "commandPath": command_path, "text": text}


@dataclass(eq=False)
class _AsyncProbeWaiter:
    cache_non_zero: bool
    failure_backoff_ms: float
    future: asyncio.Future
    settled: bool = False
    timer_handle: asyncio.TimerHandle | None = None
    signal_task: asyncio.Task | None = None

    def cleanup(self) -> None:
        if self.timer_handle is not None:
            self.timer_handle.cancel()
            self.timer_handle = None
        if self.signal_task is not None and not self.signal_task.done():
            self.signal_task.cancel()
        self.signal_task = None


@dataclass(eq=False)
class _InFlightHelpProbe:
    epoch: int
    key: tuple
    task: asyncio.Task
    stop_event: asyncio.Event
    stop_reason: list[str | None]
    waiters: set[_AsyncProbeWaiter] = field(default_factory=set)
    aborted_by_waiters: bool = False

    def stop(self, reason: str) -> None:
        if self.stop_reason[0] is None:
            self.stop_reason[0] = reason
        self.stop_event.set()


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
    outcome = _classify_help_exit(command_path, proc.returncode, text, cache_non_zero)
    if outcome["status"] != "ok":
        return outcome
    entry = {"commandPath": outcome["commandPath"], "text": outcome["text"]}
    _set_positive_cache(key, entry)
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


async def _read_bounded(stream: asyncio.StreamReader, limit: int) -> bytes:
    chunks: list[bytes] = []
    collected = 0
    while True:
        chunk = await stream.read(65536)
        if not chunk:
            break
        if collected < limit:
            take = chunk[: limit - collected]
            chunks.append(take)
            collected += len(take)
    return b"".join(chunks)


async def _wait_child_io(child: asyncio.subprocess.Process) -> tuple[int, bytes, bytes]:
    tasks = [
        asyncio.create_task(wait_for_exit(child)),
        asyncio.create_task(_read_bounded(child.stdout, _HELP_MAX_BYTES)),
        asyncio.create_task(_read_bounded(child.stderr, _HELP_MAX_BYTES)),
    ]
    try:
        code, raw_stdout, raw_stderr = await asyncio.gather(*tasks)
        return code, raw_stdout, raw_stderr
    except BaseException:
        for t in tasks:
            if not t.done():
                t.cancel()
        await asyncio.gather(*tasks, return_exceptions=True)
        raise


async def _run_help_probe_process(
    command_path: str,
    args: Sequence[str],
    env: Mapping[str, str],
    cwd: str,
    stop_event: asyncio.Event,
    stop_reason: list[str | None],
) -> dict[str, Any]:
    spec = {
        "command": command_path,
        "args": list(args),
        "cwd": cwd,
        "clearEnv": True,
        "envOverrides": dict(env),
    }
    try:
        child = await spawn_process_group(spec)
    except OSError:
        return {"commandPath": command_path, "kind": "unavailable", "returncode": None, "text": ""}
    except asyncio.CancelledError:
        return {"commandPath": command_path, "kind": stop_reason[0] or "aborted", "returncode": None, "text": ""}

    io_task: asyncio.Task | None = None
    stop_wait_task: asyncio.Task | None = None
    try:
        child.stdin.close()
        if stop_event.is_set():
            await stop_process_group(child, grace_ms=_HELP_STOP_GRACE_MS)
            return {"commandPath": command_path, "kind": stop_reason[0] or "aborted", "returncode": None, "text": ""}

        io_task = asyncio.create_task(_wait_child_io(child))
        stop_wait_task = asyncio.create_task(stop_event.wait())
        done, _ = await asyncio.wait((io_task, stop_wait_task), return_when=asyncio.FIRST_COMPLETED)
        if stop_wait_task in done and not io_task.done():
            io_task.cancel()
            await asyncio.gather(io_task, return_exceptions=True)
            await stop_process_group(child, grace_ms=_HELP_STOP_GRACE_MS)
            return {"commandPath": command_path, "kind": stop_reason[0] or "aborted", "returncode": None, "text": ""}
        if not stop_wait_task.done():
            stop_wait_task.cancel()
            await asyncio.gather(stop_wait_task, return_exceptions=True)
        returncode, raw_stdout, raw_stderr = await io_task
        stdout = raw_stdout.decode("utf-8", errors="replace")
        stderr = raw_stderr.decode("utf-8", errors="replace")
        combined = "\n".join(part for part in (stdout, stderr) if part)
        return {
            "commandPath": command_path,
            "kind": "exited",
            "returncode": returncode,
            "text": strip_ansi(combined),
        }
    except BaseException:
        for t in (io_task, stop_wait_task):
            if t is not None and not t.done():
                t.cancel()
        pending = [t for t in (io_task, stop_wait_task) if t is not None]
        if pending:
            await asyncio.gather(*pending, return_exceptions=True)
        await stop_process_group(child, grace_ms=_HELP_STOP_GRACE_MS)
        raise


def _finish_in_flight_probe(
    loop_map: dict[tuple, _InFlightHelpProbe],
    entry: _InFlightHelpProbe,
) -> None:
    if loop_map.get(entry.key) is entry:
        loop_map.pop(entry.key, None)
    active_waiters = list(entry.waiters)
    entry.waiters.clear()
    for waiter in active_waiters:
        waiter.settled = True
        waiter.cleanup()

    if entry.task.cancelled() or entry.task.exception() is not None:
        if entry.aborted_by_waiters:
            for waiter in active_waiters:
                if not waiter.future.done():
                    waiter.future.set_result({"status": "aborted"})
        else:
            max_backoff = max((w.failure_backoff_ms for w in active_waiters), default=0.0)
            if entry.epoch == _help_cache_epoch:
                _set_negative_cache(entry.key, {"status": "unavailable"}, max_backoff)
            for waiter in active_waiters:
                if not waiter.future.done():
                    waiter.future.set_result({"status": "unavailable"})
        return

    raw = entry.task.result()
    kind = raw["kind"]
    if kind == "aborted" or entry.aborted_by_waiters:
        for waiter in active_waiters:
            if not waiter.future.done():
                waiter.future.set_result({"status": "aborted"})
        return
    if kind == "timed_out":
        max_backoff = max((w.failure_backoff_ms for w in active_waiters), default=0.0)
        if entry.epoch == _help_cache_epoch:
            _set_negative_cache(entry.key, {"status": "timed_out"}, max_backoff)
        for waiter in active_waiters:
            if not waiter.future.done():
                waiter.future.set_result({"status": "timed_out"})
        return
    if kind == "unavailable":
        max_backoff = max((w.failure_backoff_ms for w in active_waiters), default=0.0)
        if entry.epoch == _help_cache_epoch:
            _set_negative_cache(entry.key, {"status": "unavailable"}, max_backoff)
        for waiter in active_waiters:
            if not waiter.future.done():
                waiter.future.set_result({"status": "unavailable"})
        return

    positive_result: dict[str, str] | None = None
    negative_outcome: dict[str, str] | None = None
    max_neg_backoff = 0.0
    resolved: list[tuple[_AsyncProbeWaiter, dict[str, str]]] = []
    for waiter in active_waiters:
        outcome = _classify_help_exit(raw["commandPath"], raw["returncode"], raw["text"], waiter.cache_non_zero)
        resolved.append((waiter, outcome))
        if outcome["status"] == "ok":
            if positive_result is None:
                positive_result = {"commandPath": outcome["commandPath"], "text": outcome["text"]}
        else:
            if negative_outcome is None:
                negative_outcome = outcome
            max_neg_backoff = max(max_neg_backoff, waiter.failure_backoff_ms)

    if entry.epoch == _help_cache_epoch:
        if positive_result is not None:
            _set_positive_cache(entry.key, positive_result)
        elif negative_outcome is not None:
            _set_negative_cache(entry.key, negative_outcome, max_neg_backoff)

    for waiter, outcome in resolved:
        if not waiter.future.done():
            waiter.future.set_result(outcome)


async def probe_cli_help_outcome_async(
    command: str,
    help_args: Sequence[str],
    *,
    command_args: Sequence[str] = (),
    env: Mapping[str, str] | None = None,
    cwd: str | None = None,
    timeout_ms: int = _DEFAULT_HELP_TIMEOUT_MS,
    cache_non_zero: bool = True,
    signal: asyncio.Event | None = None,
    failure_backoff_ms: int = _DEFAULT_FAILURE_BACKOFF_MS,
) -> dict[str, str]:
    """Run a non-blocking, process-group-isolated CLI help probe with bounded failure backoff and cancellation support."""
    if signal is not None and signal.is_set():
        return {"status": "aborted"}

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

    resolved_backoff_ms = _resolve_failure_backoff_ms(failure_backoff_ms)
    neg_cached = _get_negative_cache(key, cache_non_zero, resolved_backoff_ms)
    if neg_cached is not None:
        return neg_cached

    effective_cwd = cwd if cwd is not None else os.getcwd()
    if cwd is not None and not os.path.isdir(cwd):
        return {"status": "unavailable"}

    effective_timeout_ms = timeout_ms if timeout_ms > 0 else _DEFAULT_HELP_TIMEOUT_MS
    loop = asyncio.get_running_loop()
    loop_map = _in_flight_help_probes.setdefault(loop, {})

    entry = loop_map.get(key)
    if entry is None:
        epoch = _help_cache_epoch
        stop_event = asyncio.Event()
        stop_reason: list[str | None] = [None]
        task = asyncio.create_task(
            _run_help_probe_process(
                command_path,
                [*command_args, *help_args],
                effective_env,
                effective_cwd,
                stop_event,
                stop_reason,
            ),
        )
        entry = _InFlightHelpProbe(
            epoch=epoch,
            key=key,
            task=task,
            stop_event=stop_event,
            stop_reason=stop_reason,
        )
        loop_map[key] = entry
        task.add_done_callback(lambda _done, lm=loop_map, e=entry: _finish_in_flight_probe(lm, e))

    future: asyncio.Future = loop.create_future()
    waiter = _AsyncProbeWaiter(
        cache_non_zero=cache_non_zero,
        failure_backoff_ms=resolved_backoff_ms,
        future=future,
    )

    def leave(reason: str) -> None:
        if waiter.settled:
            return
        waiter.settled = True
        waiter.cleanup()
        entry.waiters.discard(waiter)

        if not entry.waiters:
            if loop_map.get(key) is entry:
                loop_map.pop(key, None)
            if reason == "aborted":
                entry.aborted_by_waiters = True
            entry.stop(reason)

            def resolve_after_reap(_done: asyncio.Task) -> None:
                if (
                    reason == "timed_out"
                    and not entry.aborted_by_waiters
                    and entry.epoch == _help_cache_epoch
                    and not entry.task.cancelled()
                    and entry.task.exception() is None
                    and entry.task.result()["kind"] == "timed_out"
                ):
                    _set_negative_cache(key, {"status": "timed_out"}, resolved_backoff_ms)
                if not future.done():
                    future.set_result({"status": reason})

            if entry.task.done():
                resolve_after_reap(entry.task)
            else:
                entry.task.add_done_callback(resolve_after_reap)
            return

        if not future.done():
            future.set_result({"status": reason})

    entry.waiters.add(waiter)
    waiter.timer_handle = loop.call_later(effective_timeout_ms / 1000.0, leave, "timed_out")
    if signal is not None:
        signal_task = asyncio.create_task(signal.wait())
        waiter.signal_task = signal_task

        def on_signal_done(done_task: asyncio.Task) -> None:
            if not done_task.cancelled() and done_task.exception() is None:
                leave("aborted")

        signal_task.add_done_callback(on_signal_done)

    try:
        return await future
    except asyncio.CancelledError:
        wait_for_reap = False
        if not waiter.settled:
            waiter.settled = True
            waiter.cleanup()
            entry.waiters.discard(waiter)
            if not entry.waiters:
                if loop_map.get(key) is entry:
                    loop_map.pop(key, None)
                entry.aborted_by_waiters = True
                entry.stop("aborted")
                wait_for_reap = True
        elif not entry.waiters and not entry.task.done() and entry.stop_reason[0] is not None:
            wait_for_reap = True
        if wait_for_reap:
            while not entry.task.done():
                try:
                    await asyncio.shield(entry.task)
                except asyncio.CancelledError:
                    pass
        raise


async def probe_cli_help_async(
    command: str,
    help_args: Sequence[str],
    *,
    command_args: Sequence[str] = (),
    env: Mapping[str, str] | None = None,
    cwd: str | None = None,
    timeout_ms: int = _DEFAULT_HELP_TIMEOUT_MS,
    signal: asyncio.Event | None = None,
    failure_backoff_ms: int = _DEFAULT_FAILURE_BACKOFF_MS,
) -> dict[str, str] | None:
    """Run a non-blocking, cached CLI help probe. Returns None when absent, timed out, aborted, or failing."""
    outcome = await probe_cli_help_outcome_async(
        command,
        help_args,
        command_args=command_args,
        env=env,
        cwd=cwd,
        timeout_ms=timeout_ms,
        signal=signal,
        failure_backoff_ms=failure_backoff_ms,
    )
    if outcome["status"] != "ok":
        return None
    return {"commandPath": outcome["commandPath"], "text": outcome["text"]}


def clear_cli_help_cache() -> None:
    global _help_cache_epoch
    _help_cache_epoch += 1
    _help_cache.clear()
    _negative_help_cache.clear()
    _in_flight_help_probes.clear()
