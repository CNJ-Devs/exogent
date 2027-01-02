"""Cursor / Grok Build subscription quota probe and parsers."""

from __future__ import annotations

import math
import re

from .._invocation import resolve_cursor_command
from .._probe import strip_ansi, strip_zero_width
from .._quota import (
    clamp_percent, classify_quota_diagnostic, complement_percent, epoch_to_iso, format_balance,
    is_quota_aborted, is_unknown_subcommand_text, non_empty_string, now_iso,
    parse_json_envelopes_safe, prepare_quota_launch, probe_quota_help_async, quota_error,
    quota_unavailable, quota_unsupported, round_percent, run_quota_cli, validate_quota_options,
)

_UNSUPPORTED_NOTE = "Cursor CLI does not support the usage subcommand."


def _parse_usage_help(help_text: str) -> tuple[bool, bool]:
    if is_unknown_subcommand_text(help_text):
        return (False, False)
    looks_top_level = (
        re.search(r"(?:^|[\s,])--(?:output-format|sandbox|workspace|permission-mode)\b", help_text) is not None
        and re.search(r"usage:\s*\S+\s+usage\b", help_text, re.I) is None
    )
    if looks_top_level:
        return (False, False)
    confirms_usage = (
        re.search(r"usage:\s*\S+\s+usage\b", help_text, re.I) is not None
        or re.search(r"\busage limit\b", help_text, re.I) is not None
        or re.search(r"(?:^|[\s,])--json\b", help_text) is not None
    )
    if not confirms_usage:
        return (False, False)
    return (True, re.search(r"(?:^|[\s,])--json\b", help_text) is not None)


def _format_period_label(period: str | None) -> str:
    if not period:
        return "Usage limit"
    lower = period.lower()
    if lower == "5h":
        return "5-hour limit"
    return f"{lower[0].upper()}{lower[1:]} limit"


def parse_cursor_quota_json(payload: dict, checked_at: str | None = None) -> dict | None:
    ts = checked_at or now_iso()
    status = non_empty_string(payload.get("status"))
    if status and status.lower() not in ("ok", "success"):
        return None

    plan = non_empty_string(payload.get("plan"))
    raw_used = clamp_percent(payload.get("usedPercent"))
    raw_remaining = clamp_percent(payload.get("remainingPercent"))
    raw_period = non_empty_string(payload.get("period"))
    period = raw_period.lower() if raw_period else None
    resets_at = epoch_to_iso(payload.get("resetsAt"))

    credits = None
    payg = payload.get("payAsYouGo")
    if isinstance(payg, dict):
        mode = non_empty_string(payg.get("mode"))
        if mode and mode.lower() in ("enabled", "unlimited"):
            credits = {"hasCredits": True, "unlimited": mode.lower() == "unlimited"}
            balance = format_balance(payg.get("balance"))
            if balance is not None:
                credits["balance"] = balance

    windows: list[dict] = []
    raw_exhausted = False
    if raw_used is not None or raw_remaining is not None:
        used_percent = round_percent(raw_used) if raw_used is not None else complement_percent(round_percent(raw_remaining))
        remaining_percent = complement_percent(used_percent)
        raw_exhausted = raw_used >= 100.0 if raw_used is not None else raw_remaining <= 0.0
        window_key = period or "monthly"
        entry: dict = {
            "id": window_key,
            "label": _format_period_label(window_key),
            "window": window_key,
            "usedPercent": used_percent,
            "remainingPercent": remaining_percent,
        }
        if resets_at is not None:
            entry["resetsAt"] = resets_at
        windows.append(entry)

    if not windows:
        if plan is not None and payload.get("partialFailure") is None:
            result: dict = {
                "adapter": "cursor",
                "status": "ok",
                "kind": "plan_only",
                "checkedAt": ts,
                "plan": plan,
                "windows": [],
            }
            if credits is not None:
                result["credits"] = credits
            return result
        return None

    result = {
        "adapter": "cursor",
        "status": "ok",
        "kind": "quota",
        "checkedAt": ts,
        "exhausted": raw_exhausted,
        "windows": windows,
    }
    if plan is not None:
        result["plan"] = plan
    if credits is not None:
        result["credits"] = credits
    return result


def parse_cursor_quota_text(raw_text: str, checked_at: str | None = None) -> dict | None:
    ts = checked_at or now_iso()
    clean = strip_zero_width(strip_ansi(raw_text))
    plan_match = re.search(r"^\s*Plan:\s*(.+?)\s*$", clean, re.I | re.M)
    plan = non_empty_string(plan_match.group(1)) if plan_match else None
    reset_match = re.search(r"^\s*(?:Next\s+reset|Resets(?:\s+at)?):\s*(.+?)\s*$", clean, re.I | re.M)
    resets_at = non_empty_string(reset_match.group(1)) if reset_match else None
    limit_match = re.search(
        r"^\s*(Monthly|Weekly|Daily|Hourly|5[- ]?hour|Usage)\s+limit:\s*(\d+(?:\.\d+)?)\s*%(?:\s*(used|remaining))?",
        clean, re.I | re.M,
    )

    windows: list[dict] = []
    raw_exhausted = False
    if limit_match:
        raw_period = limit_match.group(1).lower()
        period = "5h" if re.fullmatch(r"5[- ]?hour", raw_period) else raw_period
        try:
            raw_num = float(limit_match.group(2))
        except (ValueError, OverflowError):
            raw_num = float("nan")
        if math.isfinite(raw_num):
            pct = round_percent(raw_num)
            is_remaining = (limit_match.group(3) or "").lower() == "remaining"
            used_percent = complement_percent(pct) if is_remaining else pct
            remaining_percent = pct if is_remaining else complement_percent(pct)
            raw_exhausted = raw_num <= 0.0 if is_remaining else raw_num >= 100.0
            entry: dict = {
                "id": period,
                "label": _format_period_label(period),
                "window": period,
                "usedPercent": used_percent,
                "remainingPercent": remaining_percent,
            }
            if resets_at is not None:
                entry["resetsAt"] = resets_at
            windows.append(entry)

    if not windows:
        if plan is None:
            return None
        return {
            "adapter": "cursor",
            "status": "ok",
            "kind": "plan_only",
            "checkedAt": ts,
            "plan": plan,
            "windows": [],
        }

    result: dict = {
        "adapter": "cursor",
        "status": "ok",
        "kind": "quota",
        "checkedAt": ts,
        "exhausted": raw_exhausted,
        "windows": windows,
    }
    if plan is not None:
        result["plan"] = plan
    return result


async def probe_quota(profile: dict, options: dict) -> dict:
    validate_quota_options(options)
    checked_at = now_iso()
    if is_quota_aborted(options):
        return quota_error("cursor", "quota", "Quota probe cancelled.", checked_at)
    launch = prepare_quota_launch("cursor", "cursor-agent", profile, options, resolve_cursor_command)
    if launch is None:
        return quota_unavailable("cursor", "quota", "CLI unavailable.", checked_at)

    help_outcome = await probe_quota_help_async(launch, ["usage", "--help"], options)
    if help_outcome["status"] == "aborted":
        return quota_error("cursor", "quota", "Quota probe cancelled.", checked_at)
    if help_outcome["status"] == "timed_out":
        return quota_unavailable("cursor", "quota", "Quota probe timed out.", checked_at)
    if help_outcome["status"] == "unavailable":
        return quota_unavailable("cursor", "quota", "CLI unavailable.", checked_at)
    if help_outcome["status"] == "failed":
        return classify_quota_diagnostic("cursor", "quota", help_outcome["text"], checked_at)

    supports_json = True
    if help_outcome["status"] == "ok":
        supported, supports_json = _parse_usage_help(help_outcome["text"])
        if not supported:
            return quota_unsupported("cursor", _UNSUPPORTED_NOTE, checked_at)

    args = ["usage", "--json"] if supports_json else ["usage"]
    exit_info = await run_quota_cli(launch, args, options)
    if exit_info["aborted"]:
        return quota_error("cursor", "quota", "Quota probe cancelled.", checked_at)
    if exit_info["timedOut"]:
        return quota_unavailable("cursor", "quota", "Quota probe timed out.", checked_at)
    if exit_info["missingExecutable"]:
        return quota_unavailable("cursor", "quota", "CLI unavailable.", checked_at)

    records = parse_json_envelopes_safe(exit_info["stdout"])
    if records:
        payload = records[-1]
        parsed = parse_cursor_quota_json(payload, checked_at)
        if parsed is not None:
            return parsed
        return classify_quota_diagnostic(
            "cursor", "quota", payload, checked_at, _UNSUPPORTED_NOTE,
            "Invalid executor response." if exit_info["exitCode"] == 0 else None,
        )

    if exit_info["exitCode"] == 0:
        parsed_text = parse_cursor_quota_text(exit_info["stdout"], checked_at)
        if parsed_text is not None:
            return parsed_text

    combined = strip_ansi(exit_info["stdout"] + "\n" + exit_info["stderr"]).strip()
    if exit_info["exitCode"] != 0 and re.search(
        r"\b(?:background service|daemon|leader)\b.*\b(?:not running|unavailable|failed|connect)\b",
        combined, re.I,
    ):
        return quota_unavailable("cursor", "quota", "Cursor background service unavailable.", checked_at)
    if exit_info["exitCode"] == 0:
        return quota_error("cursor", "quota", "Invalid executor response.", checked_at)
    return classify_quota_diagnostic("cursor", "quota", combined, checked_at, _UNSUPPORTED_NOTE)
