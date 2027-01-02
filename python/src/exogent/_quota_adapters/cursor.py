"""Cursor / Grok Build subscription quota probe and passive 3P limit parsers."""

from __future__ import annotations

import math
import re
from typing import Any

from .._invocation import resolve_cursor_command
from .._probe import strip_ansi, strip_zero_width
from .._quota import (
    MAX_PASSIVE_DIAGNOSTIC_CHARS, QuotaObservation, bound_diagnostic_text, clamp_percent,
    classify_quota_diagnostic, complement_percent, epoch_to_iso, format_balance, is_quota_aborted,
    is_unknown_subcommand_text, ms_to_iso_utc, non_empty_string, normalize_iso_timestamp, now_iso,
    parse_json_envelope_safe, parse_json_envelopes_safe, parse_relative_reset_from_text,
    parse_timestamp_ms, parse_utc_datetime_from_text, parse_utilization_percent,
    prepare_quota_launch, probe_quota_help_async, quota_error, quota_unavailable, quota_unsupported,
    redact_sensitive_text_for_model_scan, resolve_observed_at, round_percent, run_quota_cli,
    sanitize_model_identifier, slugify_window_id, truncate_at_token_boundary,
    validate_quota_options,
)

_UNSUPPORTED_NOTE = "Cursor CLI does not support the usage subcommand."
_CURSOR_NON_ERROR_TYPES = frozenset((
    "assistant", "user", "system", "thinking", "stream_event", "tool_call", "tool_use",
    "tool_result", "tool_event", "progress", "turn.started", "turn_started",
    "turn.completed", "turn_completed", "thread.started", "step_start",
))
_CURSOR_ERROR_TYPE_RE = re.compile(r"^(?:error|rate_limit_event|quota_limit|turn[._]failed)$", re.I | re.ASCII)
_CURSOR_ERROR_MARKER_RE = re.compile(
    r"^(?:error(?:[_-].*)?|failed|failure|rejected|limited|quota_exhausted|"
    r"rate_limit(?:_exceeded)?|3p_limit(?:_reached)?|"
    r"third_party_(?:model_)?(?:limit|cap|quota)(?:_(?:reached|exceeded|exhausted|hit))?)$",
    re.I | re.ASCII,
)
_CURSOR_3P_LIMIT_CODE_RE = re.compile(
    r"^(?:3p|third[_-]?party)[_-]?(?:model[_-]?)?(?:limit|cap|quota|rate[_-]?limit)"
    r"(?:[_-]?(?:reached|exceeded|exhausted|hit))?$",
    re.I | re.ASCII,
)
_CURSOR_LIMIT_CODE_RE = re.compile(
    r"^(?:429|quota_exhausted|rate_limit(?:_exceeded)?|limit_reached)$",
    re.I | re.ASCII,
)
_CURSOR_NON_QUOTA_ERROR_CODE_RE = re.compile(
    r"^(?:401|403|502|503|504|needs_auth|permission_denied|transient_network|"
    r"model_unsupported|context_overflow|unauthorized|forbidden|timeout|timed_out)$",
    re.I | re.ASCII,
)
_CURSOR_NON_QUOTA_ERROR_TEXT_RE = re.compile(
    r"\b(?:http[ \t]*40[13]|401[ \t]+unauthorized|403[ \t]+forbidden|unauthorized|unauthenticated|"
    r"forbidden|access[ \t]+denied|permission[ \t]+denied|invalid[ \t]+api[ \t]+key|"
    r"authentication[ \t]+(?:failed|required)|not[ \t]+(?:logged[ \t]+in|authenticated)|"
    r"network[ \t]+(?:error|timeout|failure)|timed?[ \t]*out|econnrefused|econnreset|"
    r"enotfound|etimedout|connection[ \t]+(?:reset|refused|closed|failed)|socket[ \t]+hang[ \t]+up)\b",
    re.I | re.ASCII,
)
_CURSOR_3P_POOL_RE = re.compile(
    r"^(?:3p|third[_ -]?party|external[_ -]?models?|claude[_ -]?(?:and[_ -]?)?gpt)$",
    re.I | re.ASCII,
)
_CURSOR_3P_TEXT_RE = re.compile(r"\b(?:3p|third[- ]party)\b", re.I | re.ASCII)
_CURSOR_3P_PROVIDER_OR_MODEL_RE = re.compile(
    r"\b(?:claude(?:-[a-z0-9][a-z0-9.-]*)?|anthropic|gpt-(?:4o|[0-9][a-z0-9.-]*)|"
    r"chatgpt-4o(?:-latest)?|openai|gemini(?:-[a-z0-9][a-z0-9.-]*)?|o[1-9](?:-[a-z0-9][a-z0-9.-]*)?)\b",
    re.I | re.ASCII,
)
_CURSOR_FIRST_PARTY_ONLY_RE = re.compile(
    r"\b(?:grok(?:-[a-z0-9._-]+)?|cursor[ \t]+(?:pro|business|enterprise|team|plan))\b",
    re.I | re.ASCII,
)
_CURSOR_QUOTA_LIMIT_TEXT_RE = re.compile(
    r"\b(?:rate[ \t]+limit(?:ed|s?[ \t]+(?:reached|exceeded|exhausted|hit))|too[ \t]+many[ \t]+requests|"
    r"http[ \t]*429|(?:quota|usage[ \t]+limit|model[ \t]+(?:limit|cap|quota)|"
    r"(?:3p|third[- ]party)[ \t]+(?:[a-z0-9._()-]+[ \t]+){0,3}(?:limit|cap|quota|allowance)|"
    r"limit|cap|allowance)[ \t]+(?:reached|exceeded|exhausted|hit)|"
    r"(?:reached|exceeded|exhausted|hit)[ \t]+(?:your[ \t]+|the[ \t]+)?"
    r"(?:[a-z0-9._()-]+[ \t]+){0,4}(?:limit|cap|quota|allowance))\b",
    re.I | re.ASCII,
)
_CURSOR_TOKEN_SPLIT_RE = re.compile(r"[ \t,;]+")
_CURSOR_MODEL_PREFIX_RE = re.compile(r"^model[:=]", re.I | re.ASCII)
_CURSOR_RETRY_NUM_RE = re.compile(r"^[0-9]{1,13}(?:\.[0-9]{1,6})?$", re.ASCII)
_CURSOR_HTTP_ERR_RE = re.compile(r"^[45][0-9]{2}$", re.ASCII)
_CURSOR_CLAUSE_SPLIT_RE = re.compile(r"(?:\.(?=\s|$)|[!?;\r\n])+")
_CURSOR_CONTEXT_LIMIT_RE = re.compile(r"\bcontext[ \t]+(?:window|length|token)[ \t]+limit\b", re.I | re.ASCII)


def _clip_cursor_raw_text(value: str) -> str:
    capped = truncate_at_token_boundary(value, MAX_PASSIVE_DIAGNOSTIC_CHARS)
    return strip_zero_width(strip_ansi(capped)).strip()


def _is_finite_number(value: Any) -> bool:
    if not isinstance(value, (int, float)) or isinstance(value, bool):
        return False
    try:
        return math.isfinite(float(value))
    except OverflowError:
        return False


def _collect_cursor_error_fields(obj: dict, out: dict[str, Any], depth: int = 0) -> None:
    if depth > 3:
        return
    for key in ("message", "detail", "result", "response", "reason"):
        val = obj.get(key)
        if isinstance(val, str):
            cleaned = _clip_cursor_raw_text(val)
            if cleaned:
                out["texts"].append(cleaned)
    for key in ("code", "subtype", "status", "statusCode", "status_code"):
        val = obj.get(key)
        if isinstance(val, str) and val.strip():
            out["codes"].append(val.strip())
        elif _is_finite_number(val):
            fval = float(val)
            out["codes"].append(str(int(fval)) if fval.is_integer() else str(val))
    for field_name, keys in (
        ("rawPool", ("pool", "quotaPool", "quota_pool", "limitPool", "limit_pool", "bucket", "tier")),
        ("rawModel", ("model", "modelId", "model_id")),
        ("rawResetsAt", ("resetsAt", "resets_at", "resetAt", "reset_at")),
        ("rawRetryAfter", ("retryAfterSeconds", "retry_after_seconds", "retryAfter", "retry_after")),
        ("rawWindow", ("window", "period")),
        ("rawUsedPercent", ("usedPercent", "used_percent")),
        ("rawRemainingPercent", ("remainingPercent", "remaining_percent")),
        ("rawUtilization", ("utilization",)),
    ):
        if out[field_name] is None:
            for key in keys:
                if obj.get(key) is not None:
                    out[field_name] = obj[key]
                    break
    for key in ("error", "data"):
        nested = obj.get(key)
        if isinstance(nested, str):
            cleaned = _clip_cursor_raw_text(nested)
            if cleaned:
                out["texts"].append(cleaned)
        elif isinstance(nested, dict):
            _collect_cursor_error_fields(nested, out, depth + 1)
    errors = obj.get("errors")
    if isinstance(errors, list):
        for item in errors[:4]:
            if isinstance(item, str):
                cleaned = _clip_cursor_raw_text(item)
                if cleaned:
                    out["texts"].append(cleaned)
            elif isinstance(item, dict):
                _collect_cursor_error_fields(item, out, depth + 1)


def _is_cursor_error_envelope(envelope: dict) -> bool:
    raw_type = envelope.get("type")
    kind = raw_type.strip().lower() if isinstance(raw_type, str) else ""
    if kind in _CURSOR_NON_ERROR_TYPES:
        return False
    if (envelope.get("is_error") is False or envelope.get("isError") is False
            or envelope.get("ok") is True or envelope.get("success") is True):
        return False
    if _CURSOR_ERROR_TYPE_RE.fullmatch(kind):
        return True
    if (envelope.get("is_error") is True or envelope.get("isError") is True
            or envelope.get("ok") is False or envelope.get("success") is False):
        return True
    err = envelope.get("error")
    if err is not None and err is not False and err != "":
        return True
    errors = envelope.get("errors")
    if isinstance(errors, list) and len(errors) > 0:
        return True
    for key in ("subtype", "status", "code", "statusCode", "status_code"):
        val = envelope.get(key)
        if _is_finite_number(val):
            fval = float(val)
            if fval == 429 or 400 <= fval < 600:
                return True
        elif isinstance(val, str):
            trimmed = val.strip()
            if _CURSOR_ERROR_MARKER_RE.fullmatch(trimmed) or _CURSOR_HTTP_ERR_RE.fullmatch(trimmed):
                return True
    return False


def _parse_cursor_retry_after(value: Any, observed_at: str) -> str | None:
    if _is_finite_number(value):
        fval = float(value)
        if fval <= 0:
            return None
        if fval >= 946_684_800:
            return normalize_iso_timestamp(fval)
        if fval > 366 * 86_400:
            return None
        base_ms = parse_timestamp_ms(observed_at)
        if base_ms is None:
            return None
        return ms_to_iso_utc(base_ms + fval * 1000.0)
    if isinstance(value, str):
        trimmed = value.strip()
        if not trimmed or len(trimmed) > 64:
            return None
        if _CURSOR_RETRY_NUM_RE.fullmatch(trimmed):
            return _parse_cursor_retry_after(float(trimmed), observed_at)
        return normalize_iso_timestamp(trimmed) or parse_relative_reset_from_text(f"retry after {trimmed}", observed_at)
    return None


def _infer_cursor_3p_window(raw_window: Any, text: str) -> str | None:
    candidate = raw_window.strip().lower() if isinstance(raw_window, str) else ""
    if candidate == "5h" or re.fullmatch(r"5[- _]?hour", candidate, re.ASCII):
        return "5h"
    if candidate in ("daily", "day"):
        return "daily"
    if candidate in ("weekly", "7d") or re.fullmatch(r"7[- _]?day", candidate, re.ASCII):
        return "weekly"
    if candidate in ("monthly", "month"):
        return "monthly"
    if re.search(r"\b(?:5[- ]?hour|5h)\b", text, re.I | re.ASCII):
        return "5h"
    if re.search(r"\bdaily\b", text, re.I | re.ASCII):
        return "daily"
    if re.search(r"\b(?:weekly|7[- ]?day)\b", text, re.I | re.ASCII):
        return "weekly"
    if re.search(r"\bmonthly\b", text, re.I | re.ASCII):
        return "monthly"
    return None


def _format_cursor_3p_window_label(window_cadence: str | None, model: str | None) -> str:
    if window_cadence == "5h":
        prefix = "5-hour third-party model limit"
    elif window_cadence:
        prefix = f"{window_cadence[0].upper()}{window_cadence[1:]} third-party model limit"
    else:
        prefix = "Third-party model limit"
    return f"{prefix} ({model})" if model else prefix


def _is_first_party_grok_model(model: str) -> bool:
    return model == "grok" or model.startswith("grok-") or model.startswith("xai/") or model.startswith("x-ai/")


def _sanitize_cursor_3p_model(value: Any, allow_bare_family: bool = True) -> str | None:
    cleaned = sanitize_model_identifier(value, allow_bare_family)
    if cleaned is None or _is_first_party_grok_model(cleaned):
        return None
    return cleaned


def _split_cursor_diagnostic_clauses(text: str) -> list[str]:
    return [
        cleaned
        for part in _CURSOR_CLAUSE_SPLIT_RE.split(text)
        if (cleaned := bound_diagnostic_text(part))
    ]


def _extract_cursor_3p_model_from_text(text: str) -> str | None:
    redacted = redact_sensitive_text_for_model_scan(text)
    if not redacted:
        return None
    for raw_token in _CURSOR_TOKEN_SPLIT_RE.split(redacted):
        if not raw_token or "@" in raw_token:
            continue
        unwrapped = raw_token.lstrip("(\"'`[")
        candidate = unwrapped[6:] if _CURSOR_MODEL_PREFIX_RE.match(unwrapped) else unwrapped
        if "=" in candidate or ":" in candidate:
            continue
        cleaned = _sanitize_cursor_3p_model(candidate, False)
        if cleaned is not None:
            return cleaned
    return None


def _extract_cursor_3p_model(raw_model: Any, clauses: list[str], full_text: str) -> str | None:
    from_field = _sanitize_cursor_3p_model(raw_model, True)
    if from_field is not None:
        return from_field
    candidates = [*clauses, full_text] if full_text else list(clauses)
    for text in candidates:
        if not text:
            continue
        found = _extract_cursor_3p_model_from_text(text)
        if found is not None:
            return found
    return None


def parse_cursor_quota_limit_observation(value: Any, options: dict | None = None) -> QuotaObservation | None:
    """Parse a passive, non-sensitive third-party (3P) quota-limit observation from Cursor / Grok Build output."""
    observed_at = resolve_observed_at(options)
    envelope: dict | None = None
    plain_text: str | None = None

    if isinstance(value, str):
        trimmed = value.lstrip()
        if not trimmed:
            return None
        if trimmed.startswith("{"):
            parsed = parse_json_envelope_safe(trimmed)
            if not isinstance(parsed, dict):
                return None
            envelope = parsed
        else:
            cleaned = _clip_cursor_raw_text(value)
            if not cleaned:
                return None
            if cleaned.startswith("{"):
                parsed = parse_json_envelope_safe(cleaned)
                if not isinstance(parsed, dict):
                    return None
                envelope = parsed
            else:
                plain_text = cleaned
    elif isinstance(value, dict):
        envelope = value
    else:
        return None

    extracted: dict[str, Any] = {
        "texts": [],
        "codes": [],
        "rawPool": None,
        "rawModel": None,
        "rawResetsAt": None,
        "rawRetryAfter": None,
        "rawWindow": None,
        "rawUsedPercent": None,
        "rawRemainingPercent": None,
        "rawUtilization": None,
    }
    if envelope is not None:
        if not _is_cursor_error_envelope(envelope):
            return None
        _collect_cursor_error_fields(envelope, extracted)
    elif plain_text is not None:
        extracted["texts"].append(plain_text)

    raw_joined = "\n".join(extracted["texts"]).strip()
    raw_capped = truncate_at_token_boundary(raw_joined, MAX_PASSIVE_DIAGNOSTIC_CHARS)
    combined_text = bound_diagnostic_text(raw_capped)
    redacted_full_text = redact_sensitive_text_for_model_scan(raw_capped)
    text_without_context = _CURSOR_CONTEXT_LIMIT_RE.sub(" ", redacted_full_text)

    # Reject auth, permission, and network/timeout errors before checking 3P quota patterns.
    if any(_CURSOR_NON_QUOTA_ERROR_CODE_RE.fullmatch(code) for code in extracted["codes"]):
        return None
    if _CURSOR_NON_QUOTA_ERROR_TEXT_RE.search(combined_text) is not None:
        return None

    has_3p_code = any(_CURSOR_3P_LIMIT_CODE_RE.fullmatch(code) for code in extracted["codes"])
    has_limit_code = has_3p_code or any(_CURSOR_LIMIT_CODE_RE.fullmatch(code) for code in extracted["codes"])
    raw_pool_str = extracted["rawPool"].strip() if isinstance(extracted["rawPool"], str) else ""
    has_3p_pool = bool(raw_pool_str and _CURSOR_3P_POOL_RE.fullmatch(raw_pool_str))
    structured_3p_model = _sanitize_cursor_3p_model(extracted["rawModel"])
    has_structured_3p = has_3p_code or has_3p_pool or structured_3p_model is not None

    # Redact full bounded text BEFORE splitting clauses so punctuation inside emails (e.g. '!' in local-part)
    # can never detach a model-shaped username fragment from its '@domain' context.
    clauses = _split_cursor_diagnostic_clauses(redacted_full_text)
    matching_clauses: list[str] = []
    for clause in clauses:
        cleaned_clause = _CURSOR_CONTEXT_LIMIT_RE.sub(" ", clause)
        if _CURSOR_QUOTA_LIMIT_TEXT_RE.search(cleaned_clause) is None:
            continue
        if _CURSOR_3P_TEXT_RE.search(cleaned_clause) is not None:
            matching_clauses.append(clause)
            continue
        if _CURSOR_FIRST_PARTY_ONLY_RE.search(cleaned_clause) is not None:
            continue
        if _CURSOR_3P_PROVIDER_OR_MODEL_RE.search(cleaned_clause) is not None:
            matching_clauses.append(clause)

    has_limit_text = _CURSOR_QUOTA_LIMIT_TEXT_RE.search(text_without_context) is not None
    matched_via_structured = has_structured_3p and (has_limit_code or has_limit_text)
    matched_via_clause = len(matching_clauses) > 0
    if not matched_via_structured and not matched_via_clause:
        return None

    model = _extract_cursor_3p_model(
        extracted["rawModel"],
        matching_clauses,
        redacted_full_text if has_structured_3p else "",
    )

    resets_at: str | None = None
    if extracted["rawResetsAt"] is not None:
        resets_at = normalize_iso_timestamp(extracted["rawResetsAt"])
        if resets_at is None:
            return None
    if extracted["rawRetryAfter"] is not None:
        parsed_retry = _parse_cursor_retry_after(extracted["rawRetryAfter"], observed_at)
        if parsed_retry is None:
            return None
        if resets_at is None:
            resets_at = parsed_retry

    used_percent: int | float | None = None
    if extracted["rawUsedPercent"] is not None:
        used_percent = parse_utilization_percent(extracted["rawUsedPercent"], "percent")
        if used_percent is None:
            return None
    if extracted["rawRemainingPercent"] is not None:
        rem = parse_utilization_percent(extracted["rawRemainingPercent"], "percent")
        if rem is None:
            return None
        if used_percent is None:
            used_percent = complement_percent(rem)
    if extracted["rawUtilization"] is not None:
        pct = parse_utilization_percent(extracted["rawUtilization"], "auto")
        if pct is None:
            return None
        if used_percent is None:
            used_percent = pct

    if resets_at is None:
        resets_at = parse_utc_datetime_from_text(combined_text) or parse_relative_reset_from_text(
            combined_text, observed_at,
        )
    final_used = used_percent if used_percent is not None else 100
    final_remaining = complement_percent(final_used)
    window_cadence = _infer_cursor_3p_window(extracted["rawWindow"], combined_text)
    window_id = slugify_window_id("third-party", model, window_cadence)
    note = (
        f"Third-party model quota limit reached for {model}."
        if model
        else "Third-party model quota limit reached."
    )

    window_entry: dict = {
        "id": window_id,
        "label": _format_cursor_3p_window_label(window_cadence, model),
        "group": "Third-party models",
        "usedPercent": final_used,
        "remainingPercent": final_remaining,
    }
    if window_cadence is not None:
        window_entry["window"] = window_cadence
    if resets_at is not None:
        window_entry["resetsAt"] = resets_at

    result: QuotaObservation = {
        "provider": "cursor",
        "source": "cursor_3p_limit",
        "observedAt": observed_at,
        "status": "limited",
        "limited": True,
        "pool": "third_party",
        "windows": [window_entry],
        "note": note,
    }
    if model is not None:
        result["model"] = model
    if resets_at is not None:
        result["resetsAt"] = resets_at
    return result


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
