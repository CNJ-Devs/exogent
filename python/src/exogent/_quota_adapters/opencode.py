"""OpenCode usage statistics probe and parser."""

from __future__ import annotations

import re

from .._probe import strip_ansi
from .._quota import (
    classify_quota_diagnostic, epoch_to_iso, finite_non_negative, is_quota_aborted,
    is_unknown_subcommand_text, non_empty_string, now_iso, parse_json_envelopes_safe,
    prepare_quota_launch, probe_quota_help_async, quota_error, quota_unavailable, quota_unsupported,
    run_quota_cli, validate_quota_options,
)

_STATS_UNSUPPORTED_NOTE = "OpenCode CLI does not support the stats subcommand."
_STATS_JSON_UNSUPPORTED_NOTE = "OpenCode CLI stats command does not support --json output."


def _parse_tokens(raw) -> dict | None:
    if not isinstance(raw, dict):
        return None
    inp = finite_non_negative(raw.get("input"))
    out = finite_non_negative(raw.get("output"))
    reasoning = finite_non_negative(raw.get("reasoning"))
    cache = raw.get("cache") if isinstance(raw.get("cache"), dict) else None
    cache_read = finite_non_negative(cache.get("read") if cache and "read" in cache else raw.get("cacheRead"))
    cache_write = finite_non_negative(cache.get("write") if cache and "write" in cache else raw.get("cacheWrite"))
    explicit_total = finite_non_negative(raw.get("total"))
    if all(v is None for v in (inp, out, reasoning, cache_read, cache_write, explicit_total)):
        return None
    eff_in = inp if inp is not None else 0
    eff_out = out if out is not None else 0
    total = (
        explicit_total
        if explicit_total is not None
        else eff_in + eff_out + (reasoning or 0) + (cache_read or 0) + (cache_write or 0)
    )
    tokens: dict = {"input": eff_in, "output": eff_out, "total": total}
    if reasoning is not None:
        tokens["reasoning"] = reasoning
    if cache_read is not None:
        tokens["cacheRead"] = cache_read
    if cache_write is not None:
        tokens["cacheWrite"] = cache_write
    return tokens


def parse_opencode_usage_stats(
    payload: dict,
    period_days: int | None = None,
    checked_at: str | None = None,
) -> dict | None:
    ts = checked_at or now_iso()
    if not any(key in payload for key in ("sessions", "prompts", "steps", "tokens", "cost", "models", "range", "activeDays")):
        return None

    usage_stats: dict = {}
    if period_days is not None:
        usage_stats["periodDays"] = period_days

    raw_range = payload.get("range")
    if isinstance(raw_range, dict):
        from_iso = epoch_to_iso(raw_range.get("from"))
        to_iso = epoch_to_iso(raw_range.get("to"))
        if from_iso is not None:
            usage_stats["from"] = from_iso
        if to_iso is not None:
            usage_stats["to"] = to_iso

    for src, dst in (
        ("sessions", "sessions"),
        ("prompts", "prompts"),
        ("steps", "steps"),
        ("activeDays", "activeDays"),
    ):
        val = finite_non_negative(payload.get(src))
        if val is not None:
            usage_stats[dst] = val

    cost_val = finite_non_negative(payload.get("cost") if "cost" in payload else payload.get("costUsd"))
    if cost_val is not None:
        usage_stats["costUsd"] = cost_val

    tokens = _parse_tokens(payload.get("tokens"))
    if tokens is not None:
        usage_stats["tokens"] = tokens

    raw_models = payload.get("models")
    if isinstance(raw_models, list):
        models: list[dict] = []
        for raw_model in raw_models:
            if not isinstance(raw_model, dict):
                continue
            nested = raw_model.get("model") if isinstance(raw_model.get("model"), dict) else None
            model_id = (
                non_empty_string(nested.get("id") if nested else None)
                or non_empty_string(raw_model.get("id"))
                or non_empty_string(raw_model.get("model"))
            )
            if not model_id:
                continue
            provider = (
                non_empty_string(nested.get("providerID") if nested else None)
                or non_empty_string(nested.get("provider") if nested else None)
                or non_empty_string(raw_model.get("providerID"))
                or non_empty_string(raw_model.get("provider"))
            )
            variant = (
                non_empty_string(nested.get("variant") if nested else None)
                or non_empty_string(raw_model.get("variant"))
            )
            entry: dict = {"id": model_id}
            if provider is not None:
                entry["provider"] = provider
            if variant is not None:
                entry["variant"] = variant
            steps = finite_non_negative(raw_model.get("steps"))
            if steps is not None:
                entry["steps"] = steps
            cost = finite_non_negative(raw_model.get("cost") if "cost" in raw_model else raw_model.get("costUsd"))
            if cost is not None:
                entry["costUsd"] = cost
            model_tokens = _parse_tokens(raw_model.get("tokens"))
            if model_tokens is not None:
                entry["tokens"] = model_tokens
            models.append(entry)
        usage_stats["models"] = models

    return {
        "adapter": "opencode",
        "status": "ok",
        "kind": "usage_stats",
        "checkedAt": ts,
        "windows": [],
        "usageStats": usage_stats,
    }


async def probe_quota(profile: dict, options: dict) -> dict:
    validate_quota_options(options)
    checked_at = now_iso()
    if is_quota_aborted(options):
        return quota_error("opencode", "usage_stats", "Quota probe cancelled.", checked_at)
    days = options["days"] if options.get("days") is not None else 7
    launch = prepare_quota_launch("opencode", "opencode", profile, options)
    if launch is None:
        return quota_unavailable("opencode", "usage_stats", "CLI unavailable.", checked_at)

    help_outcome = await probe_quota_help_async(launch, ["stats", "--help"], options)
    if help_outcome["status"] == "aborted":
        return quota_error("opencode", "usage_stats", "Quota probe cancelled.", checked_at)
    if help_outcome["status"] == "timed_out":
        return quota_unavailable("opencode", "usage_stats", "Quota probe timed out.", checked_at)
    if help_outcome["status"] == "unavailable":
        return quota_unavailable("opencode", "usage_stats", "CLI unavailable.", checked_at)
    if help_outcome["status"] == "failed":
        return classify_quota_diagnostic("opencode", "usage_stats", help_outcome["text"], checked_at)

    help_text = help_outcome["text"] if help_outcome["status"] == "ok" else None
    if help_text is not None:
        if is_unknown_subcommand_text(help_text):
            return quota_unsupported("opencode", _STATS_UNSUPPORTED_NOTE, checked_at)
        is_stats_help = (
            re.search(r"\bopencode\s+stats\b", help_text, re.I) is not None
            or re.search(r"\busage statistics\b", help_text, re.I) is not None
            or re.search(r"(?:^|[\s,])--days\b", help_text) is not None
        )
        if not is_stats_help:
            return quota_unsupported("opencode", _STATS_UNSUPPORTED_NOTE, checked_at)
        if re.search(r"(?:^|[\s,])--json\b", help_text) is None:
            return quota_unsupported("opencode", _STATS_JSON_UNSUPPORTED_NOTE, checked_at)

    use_days = help_text is None or re.search(r"(?:^|[\s,])--days\b", help_text) is not None
    args = ["stats"]
    if use_days:
        args.extend(["--days", str(days)])
    args.append("--json")
    if options.get("isolation") is not None and help_text is not None and re.search(r"(?:^|[\s,])--standalone\b", help_text):
        args.append("--standalone")

    exit_info = await run_quota_cli(launch, args, options)
    if exit_info["aborted"]:
        return quota_error("opencode", "usage_stats", "Quota probe cancelled.", checked_at)
    if exit_info["timedOut"]:
        return quota_unavailable("opencode", "usage_stats", "Quota probe timed out.", checked_at)
    if exit_info["missingExecutable"]:
        return quota_unavailable("opencode", "usage_stats", "CLI unavailable.", checked_at)

    records = parse_json_envelopes_safe(exit_info["stdout"])
    if records:
        payload = records[-1]
        if exit_info["exitCode"] == 0:
            parsed = parse_opencode_usage_stats(payload, days if use_days else None, checked_at)
            if parsed is not None:
                return parsed
        return classify_quota_diagnostic(
            "opencode", "usage_stats", payload, checked_at, _STATS_UNSUPPORTED_NOTE,
            "Invalid executor response." if exit_info["exitCode"] == 0 else None,
        )

    combined = strip_ansi(exit_info["stdout"] + "\n" + exit_info["stderr"]).strip()
    if exit_info["exitCode"] == 0:
        return quota_error("opencode", "usage_stats", "Invalid executor response.", checked_at)
    return classify_quota_diagnostic("opencode", "usage_stats", combined, checked_at, _STATS_UNSUPPORTED_NOTE)
