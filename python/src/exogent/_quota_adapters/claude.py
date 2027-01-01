"""Claude Code subscription tier quota probe and passive rate-limit parser."""

from __future__ import annotations

import re
from typing import Any

from .._probe import strip_ansi
from .._quota import (
    QuotaObservation, classify_quota_diagnostic, complement_percent, is_quota_aborted,
    non_empty_string, normalize_iso_timestamp, now_iso, parse_json_envelope_safe,
    parse_json_envelopes_safe, parse_timestamp_ms, parse_utilization_percent,
    prepare_quota_launch, quota_error, quota_needs_auth, quota_unavailable,
    resolve_observed_at, run_quota_cli, sanitize_model_identifier,
    validate_quota_options,
)

_CLAUDE_PLAN_ONLY_NOTE = "Claude CLI exposes subscription tier only; live usage percentage is unavailable via CLI."
_CLAUDE_MULTI_WINDOW_KEYS = frozenset((
    "five_hour", "fiveHour",
    "seven_day", "sevenDay",
    "seven_day_sonnet", "sevenDaySonnet",
    "seven_day_opus", "sevenDayOpus",
    "seven_day_haiku", "sevenDayHaiku",
    "five_hour_sonnet", "fiveHourSonnet",
    "five_hour_opus", "fiveHourOpus",
    "five_hour_haiku", "fiveHourHaiku",
    "seven_day_oauth_apps", "sevenDayOauthApps",
    "seven_day_cowork", "sevenDayCowork",
    "overage", "extra_usage", "extraUsage",
))
_CLAUDE_CANONICAL_RATE_LIMIT_TYPES: dict[str, dict[str, str]] = {
    "five_hour": {"pool": "five_hour", "id": "five-hour", "label": "5-hour limit", "window": "5h"},
    "5h": {"pool": "five_hour", "id": "five-hour", "label": "5-hour limit", "window": "5h"},
    "5_hour": {"pool": "five_hour", "id": "five-hour", "label": "5-hour limit", "window": "5h"},
    "seven_day": {"pool": "seven_day", "id": "seven-day", "label": "7-day limit", "window": "7d"},
    "7d": {"pool": "seven_day", "id": "seven-day", "label": "7-day limit", "window": "7d"},
    "7_day": {"pool": "seven_day", "id": "seven-day", "label": "7-day limit", "window": "7d"},
    "weekly": {"pool": "seven_day", "id": "seven-day", "label": "7-day limit", "window": "7d"},
    "seven_day_sonnet": {"pool": "seven_day_sonnet", "id": "seven-day-sonnet", "label": "7-day Sonnet limit", "group": "Sonnet", "window": "7d", "model": "sonnet"},
    "seven_day_opus": {"pool": "seven_day_opus", "id": "seven-day-opus", "label": "7-day Opus limit", "group": "Opus", "window": "7d", "model": "opus"},
    "seven_day_haiku": {"pool": "seven_day_haiku", "id": "seven-day-haiku", "label": "7-day Haiku limit", "group": "Haiku", "window": "7d", "model": "haiku"},
    "five_hour_sonnet": {"pool": "five_hour_sonnet", "id": "five-hour-sonnet", "label": "5-hour Sonnet limit", "group": "Sonnet", "window": "5h", "model": "sonnet"},
    "five_hour_opus": {"pool": "five_hour_opus", "id": "five-hour-opus", "label": "5-hour Opus limit", "group": "Opus", "window": "5h", "model": "opus"},
    "five_hour_haiku": {"pool": "five_hour_haiku", "id": "five-hour-haiku", "label": "5-hour Haiku limit", "group": "Haiku", "window": "5h", "model": "haiku"},
    "seven_day_oauth_apps": {"pool": "seven_day_oauth_apps", "id": "seven-day-oauth-apps", "label": "7-day OAuth Apps limit", "group": "OAuth Apps", "window": "7d"},
    "seven_day_cowork": {"pool": "seven_day_cowork", "id": "seven-day-cowork", "label": "7-day Cowork limit", "group": "Cowork", "window": "7d"},
    "overage": {"pool": "overage", "id": "overage", "label": "Overage limit", "window": "overage"},
    "extra_usage": {"pool": "extra_usage", "id": "extra-usage", "label": "Extra usage limit", "window": "extra_usage"},
    "daily": {"pool": "daily", "id": "daily", "label": "Daily limit", "window": "daily"},
    "monthly": {"pool": "monthly", "id": "monthly", "label": "Monthly limit", "window": "monthly"},
    "hourly": {"pool": "hourly", "id": "hourly", "label": "1-hour limit", "window": "1h"},
    "1h": {"pool": "hourly", "id": "hourly", "label": "1-hour limit", "window": "1h"},
    "one_hour": {"pool": "hourly", "id": "hourly", "label": "1-hour limit", "window": "1h"},
    "primary": {"pool": "primary", "id": "primary", "label": "Primary limit"},
    "secondary": {"pool": "secondary", "id": "secondary", "label": "Secondary limit"},
    "third_party": {"pool": "third_party", "id": "third-party", "label": "Third-party limit"},
    "3p": {"pool": "third_party", "id": "third-party", "label": "Third-party limit"},
}


def _canonicalize_claude_rate_limit_type(raw: str) -> str:
    text = re.sub(r"([a-z0-9])([A-Z])", r"\1_\2", raw.strip(), flags=re.ASCII)
    text = re.sub(r"[\s-]+", "_", text, flags=re.ASCII)
    text = re.sub(r"_+", "_", text, flags=re.ASCII).strip("_").lower()
    return text


def _describe_claude_rate_limit_type(raw: Any) -> dict[str, str] | None:
    if not isinstance(raw, str) or len(raw) > 64:
        return None
    normalized = _canonicalize_claude_rate_limit_type(raw)
    if not normalized:
        return None
    return _CLAUDE_CANONICAL_RATE_LIMIT_TYPES.get(normalized)


def _parse_claude_status(value: Any) -> tuple[bool, str | None]:
    if value is None:
        return (True, None)
    if not isinstance(value, str):
        return (False, None)
    normalized = value.strip().lower()
    if normalized in ("allowed", "ok"):
        return (True, "ok")
    if normalized in ("allowed_warning", "warning"):
        return (True, "warning")
    if normalized in ("rejected", "limited", "rate_limited"):
        return (True, "limited")
    return (False, None)


def _parse_claude_reset_field(obj: dict) -> tuple[bool, str | None]:
    resets_at: str | None = None
    for key in ("resetsAt", "resets_at", "resetAt", "reset_at"):
        raw = obj.get(key)
        if raw is None:
            continue
        normalized = normalize_iso_timestamp(raw)
        if normalized is None:
            return (False, None)
        if resets_at is None:
            resets_at = normalized
    return (True, resets_at)


def _parse_claude_utilization(obj: dict) -> tuple[bool, int | float | None, int | float | None, bool]:
    used_percent: int | float | None = None
    remaining_percent: int | float | None = None
    raw_exhausted = False

    for key in ("usedPercent", "used_percent", "utilizationPercent", "utilization_percent"):
        raw = obj.get(key)
        if raw is None:
            continue
        pct = parse_utilization_percent(raw, "percent")
        if pct is None:
            return (False, None, None, False)
        if used_percent is None:
            used_percent = pct
            remaining_percent = complement_percent(pct)
            raw_exhausted = float(raw) >= 100.0

    for key in ("remainingPercent", "remaining_percent"):
        raw = obj.get(key)
        if raw is None:
            continue
        pct = parse_utilization_percent(raw, "percent")
        if pct is None:
            return (False, None, None, False)
        if used_percent is None:
            remaining_percent = pct
            used_percent = complement_percent(pct)
            raw_exhausted = float(raw) <= 0.0

    for key in ("usedFraction", "used_fraction", "utilizationRatio", "utilization_ratio"):
        raw = obj.get(key)
        if raw is None:
            continue
        pct = parse_utilization_percent(raw, "ratio")
        if pct is None:
            return (False, None, None, False)
        if used_percent is None:
            used_percent = pct
            remaining_percent = complement_percent(pct)
            raw_exhausted = float(raw) >= 1.0

    for key in ("remainingFraction", "remaining_fraction"):
        raw = obj.get(key)
        if raw is None:
            continue
        pct = parse_utilization_percent(raw, "ratio")
        if pct is None:
            return (False, None, None, False)
        if used_percent is None:
            remaining_percent = pct
            used_percent = complement_percent(pct)
            raw_exhausted = float(raw) <= 0.0

    raw_util = obj.get("utilization")
    if raw_util is not None:
        pct = parse_utilization_percent(raw_util, "auto")
        if pct is None:
            return (False, None, None, False)
        if used_percent is None:
            used_percent = pct
            remaining_percent = complement_percent(pct)
            fval = float(raw_util)
            raw_exhausted = (fval >= 1.0) if fval <= 1.0 else (fval >= 100.0)

    return (True, used_percent, remaining_percent, raw_exhausted)


def _parse_claude_descriptor_from_obj(obj: dict, include_id: bool = False) -> tuple[bool, dict[str, str] | None]:
    keys = (
        ("rateLimitType", "rate_limit_type", "limitType", "limit_type", "window", "pool", "bucket", "id")
        if include_id
        else ("rateLimitType", "rate_limit_type", "limitType", "limit_type", "window", "pool", "bucket")
    )
    for key in keys:
        raw = obj.get(key)
        if raw is None:
            continue
        if not isinstance(raw, str):
            return (False, None)
        desc = _describe_claude_rate_limit_type(raw)
        if desc is not None:
            return (True, desc)
    return (True, None)


def _pick_earliest_reset(resets: list[str]) -> str | None:
    best_iso: str | None = None
    best_ms: int | None = None
    for iso in resets:
        ms = parse_timestamp_ms(iso)
        if ms is None:
            continue
        if best_ms is None or ms < best_ms:
            best_ms = ms
            best_iso = iso
    return best_iso


def _merge_claude_status(statuses: list[str]) -> str | None:
    if "limited" in statuses:
        return "limited"
    if "warning" in statuses:
        return "warning"
    if "ok" in statuses:
        return "ok"
    return None


def parse_claude_rate_limit_event(record: Any, options: dict | None = None) -> QuotaObservation | None:
    """Parse a passive, non-sensitive quota observation from an official Claude Code rate_limit_event record."""
    if isinstance(record, str):
        envelope = parse_json_envelope_safe(record)
    elif isinstance(record, dict):
        envelope = record
    else:
        return None
    if not isinstance(envelope, dict) or envelope.get("type") != "rate_limit_event":
        return None

    raw_info = envelope.get("rate_limit_info") if "rate_limit_info" in envelope else envelope.get("rateLimitInfo")
    if raw_info is None and "rateLimitInfo" in envelope:
        raw_info = envelope.get("rateLimitInfo")
    if raw_info is not None and not isinstance(raw_info, dict):
        return None
    info = raw_info if isinstance(raw_info, dict) else envelope

    raw_status = info.get("status")
    if raw_status is None and info is not envelope:
        raw_status = envelope.get("status")
    status_ok, top_status = _parse_claude_status(raw_status)
    if not status_ok:
        return None
    reset_ok, top_resets_at = _parse_claude_reset_field(info)
    if not reset_ok:
        return None

    windows: list[dict] = []
    window_statuses: list[str] = []
    limited_resets: list[str] = []
    all_resets: list[str] = []
    any_exhausted = False
    single_descriptor: dict[str, str] | None = None
    window_count = 0

    def add_window(
        descriptor: dict[str, str] | None,
        used_percent: int | float | None,
        remaining_percent: int | float | None,
        raw_exhausted: bool,
        resets_at: str | None,
        item_status: str | None,
    ) -> None:
        nonlocal any_exhausted, single_descriptor, window_count
        is_limited = item_status == "limited" or raw_exhausted
        if item_status is not None:
            window_statuses.append(item_status)
        if raw_exhausted:
            any_exhausted = True
        if resets_at is not None:
            all_resets.append(resets_at)
            if is_limited:
                limited_resets.append(resets_at)
        if descriptor is None and used_percent is None:
            return
        desc = descriptor or {"pool": "rate_limit", "id": "rate-limit", "label": "Rate limit"}
        window_count += 1
        single_descriptor = descriptor if window_count == 1 else None
        entry: dict = {"id": desc["id"], "label": desc["label"]}
        if "group" in desc:
            entry["group"] = desc["group"]
        if "window" in desc:
            entry["window"] = desc["window"]
        if used_percent is not None:
            entry["usedPercent"] = used_percent
            entry["remainingPercent"] = remaining_percent
        if resets_at is not None:
            entry["resetsAt"] = resets_at
        windows.append(entry)

    handled_collection = False

    if info.get("windows") is not None:
        raw_windows = info["windows"]
        if not isinstance(raw_windows, list):
            return None
        handled_collection = True
        for item in raw_windows:
            if not isinstance(item, dict):
                return None
            ok_d, desc = _parse_claude_descriptor_from_obj(item, include_id=True)
            if not ok_d:
                return None
            ok_s, item_status = _parse_claude_status(item.get("status"))
            if not ok_s:
                return None
            ok_r, item_reset = _parse_claude_reset_field(item)
            if not ok_r:
                return None
            ok_u, used_p, rem_p, exhausted = _parse_claude_utilization(item)
            if not ok_u:
                return None
            if used_p is None and item_reset is None and item_status is None:
                return None
            add_window(desc, used_p, rem_p, exhausted, item_reset, item_status)

    for key, value in info.items():
        if not isinstance(key, str) or key not in _CLAUDE_MULTI_WINDOW_KEYS:
            continue
        if value is None:
            continue
        if key == "overage" and isinstance(value, bool):
            continue
        if not isinstance(value, dict):
            return None
        desc = _describe_claude_rate_limit_type(key)
        if desc is None:
            return None
        handled_collection = True
        ok_s, item_status = _parse_claude_status(value.get("status"))
        if not ok_s:
            return None
        ok_r, item_reset = _parse_claude_reset_field(value)
        if not ok_r:
            return None
        ok_u, used_p, rem_p, exhausted = _parse_claude_utilization(value)
        if not ok_u:
            return None
        if used_p is None and item_reset is None and item_status is None:
            return None
        add_window(desc, used_p, rem_p, exhausted, item_reset, item_status)

    ok_top_d, top_descriptor = _parse_claude_descriptor_from_obj(info)
    if not ok_top_d:
        return None

    ok_u, used_p, rem_p, exhausted = _parse_claude_utilization(info)
    if not ok_u:
        return None

    if not handled_collection:
        if used_p is None and top_resets_at is None and top_status is None:
            return None
        add_window(top_descriptor, used_p, rem_p, exhausted, top_resets_at, top_status)
    elif not windows:
        return None

    any_window_limited = any_exhausted or "limited" in window_statuses
    if any_window_limited or top_status == "limited":
        status = "limited"
    else:
        status = top_status or _merge_claude_status(window_statuses) or "ok"
    limited = status == "limited"
    resets_at = top_resets_at
    if resets_at is None and limited:
        resets_at = _pick_earliest_reset(limited_resets)
    if resets_at is None:
        resets_at = _pick_earliest_reset(all_resets)
    pool = (top_descriptor or {}).get("pool") or (single_descriptor or {}).get("pool")
    explicit_model = sanitize_model_identifier(info.get("model")) or sanitize_model_identifier(envelope.get("model"))
    model = explicit_model or (top_descriptor or {}).get("model") or (single_descriptor or {}).get("model")

    result: QuotaObservation = {
        "provider": "claude",
        "source": "claude_rate_limit_event",
        "observedAt": resolve_observed_at(options),
        "status": status,
        "limited": limited,
        "windows": windows,
    }
    if pool is not None:
        result["pool"] = pool
    if model is not None:
        result["model"] = model
    if resets_at is not None:
        result["resetsAt"] = resets_at
    return result


def parse_claude_auth_quota(payload: dict, checked_at: str | None = None) -> dict | None:
    ts = checked_at or now_iso()
    if payload.get("loggedIn") is False:
        return quota_needs_auth("claude", "plan_only", "Authentication required.", ts)
    if payload.get("loggedIn") is not True:
        return None
    plan = non_empty_string(payload.get("planTier")) or non_empty_string(payload.get("subscriptionType"))
    result: dict = {
        "adapter": "claude",
        "status": "ok",
        "kind": "plan_only",
        "checkedAt": ts,
        "windows": [],
        "note": _CLAUDE_PLAN_ONLY_NOTE,
    }
    if plan is not None:
        result["plan"] = plan
    return result


async def probe_quota(profile: dict, options: dict) -> dict:
    validate_quota_options(options)
    checked_at = now_iso()
    if is_quota_aborted(options):
        return quota_error("claude", "plan_only", "Quota probe cancelled.", checked_at)
    launch = prepare_quota_launch("claude", "claude", profile, options)
    if launch is None:
        return quota_unavailable("claude", "plan_only", "CLI unavailable.", checked_at)

    exit_info = await run_quota_cli(launch, ["auth", "status"], options)
    if exit_info["aborted"]:
        return quota_error("claude", "plan_only", "Quota probe cancelled.", checked_at)
    if exit_info["timedOut"]:
        return quota_unavailable("claude", "plan_only", "Quota probe timed out.", checked_at)
    if exit_info["missingExecutable"]:
        return quota_unavailable("claude", "plan_only", "CLI unavailable.", checked_at)

    records = parse_json_envelopes_safe(exit_info["stdout"])
    if records:
        payload = records[-1]
        if exit_info["exitCode"] == 0 or payload.get("loggedIn") is False:
            parsed = parse_claude_auth_quota(payload, checked_at)
            if parsed is not None:
                return parsed
        return classify_quota_diagnostic(
            "claude", "plan_only", payload, checked_at, None,
            "Invalid executor response." if exit_info["exitCode"] == 0 else None,
        )

    combined = strip_ansi(exit_info["stdout"] + "\n" + exit_info["stderr"]).strip()
    if exit_info["exitCode"] != 0:
        return classify_quota_diagnostic("claude", "plan_only", combined, checked_at)
    return quota_error("claude", "plan_only", "Invalid executor response.", checked_at)
