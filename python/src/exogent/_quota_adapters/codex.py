"""Codex app-server short-lived rate-limit quota probe and parser."""

from __future__ import annotations

import asyncio
import json
import re

from .._probe import strip_ansi
from .._quota import (
    clamp_percent, classify_quota_diagnostic, complement_percent, epoch_to_iso, format_balance,
    format_window_duration, is_quota_aborted, is_unknown_subcommand_text, non_empty_string,
    now_iso, prepare_quota_launch, quota_error, quota_needs_auth, quota_unavailable,
    quota_unsupported, round_percent, slugify_window_id, validate_quota_options,
)
from ..contracts import CLIENT_INFO
from ..process import spawn_process_group, stop_process_group

_CODEX_QUOTA_DEFAULT_TIMEOUT_MS = 5_000
_STDERR_LIMIT = 64 * 1024
_APP_SERVER_UNSUPPORTED_NOTE = "Codex CLI does not support app-server rate-limit queries."
_RATE_LIMITS_UNSUPPORTED_NOTE = "Codex CLI app-server does not support account/rateLimits/read."


def _parse_credits(raw) -> dict | None:
    if not isinstance(raw, dict):
        return None
    credits = {"hasCredits": bool(raw.get("hasCredits")), "unlimited": bool(raw.get("unlimited"))}
    balance = format_balance(raw.get("balance"))
    if balance is not None:
        credits["balance"] = balance
    return credits


def _has_populated_slot(raw) -> bool:
    return isinstance(raw, dict) and clamp_percent(raw.get("usedPercent")) is not None


def _merge_limit_entry(existing: dict, incoming: dict) -> dict:
    return {
        **incoming,
        **existing,
        "primary": existing.get("primary") if _has_populated_slot(existing.get("primary")) else incoming.get("primary"),
        "secondary": existing.get("secondary") if _has_populated_slot(existing.get("secondary")) else incoming.get("secondary"),
        "planType": non_empty_string(existing.get("planType")) or incoming.get("planType"),
        "limitName": non_empty_string(existing.get("limitName")) or incoming.get("limitName"),
        "credits": existing.get("credits") if isinstance(existing.get("credits"), dict) else incoming.get("credits"),
        "rateLimitReachedType": (
            non_empty_string(existing.get("rateLimitReachedType")) or incoming.get("rateLimitReachedType")
        ),
    }


def parse_codex_rate_limits(result: dict, checked_at: str | None = None) -> dict:
    ts = checked_at or now_iso()
    snapshot_by_id: dict[str, dict] = {}

    def add_snapshot(fallback_id: str, raw) -> None:
        if not isinstance(raw, dict):
            return
        limit_id = non_empty_string(raw.get("limitId")) or fallback_id
        existing = snapshot_by_id.get(limit_id)
        snapshot_by_id[limit_id] = _merge_limit_entry(existing, raw) if existing is not None else raw

    add_snapshot("codex", result.get("rateLimits"))
    by_id = result.get("rateLimitsByLimitId")
    if isinstance(by_id, dict):
        for key, value in by_id.items():
            add_snapshot(str(key), value)

    snapshots = list(snapshot_by_id.items())
    if not snapshots:
        return quota_unsupported("codex", "Codex account does not expose subscription rate limits.", ts)

    windows: list[dict] = []
    primary_limit_raw_exhausted = False
    plan = None
    credits = None
    primary_limit_id = snapshots[0][0]

    for limit_id, entry in snapshots:
        if plan is None:
            plan = non_empty_string(entry.get("planType"))
        if credits is None:
            credits = _parse_credits(entry.get("credits"))
        group = non_empty_string(entry.get("limitName")) or non_empty_string(limit_id)

        for slot in ("primary", "secondary"):
            raw_window = entry.get(slot)
            if not isinstance(raw_window, dict):
                continue
            raw_used = clamp_percent(raw_window.get("usedPercent"))
            if raw_used is None:
                continue
            used_percent = round_percent(raw_used)
            remaining_percent = complement_percent(used_percent)
            duration = format_window_duration(raw_window.get("windowDurationMins"))
            win_id = slugify_window_id(limit_id, slot)
            label = duration[1] if duration else ("Primary limit" if slot == "primary" else "Secondary limit")
            resets_at = epoch_to_iso(raw_window.get("resetsAt"))
            normalized: dict = {"id": win_id, "label": label}
            if group is not None:
                normalized["group"] = group
            if duration is not None:
                normalized["window"] = duration[0]
            normalized["usedPercent"] = used_percent
            normalized["remainingPercent"] = remaining_percent
            if resets_at is not None:
                normalized["resetsAt"] = resets_at
            windows.append(normalized)
            if limit_id == primary_limit_id and raw_used >= 100.0:
                primary_limit_raw_exhausted = True

    if not windows and plan is None and credits is None:
        return quota_error("codex", "quota", "Invalid executor response.", ts)

    primary_entry = snapshots[0][1]
    ordinary_allowed = result.get("ordinaryUsageAllowed")
    if isinstance(ordinary_allowed, bool):
        exhausted = not ordinary_allowed
    else:
        exhausted = (
            non_empty_string(primary_entry.get("rateLimitReachedType")) is not None
            or primary_limit_raw_exhausted
        )

    out: dict = {
        "adapter": "codex",
        "status": "ok",
        "kind": "quota" if windows else "plan_only",
        "checkedAt": ts,
        "windows": windows,
    }
    if plan is not None:
        out["plan"] = plan
    if windows:
        out["exhausted"] = exhausted
    if credits is not None:
        out["credits"] = credits
    return out


def _is_unsupported_method_error(error) -> bool:
    if not isinstance(error, dict):
        return False
    if error.get("code") == -32601:
        return True
    data = error.get("data")
    parts = [
        error.get("message"),
        data if isinstance(data, str) else None,
        data.get("message") if isinstance(data, dict) else None,
        data.get("detail") if isinstance(data, dict) else None,
    ]
    detail = " ".join(part for part in parts if isinstance(part, str))
    if re.search(r"\b(?:method not found|unknown method|unsupported method)\b", detail, re.I):
        return True
    return (
        error.get("code") == -32600
        and re.search(r"account/rateLimits/read", detail, re.I) is not None
        and re.search(r"\b(?:unknown variant|expected one of|invalid request)\b", detail, re.I) is not None
    )


def _classify_rpc_error(error, checked_at: str) -> dict:
    if _is_unsupported_method_error(error):
        return quota_unsupported("codex", _RATE_LIMITS_UNSUPPORTED_NOTE, checked_at)
    if isinstance(error, dict) and error.get("codexErrorInfo") == "unauthorized":
        return quota_needs_auth("codex", "quota", "Authentication required.", checked_at)
    return classify_quota_diagnostic("codex", "quota", error, checked_at, _RATE_LIMITS_UNSUPPORTED_NOTE)


async def _run_rate_limits_probe(launch: dict, options: dict, checked_at: str) -> dict:
    signal = options.get("signal")
    if signal is not None and signal.is_set():
        return quota_error("codex", "quota", "Quota probe cancelled.", checked_at)

    timeout_ms = (
        options["timeoutMs"]
        if options.get("timeoutMs") is not None
        else _CODEX_QUOTA_DEFAULT_TIMEOUT_MS
    )
    spec = {
        "command": launch["command"],
        "args": [*launch["commandArgs"], "app-server"],
        "cwd": launch["cwd"],
        **launch["spawnEnv"],
    }

    try:
        child = await spawn_process_group(spec, options.get("spawnTransport"))
    except FileNotFoundError:
        return quota_unavailable("codex", "quota", "CLI unavailable.", checked_at)
    except Exception as exc:
        return classify_quota_diagnostic("codex", "quota", str(exc), checked_at, _APP_SERVER_UNSUPPORTED_NOTE)

    stderr_buf = bytearray()

    async def read_stderr() -> None:
        assert child.stderr is not None
        while chunk := await child.stderr.read(65536):
            stderr_buf.extend(chunk)
            if len(stderr_buf) > _STDERR_LIMIT:
                del stderr_buf[:-_STDERR_LIMIT]

    async def write_frame(frame: dict) -> None:
        assert child.stdin is not None
        child.stdin.write((json.dumps(frame, separators=(",", ":")) + "\n").encode("utf-8"))
        await child.stdin.drain()

    async def exchange() -> dict:
        assert child.stdout is not None
        try:
            await write_frame({
                "id": 1,
                "method": "initialize",
                "params": {"clientInfo": CLIENT_INFO, "capabilities": {}},
            })
        except (BrokenPipeError, ConnectionResetError, OSError):
            pass

        try:
            async for raw_line in child.stdout:
                line = raw_line.decode("utf-8", errors="replace").strip()
                if not line:
                    continue
                try:
                    frame = json.loads(line)
                except (ValueError, OverflowError, RecursionError):
                    return quota_error("codex", "quota", "Invalid executor response.", checked_at)
                if not isinstance(frame, dict) or ("jsonrpc" in frame and frame.get("jsonrpc") != "2.0"):
                    return quota_error("codex", "quota", "Invalid executor response.", checked_at)

                if isinstance(frame.get("method"), str):
                    req_id = frame.get("id")
                    if type(req_id) in (int, str):
                        try:
                            await write_frame({
                                "id": req_id,
                                "error": {"code": -32601, "message": "Method not found"},
                            })
                        except (BrokenPipeError, ConnectionResetError, OSError):
                            pass
                    continue

                if frame.get("id") == 1:
                    if "error" in frame:
                        return _classify_rpc_error(frame["error"], checked_at)
                    if not isinstance(frame.get("result"), dict):
                        return quota_error("codex", "quota", "Invalid executor response.", checked_at)
                    try:
                        await write_frame({"method": "initialized", "params": {}})
                        await write_frame({"id": 2, "method": "account/rateLimits/read", "params": {}})
                    except (BrokenPipeError, ConnectionResetError, OSError):
                        break
                    continue

                if frame.get("id") == 2:
                    if "error" in frame:
                        return _classify_rpc_error(frame["error"], checked_at)
                    if not isinstance(frame.get("result"), dict):
                        return quota_error("codex", "quota", "Invalid executor response.", checked_at)
                    try:
                        return parse_codex_rate_limits(frame["result"], checked_at)
                    except (ValueError, OverflowError, RecursionError):
                        return quota_error("codex", "quota", "Invalid executor response.", checked_at)
        except (ValueError, OverflowError, RecursionError):
            return quota_error("codex", "quota", "Invalid executor response.", checked_at)

        # Give stderr reader a brief window to finish draining after early stdout EOF.
        try:
            await asyncio.wait_for(asyncio.shield(stderr_task), timeout=0.2)
        except (asyncio.TimeoutError, Exception):
            pass
        clean_err = strip_ansi(stderr_buf.decode("utf-8", errors="replace")).strip()
        if is_unknown_subcommand_text(clean_err):
            return quota_unsupported("codex", _APP_SERVER_UNSUPPORTED_NOTE, checked_at)
        if clean_err:
            return classify_quota_diagnostic("codex", "quota", clean_err, checked_at, _APP_SERVER_UNSUPPORTED_NOTE)
        return quota_error("codex", "quota", "Invalid executor response.", checked_at)

    stderr_task = asyncio.create_task(read_stderr())
    exchange_task = asyncio.create_task(exchange())
    abort_task = asyncio.create_task(signal.wait()) if signal is not None else None
    tasks = [task for task in (stderr_task, exchange_task, abort_task) if task is not None]

    async def cleanup() -> None:
        if child.stdin is not None:
            try:
                child.stdin.close()
            except Exception:
                pass
        for task in tasks:
            if not task.done():
                task.cancel()
        await asyncio.gather(*tasks, return_exceptions=True)
        try:
            await stop_process_group(child, grace_ms=500)
        except Exception:
            pass

    try:
        wait_targets = [exchange_task] + ([abort_task] if abort_task is not None else [])
        done, _ = await asyncio.wait(
            wait_targets,
            timeout=timeout_ms / 1000.0,
            return_when=asyncio.FIRST_COMPLETED,
        )
        if not done:
            return quota_unavailable("codex", "quota", "Quota probe timed out.", checked_at)
        if abort_task is not None and abort_task in done and not exchange_task.done():
            return quota_error("codex", "quota", "Quota probe cancelled.", checked_at)
        return await exchange_task
    finally:
        teardown = asyncio.create_task(cleanup())
        try:
            await asyncio.shield(teardown)
        except asyncio.CancelledError:
            await asyncio.shield(teardown)
            raise


async def probe_quota(profile: dict, options: dict) -> dict:
    validate_quota_options(options)
    checked_at = now_iso()
    if is_quota_aborted(options):
        return quota_error("codex", "quota", "Quota probe cancelled.", checked_at)
    launch = prepare_quota_launch("codex", "codex", profile, options)
    if launch is None:
        return quota_unavailable("codex", "quota", "CLI unavailable.", checked_at)
    return await _run_rate_limits_probe(launch, options, checked_at)
