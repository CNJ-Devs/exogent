"""Antigravity (agy) subscription quota probe and parsers."""

from __future__ import annotations

import math
import re

from .._probe import strip_ansi
from .._quota import (
    classify_quota_diagnostic, complement_percent, is_unknown_subcommand_text, non_empty_string,
    now_iso, prepare_quota_launch, probe_quota_help, quota_error, quota_unavailable,
    quota_unsupported, round_percent, run_quota_cli, slugify_window_id, validate_quota_options,
)
from ..core import parse_cli_envelopes

_UNSUPPORTED_NOTE = "Antigravity CLI does not support the usage subcommand."
_PERCENT_COL = re.compile(r"^(\d+(?:\.\d+)?)\s*%$")


def _infer_window(label: str) -> str | None:
    if re.search(r"five\s*hour|\b5h\b", label, re.I):
        return "5h"
    if re.search(r"weekly|\bweek\b", label, re.I):
        return "weekly"
    if re.search(r"monthly|\bmonth\b", label, re.I):
        return "monthly"
    if re.search(r"daily|\bday\b", label, re.I):
        return "daily"
    return None


def _is_exhausted(windows: list[dict]) -> bool | None:
    if not windows:
        return None
    by_group: dict[str, bool] = {}
    for win in windows:
        key = win.get("group") or "__default__"
        rem = win.get("remainingPercent")
        used = win.get("usedPercent")
        bucket_exhausted = (rem is not None and rem <= 0) or (used is not None and used >= 100)
        by_group[key] = by_group.get(key, False) or bucket_exhausted
    return all(by_group.values())


def parse_antigravity_quota_text(raw_text: str, checked_at: str | None = None) -> dict | None:
    ts = checked_at or now_iso()
    windows: list[dict] = []
    seen_ids: set[str] = set()
    for raw_line in re.split(r"\r?\n", raw_text):
        after_cr = raw_line[raw_line.rfind("\r") + 1:] if "\r" in raw_line else raw_line
        line = strip_ansi(after_cr).strip()
        if not line or re.fullmatch(r"quota:?", line, re.I) or re.match(r"^(?:fetching|loading)\b", line, re.I):
            continue

        cols = [part.strip() for part in (line.split("\t") if "\t" in line else re.split(r"\s{2,}", line))]
        pct_index = next((idx for idx, col in enumerate(cols) if _PERCENT_COL.fullmatch(col)), -1)
        if pct_index < 1 or pct_index > 2:
            continue

        match = _PERCENT_COL.fullmatch(cols[pct_index])
        if not match:
            continue
        group = non_empty_string(cols[0]) if pct_index == 2 else None
        label = non_empty_string(cols[pct_index - 1])
        if not label:
            continue
        resets_at = non_empty_string(cols[pct_index + 1]) if pct_index + 1 < len(cols) else None

        pct = round_percent(float(match.group(1)))
        is_used = re.search(r"\bused\b", label, re.I) is not None and re.search(r"\bremaining\b", label, re.I) is None
        remaining_percent = complement_percent(pct) if is_used else pct
        used_percent = pct if is_used else complement_percent(pct)
        window = _infer_window(label)
        base_id = slugify_window_id(group, window or label)
        win_id = base_id
        suffix = 2
        while win_id in seen_ids:
            win_id = f"{base_id}-{suffix}"
            suffix += 1
        seen_ids.add(win_id)

        entry: dict = {"id": win_id, "label": label}
        if group is not None:
            entry["group"] = group
        if window is not None:
            entry["window"] = window
        entry["usedPercent"] = used_percent
        entry["remainingPercent"] = remaining_percent
        if resets_at is not None:
            entry["resetsAt"] = resets_at
        windows.append(entry)

    if not windows:
        return None
    result: dict = {
        "adapter": "antigravity",
        "status": "ok",
        "kind": "quota",
        "checkedAt": ts,
        "windows": windows,
    }
    exhausted = _is_exhausted(windows)
    if exhausted is not None:
        result["exhausted"] = exhausted
    return result


def parse_antigravity_quota_json(payload: dict, checked_at: str | None = None) -> dict | None:
    ts = checked_at or now_iso()
    status = payload.get("status")
    if isinstance(status, str) and status.upper() == "ERROR":
        return None

    command = payload.get("command") if isinstance(payload.get("command"), dict) else None
    data = command.get("data") if command and isinstance(command.get("data"), dict) else None
    groups = data.get("groups") if data and isinstance(data.get("groups"), list) else None

    if groups is not None:
        windows: list[dict] = []
        for raw_group in groups:
            if not isinstance(raw_group, dict):
                continue
            group_name = non_empty_string(raw_group.get("name"))
            buckets = raw_group.get("buckets") if isinstance(raw_group.get("buckets"), list) else []
            for raw_bucket in buckets:
                if not isinstance(raw_bucket, dict):
                    continue
                raw_frac = raw_bucket.get("remaining_fraction")
                if not isinstance(raw_frac, (int, float)) or isinstance(raw_frac, bool) or not math.isfinite(raw_frac):
                    continue
                clamped = min(1.0, max(0.0, float(raw_frac)))
                remaining_percent = round_percent(clamped * 100.0)
                used_percent = complement_percent(remaining_percent)
                window = non_empty_string(raw_bucket.get("window"))
                label = (
                    non_empty_string(raw_bucket.get("name"))
                    or window
                    or non_empty_string(raw_bucket.get("id"))
                    or "Quota"
                )
                win_id = non_empty_string(raw_bucket.get("id")) or slugify_window_id(group_name, window or label)
                resets_at = non_empty_string(raw_bucket.get("reset_time"))
                entry: dict = {"id": win_id, "label": label}
                if group_name is not None:
                    entry["group"] = group_name
                if window is not None:
                    entry["window"] = window
                entry["usedPercent"] = used_percent
                entry["remainingPercent"] = remaining_percent
                if resets_at is not None:
                    entry["resetsAt"] = resets_at
                windows.append(entry)

        result: dict = {
            "adapter": "antigravity",
            "status": "ok",
            "kind": "quota",
            "checkedAt": ts,
            "windows": windows,
        }
        exhausted = _is_exhausted(windows)
        if exhausted is not None:
            result["exhausted"] = exhausted
        return result

    if isinstance(payload.get("response"), str):
        return parse_antigravity_quota_text(payload["response"], ts)
    return None


async def probe_quota(profile: dict, options: dict) -> dict:
    validate_quota_options(options)
    checked_at = now_iso()
    launch = prepare_quota_launch("antigravity", "agy", profile, options)
    if launch is None:
        return quota_unavailable("antigravity", "quota", "CLI unavailable.", checked_at)

    help_text = probe_quota_help(launch, ["usage", "--help"], options)
    if help_text is not None:
        looks_top_level = (
            re.search(r"(?:^|[\s,])--mode\b", help_text) is not None
            and re.search(r"usage:\s*\S+\s+usage\b", help_text, re.I) is None
            and re.search(r"\baccount quota\b", help_text, re.I) is None
        )
        if is_unknown_subcommand_text(help_text) or looks_top_level:
            return quota_unsupported("antigravity", _UNSUPPORTED_NOTE, checked_at)

    supports_json = help_text is None or re.search(r"(?:^|[\s,])--json\b", help_text) is not None
    args = ["usage", "--json"] if supports_json else ["usage"]

    exit_info = await run_quota_cli(launch, args, options)
    if exit_info["aborted"]:
        return quota_error("antigravity", "quota", "Quota probe cancelled.", checked_at)
    if exit_info["timedOut"]:
        return quota_unavailable("antigravity", "quota", "Quota probe timed out.", checked_at)
    if exit_info["missingExecutable"]:
        return quota_unavailable("antigravity", "quota", "CLI unavailable.", checked_at)

    records = parse_cli_envelopes(exit_info["stdout"])
    if records:
        payload = records[-1]
        parsed = parse_antigravity_quota_json(payload, checked_at)
        if parsed is not None:
            return parsed
        diagnostic = (
            payload["response"] if payload.get("response") is not None
            else payload["message"] if payload.get("message") is not None
            else payload["error"] if payload.get("error") is not None
            else payload
        )
        return classify_quota_diagnostic(
            "antigravity", "quota", diagnostic, checked_at, _UNSUPPORTED_NOTE,
            "Invalid executor response." if exit_info["exitCode"] == 0 else None,
        )

    if exit_info["exitCode"] == 0:
        parsed_text = parse_antigravity_quota_text(exit_info["stdout"], checked_at)
        if parsed_text is not None:
            return parsed_text

    combined = strip_ansi(exit_info["stdout"] + "\n" + exit_info["stderr"]).strip()
    if exit_info["exitCode"] == 0:
        return quota_error("antigravity", "quota", "Invalid executor response.", checked_at)
    return classify_quota_diagnostic("antigravity", "quota", combined, checked_at, _UNSUPPORTED_NOTE)
