"""Custom adapter quota probe (explicitly unsupported)."""

from __future__ import annotations

from .._quota import quota_unsupported, validate_quota_options


async def probe_quota(_profile: dict, options: dict) -> dict:
    validate_quota_options(options)
    return quota_unsupported("custom", "Custom adapters do not define a standard quota command.")
