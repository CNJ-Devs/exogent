"""Per-provider quota probe registry."""

from . import antigravity, claude, codex, cursor, custom, opencode

QUOTA_PROBERS = {
    "antigravity": antigravity.probe_quota,
    "claude": claude.probe_quota,
    "codex": codex.probe_quota,
    "cursor": cursor.probe_quota,
    "custom": custom.probe_quota,
    "opencode": opencode.probe_quota,
}

PASSIVE_QUOTA_PARSERS = {
    "claude": claude.parse_claude_rate_limit_event,
    "cursor": cursor.parse_cursor_quota_limit_observation,
}

__all__ = [
    "PASSIVE_QUOTA_PARSERS",
    "QUOTA_PROBERS",
    "antigravity",
    "claude",
    "codex",
    "cursor",
    "custom",
    "opencode",
]
