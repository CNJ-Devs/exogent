"""Provider-agnostic quota probing helpers, normalization primitives, and bounded subprocess runner."""

from __future__ import annotations

import asyncio
import math
import os
import re
from datetime import datetime, timedelta, timezone
from typing import Any, Literal, TypedDict

from ._cli import run_cli
from ._probe import (
    merge_probe_env, probe_cli_help_outcome_async, probe_cli_help_outcome_sync,
    resolve_executable_path, strip_ansi,
)
from .core import classify_cli_error, parse_cli_envelope, parse_cli_envelopes, recognize_cli_error
from .isolation import launch_environment

QuotaObservationStatus = Literal["ok", "warning", "limited"]


class _QuotaWindowRequired(TypedDict):
    id: str
    label: str


class QuotaWindow(_QuotaWindowRequired, total=False):
    group: str
    window: str
    usedPercent: float
    remainingPercent: float
    resetsAt: str


class _QuotaObservationRequired(TypedDict):
    provider: str
    source: str
    observedAt: str
    windows: list[QuotaWindow]


class QuotaObservation(_QuotaObservationRequired, total=False):
    status: QuotaObservationStatus
    pool: str
    model: str
    limited: bool
    resetsAt: str
    note: str


_MIN_UNIX_EPOCH_SECONDS = 946_684_800  # 2000-01-01T00:00:00.000Z
_MAX_UNIX_EPOCH_MS = 253_402_300_799_999  # 9999-12-31T23:59:59.999Z
_MAX_RELATIVE_RESET_SECONDS = 366 * 86_400
MAX_PASSIVE_DIAGNOSTIC_CHARS = 16_384
_UNIX_EPOCH = datetime(1970, 1, 1, tzinfo=timezone.utc)

_ISO_TIMESTAMP_RE = re.compile(
    r"^([0-9]{4})-([0-9]{2})-([0-9]{2})[T ]([0-9]{2}):([0-9]{2})(?::([0-9]{2})(?:\.([0-9]{1,9}))?)?[ \t]*(Z|UTC|GMT|[+-][0-9]{2}:?[0-9]{2})$",
    re.I | re.ASCII,
)
_ISO_IN_TEXT_RE = re.compile(
    r"\b([0-9]{4}-[0-9]{2}-[0-9]{2}[T ][0-9]{2}:[0-9]{2}(?::[0-9]{2}(?:\.[0-9]{1,9})?)?[ \t]*(?:Z|UTC|GMT|[+-][0-9]{2}:?[0-9]{2}))\b",
    re.I | re.ASCII,
)
_EPOCH_DIGITS_RE = re.compile(r"^[0-9]{10,13}$", re.ASCII)
_MONTH_NAMES = {
    "jan": 1, "january": 1,
    "feb": 2, "february": 2,
    "mar": 3, "march": 3,
    "apr": 4, "april": 4,
    "may": 5,
    "jun": 6, "june": 6,
    "jul": 7, "july": 7,
    "aug": 8, "august": 8,
    "sep": 9, "sept": 9, "september": 9,
    "oct": 10, "october": 10,
    "nov": 11, "november": 11,
    "dec": 12, "december": 12,
}
_NAMED_MONTH_UTC_RE = re.compile(
    r"\b(jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|jun(?:e)?|jul(?:y)?|"
    r"aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)"
    r"[ \t]+([0-9]{1,2})(?:,[ \t]*|[ \t]+)([0-9]{4})(?:,[ \t]*|[ \t]+)(?:at[ \t]+)?([0-9]{1,2}):([0-9]{2})(?::([0-9]{2}))?(?:[ \t]*(am|pm))?[ \t]*(utc|gmt)\b",
    re.I | re.ASCII,
)
_DAY_MONTH_UTC_RE = re.compile(
    r"\b([0-9]{1,2})[ \t]+(jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|jun(?:e)?|jul(?:y)?|"
    r"aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)"
    r"[ \t]+([0-9]{4})(?:,[ \t]*|[ \t]+)(?:at[ \t]+)?([0-9]{1,2}):([0-9]{2})(?::([0-9]{2}))?(?:[ \t]*(am|pm))?[ \t]*(utc|gmt)\b",
    re.I | re.ASCII,
)
_RESET_DURATION_CUE_RE = re.compile(
    r"\b(?:resets?[ \t]+in|try[ \t]+again[ \t]+in|retry[ \t]+(?:in|after)|available[ \t]+(?:again[ \t]+)?in|"
    r"wait(?:[ \t]+for)?|back[ \t]+in)[ \t]+(?:about[ \t]+|approximately[ \t]+)?([^\r\n.;]{1,128})",
    re.I | re.ASCII,
)
_DURATION_TOKEN_RE = re.compile(
    r"^(?:(?:,[ \t]*and|and|,)[ \t]+)?([0-9]{1,9})[ \t]*(days?|d|hours?|hrs?|h|minutes?|mins?|m|seconds?|secs?|s)(?![a-z])[ \t]*",
    re.I | re.ASCII,
)
_MODEL_PROVIDER_PREFIX = r"(?:(?:anthropic|openai|google|xai|x-ai|deepseek|mistral|qwen|meta)/)?"
_STRICT_VERSIONED_MODEL_BODY = "|".join((
    r"claude-(?:[0-9]{1,2}(?:[.-][0-9]{1,2})*-(?:opus|sonnet|haiku|instant)|(?:opus|sonnet|haiku)(?:-[0-9]{1,2}(?:[.-][0-9]{1,2})*)?)(?:-(?:latest|preview|thinking|fast|max|v[0-9]{1,2}|20[2-9][0-9][0-9]{4}))*",
    r"gpt-(?:4o|[0-9]{1,2}(?:[.-][0-9]{1,2})*)(?:-(?:o|4o|turbo|mini|nano|pro|codex|chat|audio|realtime|search|preview|latest|max|high|low|medium|astra|20[2-9][0-9](?:-[0-9]{2}-[0-9]{2})?))*",
    r"chatgpt-4o(?:-latest)?",
    r"o[1-9](?:-(?:mini|pro|preview|high|low|medium|deep-research|20[2-9][0-9]-[0-9]{2}-[0-9]{2}))*",
    r"gemini-[0-9]{1,2}(?:[.-][0-9]{1,2})*-(?:pro|flash|ultra|nano)(?:-(?:lite|exp|preview|latest|thinking|[0-9]{3}|[0-9]{2}-[0-9]{2}|20[2-9][0-9][0-9]{4}))*",
    r"grok-(?:[0-9]{1,2}(?:[.-][0-9]{1,2})*|code)(?:-(?:mini|fast|code|beta|vision|latest|build|heavy|[0-9]{1,4}))*",
    r"deepseek-(?:r[0-9]{1,2}|v[0-9]{1,2}(?:\.[0-9]{1,2})*|chat|coder|reasoner)(?:-(?:distill|lite|pro|flash|free|[0-9]{4}))*",
    r"qwen[0-9]{1,2}(?:[.-][0-9]{1,2})*(?:-(?:coder|max|plus|turbo|instruct|thinking|[0-9]{1,3}b))*",
    r"llama-[0-9]{1,2}(?:[.-][0-9]{1,2})*(?:-(?:[0-9]{1,3}b|instruct|chat|versatile|instant|scout|maverick))*",
    r"mistral-(?:small|medium|large|nemo|codestral)(?:-(?:latest|[0-9]{4}))*",
    r"mixtral-[0-9]{1,2}x[0-9]{1,2}b(?:-(?:instruct|v[0-9]{1,2}(?:\.[0-9]{1,2})*))*",
    r"composer-[0-9]{1,2}(?:[.-][0-9]{1,2})*",
))
_ALLOWLISTED_MODEL_ID_RE = re.compile(
    rf"^{_MODEL_PROVIDER_PREFIX}(?:{_STRICT_VERSIONED_MODEL_BODY}|sonnet|opus|haiku)$",
    re.I | re.ASCII,
)
_ALLOWLISTED_TEXT_MODEL_ID_RE = re.compile(
    rf"^{_MODEL_PROVIDER_PREFIX}(?:{_STRICT_VERSIONED_MODEL_BODY})$",
    re.I | re.ASCII,
)

_REDACT_NON_WHITESPACE_RE = re.compile(r"\S+")
_REDACT_AUTH_SCHEME_RE = re.compile(
    r"\bauthorization(?:[ \t]+(?:[:=][ \t]*)?|[:=][ \t]*)(?:bearer|basic|token)"
    r"(?:[ \t]+(?:[:=][ \t]*)?|[:=][ \t]*)\S+",
    re.I | re.ASCII,
)
_REDACT_CREDENTIAL_PAIR_RE = re.compile(
    r"\b(?:authorization|bearer|x-api-key|api[_-]?key|access[_-]?token|refresh[_-]?token|"
    r"id[_-]?token|auth[_-]?token|secret|password|passwd|cookie|session[_-]?id)"
    r"(?:[ \t]+(?:[:=][ \t]*)?|[:=][ \t]*)\S+",
    re.I | re.ASCII,
)
_REDACT_ASSIGNED_TOKEN_RE = re.compile(r"\btoken[ \t]*[:=][ \t]*\S+", re.I | re.ASCII)


def truncate_at_token_boundary(text: str, max_chars: int = MAX_PASSIVE_DIAGNOSTIC_CHARS) -> str:
    if len(text) <= max_chars:
        return text
    if text[max_chars].isspace():
        return text[:max_chars]
    cut = max_chars
    while cut > 0 and not text[cut - 1].isspace():
        cut -= 1
    return text[:cut]


def bound_diagnostic_text(text: str) -> str:
    capped = truncate_at_token_boundary(text, MAX_PASSIVE_DIAGNOSTIC_CHARS)
    return re.sub(r"[ \t]+", " ", capped).strip()


def redact_sensitive_text_for_model_scan(text: str) -> str:
    # Single-pass O(N) token scan removes any email ('@') or URL ('://') token without regex backtracking,
    # preserving line breaks for subsequent clause splitting.
    redacted = _REDACT_NON_WHITESPACE_RE.sub(
        lambda m: " " if ("@" in m.group(0) or "://" in m.group(0)) else m.group(0),
        bound_diagnostic_text(text),
    )
    redacted = _REDACT_AUTH_SCHEME_RE.sub(" ", redacted)
    redacted = _REDACT_CREDENTIAL_PAIR_RE.sub(" ", redacted)
    redacted = _REDACT_ASSIGNED_TOKEN_RE.sub(" ", redacted)
    return re.sub(r"[ \t]+", " ", redacted).strip()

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


def parse_json_envelope_safe(value: Any) -> dict | None:
    try:
        return parse_cli_envelope(value)
    except (ValueError, OverflowError, RecursionError, TypeError):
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


def _is_leap_year(year: int) -> bool:
    return (year % 4 == 0 and year % 100 != 0) or year % 400 == 0


def _days_in_month(year: int, month: int) -> int:
    if month == 2:
        return 29 if _is_leap_year(year) else 28
    if month in (4, 6, 9, 11):
        return 30
    return 31


def _build_validated_utc_ms(
    year: int,
    month: int,
    day: int,
    hour: int,
    minute: int,
    second: int,
    millisecond: int,
    offset_minutes: int = 0,
) -> int | None:
    if year < 2000 or year > 9999:
        return None
    if month < 1 or month > 12:
        return None
    if day < 1 or day > _days_in_month(year, month):
        return None
    if hour < 0 or hour > 23 or minute < 0 or minute > 59 or second < 0 or second > 59:
        return None
    if millisecond < 0 or millisecond > 999:
        return None
    try:
        dt = datetime(year, month, day, hour, minute, second, millisecond * 1000, tzinfo=timezone.utc)
        dt = dt - timedelta(minutes=offset_minutes)
    except (OverflowError, ValueError):
        return None
    delta = dt - _UNIX_EPOCH
    ms = delta.days * 86_400_000 + delta.seconds * 1000 + delta.microseconds // 1000
    if ms < _MIN_UNIX_EPOCH_SECONDS * 1000 or ms > _MAX_UNIX_EPOCH_MS:
        return None
    return ms


def ms_to_iso_utc(ms: int | float) -> str | None:
    if not _is_finite_number(ms):
        return None
    rounded = int(math.floor(float(ms) + 0.5))
    if rounded < _MIN_UNIX_EPOCH_SECONDS * 1000 or rounded > _MAX_UNIX_EPOCH_MS:
        return None
    try:
        dt = _UNIX_EPOCH + timedelta(milliseconds=rounded)
    except (OverflowError, ValueError):
        return None
    return dt.isoformat(timespec="milliseconds").replace("+00:00", "Z")


def resolve_observed_at(options: dict | None = None) -> str:
    if isinstance(options, dict):
        ts = non_empty_string(options.get("observedAt"))
        if ts is not None:
            return ts
    return now_iso()


def parse_timestamp_ms(value: Any) -> int | None:
    if _is_finite_number(value):
        fval = float(value)
        if fval < _MIN_UNIX_EPOCH_SECONDS:
            return None
        ms = fval if fval >= 1e12 else fval * 1000.0
        rounded = int(math.floor(ms + 0.5))
        if _MIN_UNIX_EPOCH_SECONDS * 1000 <= rounded <= _MAX_UNIX_EPOCH_MS:
            return rounded
        return None
    if not isinstance(value, str):
        return None
    trimmed = value.strip()
    if not trimmed or len(trimmed) > 64:
        return None
    if _EPOCH_DIGITS_RE.fullmatch(trimmed):
        return parse_timestamp_ms(int(trimmed))
    match = _ISO_TIMESTAMP_RE.match(trimmed)
    if not match:
        return None
    year = int(match.group(1))
    month = int(match.group(2))
    day = int(match.group(3))
    hour = int(match.group(4))
    minute = int(match.group(5))
    second = int(match.group(6)) if match.group(6) else 0
    frac = int(match.group(7)[:3].ljust(3, "0")) if match.group(7) else 0
    tz = match.group(8).upper()
    offset_minutes = 0
    if tz not in ("Z", "UTC", "GMT"):
        sign = -1 if tz[0] == "-" else 1
        digits = tz[1:].replace(":", "")
        tz_hours = int(digits[:2])
        tz_mins = int(digits[2:4])
        if tz_hours > 23 or tz_mins > 59:
            return None
        offset_minutes = sign * (tz_hours * 60 + tz_mins)
    return _build_validated_utc_ms(year, month, day, hour, minute, second, frac, offset_minutes)


def normalize_iso_timestamp(value: Any) -> str | None:
    ms = parse_timestamp_ms(value)
    return None if ms is None else ms_to_iso_utc(ms)


def _parse_utc_named_date_match(
    month_name: str,
    day_str: str,
    year_str: str,
    hour_str: str,
    minute_str: str,
    second_str: str | None,
    ampm: str | None,
) -> str | None:
    month = _MONTH_NAMES.get(month_name.lower())
    if month is None:
        return None
    day = int(day_str)
    year = int(year_str)
    hour = int(hour_str)
    minute = int(minute_str)
    second = int(second_str) if second_str else 0
    if ampm:
        if hour < 1 or hour > 12:
            return None
        meridiem = ampm.lower()
        if meridiem == "am":
            hour = 0 if hour == 12 else hour
        else:
            hour = 12 if hour == 12 else hour + 12
    ms = _build_validated_utc_ms(year, month, day, hour, minute, second, 0, 0)
    return None if ms is None else ms_to_iso_utc(ms)


def parse_utc_datetime_from_text(text: str) -> str | None:
    bounded = bound_diagnostic_text(text)
    iso_match = _ISO_IN_TEXT_RE.search(bounded)
    if iso_match:
        parsed = normalize_iso_timestamp(iso_match.group(1))
        if parsed is not None:
            return parsed
    mdy = _NAMED_MONTH_UTC_RE.search(bounded)
    if mdy:
        parsed = _parse_utc_named_date_match(
            mdy.group(1), mdy.group(2), mdy.group(3), mdy.group(4), mdy.group(5), mdy.group(6), mdy.group(7),
        )
        if parsed is not None:
            return parsed
    dmy = _DAY_MONTH_UTC_RE.search(bounded)
    if dmy:
        parsed = _parse_utc_named_date_match(
            dmy.group(2), dmy.group(1), dmy.group(3), dmy.group(4), dmy.group(5), dmy.group(6), dmy.group(7),
        )
        if parsed is not None:
            return parsed
    return None


def parse_relative_reset_from_text(text: str, observed_at: str) -> str | None:
    base_ms = parse_timestamp_ms(observed_at)
    if base_ms is None:
        return None
    cue = _RESET_DURATION_CUE_RE.search(bound_diagnostic_text(text))
    if not cue:
        return None
    remainder = cue.group(1).strip()
    total_seconds = 0
    matched_any = False
    while remainder:
        token = _DURATION_TOKEN_RE.match(remainder)
        if not token:
            break
        amount = int(token.group(1))
        unit = token.group(2).lower()
        if amount < 0 or amount > 2**53 - 1:
            return None
        if unit.startswith("d"):
            total_seconds += amount * 86_400
        elif unit.startswith("h"):
            total_seconds += amount * 3_600
        elif unit.startswith("m"):
            total_seconds += amount * 60
        else:
            total_seconds += amount
        matched_any = True
        remainder = remainder[token.end():]
    if not matched_any or total_seconds <= 0 or total_seconds > _MAX_RELATIVE_RESET_SECONDS:
        return None
    return ms_to_iso_utc(base_ms + total_seconds * 1000)


def parse_utilization_percent(value: Any, scale: str = "auto") -> int | float | None:
    if not _is_finite_number(value):
        return None
    fval = float(value)
    if fval < 0.0:
        return None
    if scale == "ratio":
        return round_percent(fval * 100.0) if fval <= 1.0 else None
    if scale == "percent":
        return round_percent(fval) if fval <= 100.0 else None
    if fval <= 1.0:
        return round_percent(fval * 100.0)
    if fval <= 100.0:
        return round_percent(fval)
    return None


def sanitize_model_identifier(value: Any, allow_bare_family: bool = True) -> str | None:
    text = non_empty_string(value)
    if text is None or len(text) > 80:
        return None
    cleaned = re.sub(r"^[(\"'`\[]+|[.,;:!?)`'\"\]]+$", "", text)
    if not cleaned or len(cleaned) > 64 or "_" in cleaned:
        return None
    pattern = _ALLOWLISTED_MODEL_ID_RE if allow_bare_family else _ALLOWLISTED_TEXT_MODEL_ID_RE
    if not pattern.fullmatch(cleaned):
        return None
    return cleaned.lower()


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
