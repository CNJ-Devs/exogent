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

__all__ = [
    "QUOTA_PROBERS",
    "antigravity",
    "claude",
    "codex",
    "cursor",
    "custom",
    "opencode",
]
