"""Claude Code subscription tier quota probe and parser."""

from __future__ import annotations

from .._probe import strip_ansi
from .._quota import (
    classify_quota_diagnostic, is_quota_aborted, non_empty_string, now_iso,
    parse_json_envelopes_safe, prepare_quota_launch, quota_error, quota_needs_auth,
    quota_unavailable, run_quota_cli, validate_quota_options,
)

_CLAUDE_PLAN_ONLY_NOTE = "Claude CLI exposes subscription tier only; live usage percentage is unavailable via CLI."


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
