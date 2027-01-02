import asyncio
import json
import os
import stat
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from exogent import clear_cli_help_cache, get_builtin_adapter, probe_quota
from exogent.adapters import (
    parse_antigravity_quota_json,
    parse_antigravity_quota_text,
    parse_claude_auth_quota,
    parse_codex_rate_limits,
    parse_cursor_quota_json,
    parse_cursor_quota_text,
    parse_opencode_usage_stats,
)

FIXED_CHECKED_AT = "2026-12-31T15:00:00.000Z"

AGY_JSON_PAYLOAD = {
    "status": "SUCCESS",
    "command": {
        "name": "usage",
        "data": {
            "groups": [
                {
                    "name": "Gemini Models",
                    "buckets": [
                        {
                            "id": "gemini-weekly",
                            "name": "Weekly Limit Remaining",
                            "window": "weekly",
                            "remaining_fraction": 0.51137966,
                            "reset_time": "2027-01-01T05:12:35Z",
                        },
                        {
                            "id": "gemini-5h",
                            "name": "Five Hour Limit Remaining",
                            "window": "5h",
                            "remaining_fraction": 0.85097945,
                            "reset_time": "2026-12-31T15:51:42Z",
                        },
                    ],
                },
                {
                    "name": "Claude and GPT models",
                    "buckets": [
                        {
                            "id": "3p-weekly",
                            "name": "Weekly Limit Remaining",
                            "window": "weekly",
                            "remaining_fraction": 0.10525544,
                            "reset_time": "2027-01-04T13:05:57Z",
                        },
                        {
                            "id": "3p-5h",
                            "name": "Five Hour Limit Remaining",
                            "window": "5h",
                            "remaining_fraction": 1,
                        },
                    ],
                },
            ],
        },
    },
}

AGY_TEXT_OUTPUT = "\n".join([
    "\r⠋ Fetching usage...\r⠙ Fetching usage...\rQuota:",
    "Gemini Models          Weekly Limit Remaining     51%   2027-01-01 13:12 CST",
    "Gemini Models          Five Hour Limit Remaining  84%   2026-12-31 23:51 CST",
    "Claude and GPT models  Weekly Limit Remaining     11%   2027-01-04 21:05 CST",
    "Claude and GPT models  Five Hour Limit Remaining  100%  ",
])

CURSOR_JSON_PAYLOAD = {
    "status": "ok",
    "plan": "Pro+",
    "period": "monthly",
    "usedPercent": 3.4401337792642144,
    "resetsAt": "2027-01-07T18:31:56Z",
    "payAsYouGo": {"mode": "disabled"},
    "partialFailure": None,
}

CODEX_RPC_RESULT = {
    "ordinaryUsageAllowed": False,
    "rateLimits": {
        "limitId": "codex",
        "limitName": None,
        "primary": {"usedPercent": 100, "windowDurationMins": 10080, "resetsAt": 1799199578},
        "secondary": None,
        "credits": {"hasCredits": False, "unlimited": False, "balance": "0"},
        "planType": "pro",
        "rateLimitReachedType": "rate_limit_reached",
    },
    "rateLimitsByLimitId": {
        "codex": {
            "limitId": "codex",
            "limitName": None,
            "primary": {"usedPercent": 100, "windowDurationMins": 10080, "resetsAt": 1799199578},
            "secondary": None,
            "credits": {"hasCredits": False, "unlimited": False, "balance": "0"},
            "planType": "pro",
            "rateLimitReachedType": "rate_limit_reached",
        },
    },
    "accountId": "sensitive-account-id-1234",
}

CLAUDE_AUTH_PAYLOAD = {
    "loggedIn": True,
    "authMethod": "claude.ai",
    "email": "sensitive-user@example.invalid",
    "orgId": "sensitive-org-id",
    "orgName": "Sensitive Org",
    "subscriptionType": "max",
    "planTier": "max_5x",
    "loginExpiresAt": "2027-01-30T04:10:07.826Z",
}

OPENCODE_STATS_PAYLOAD = {
    "range": {"from": 1798128000000, "to": 1798729376566},
    "sessions": 1,
    "prompts": 1,
    "steps": 2,
    "tokens": {
        "input": 19305,
        "output": 104,
        "reasoning": 28,
        "cache": {"read": 3072, "write": 0},
    },
    "cost": 0,
    "activeDays": 1,
    "models": [
        {
            "model": {"id": "deepseek-v4.1-flash-free", "providerID": "opencode", "variant": "default"},
            "steps": 2,
            "tokens": {"input": 19305, "output": 104, "reasoning": 28, "cache": {"read": 3072, "write": 0}},
            "cost": 0,
        },
    ],
}


def _write_executable(directory: Path, name: str, py_body: str) -> Path:
    script = directory / f"{name}.py"
    script.write_text(py_body, encoding="utf-8")
    if os.name == "nt":
        cmd = directory / f"{name}.cmd"
        cmd.write_text(f'@echo off\r\n"{sys.executable}" "{script}" %*\r\n', encoding="utf-8")
        return cmd
    wrapper = directory / name
    wrapper.write_text(f'#!/bin/sh\nexec "{sys.executable}" "{script}" "$@"\n', encoding="utf-8")
    wrapper.chmod(stat.S_IRWXU)
    return wrapper


def _pid_alive(pid: int) -> bool:
    if os.name == "nt":
        return False
    try:
        os.kill(pid, 0)
        return True
    except ProcessLookupError:
        return False
    except PermissionError:
        return True


async def _wait_until_dead(pid: int, timeout_s: float = 1.0) -> bool:
    loop = asyncio.get_running_loop()
    deadline = loop.time() + timeout_s
    while loop.time() < deadline:
        if not _pid_alive(pid):
            return True
        await asyncio.sleep(0.015)
    return not _pid_alive(pid)


async def _wait_for_file(path: Path, timeout_s: float = 2.0) -> bool:
    loop = asyncio.get_running_loop()
    deadline = loop.time() + timeout_s
    while loop.time() < deadline:
        if path.exists():
            return True
        await asyncio.sleep(0.015)
    return path.exists()


class QuotaParserTests(unittest.TestCase):
    def test_antigravity_json_and_text_parsers(self):
        parsed = parse_antigravity_quota_json(AGY_JSON_PAYLOAD, FIXED_CHECKED_AT)
        self.assertEqual(parsed, {
            "adapter": "antigravity",
            "status": "ok",
            "kind": "quota",
            "checkedAt": FIXED_CHECKED_AT,
            "exhausted": False,
            "windows": [
                {
                    "id": "gemini-weekly",
                    "group": "Gemini Models",
                    "label": "Weekly Limit Remaining",
                    "window": "weekly",
                    "remainingPercent": 51.1,
                    "usedPercent": 48.9,
                    "resetsAt": "2027-01-01T05:12:35Z",
                },
                {
                    "id": "gemini-5h",
                    "group": "Gemini Models",
                    "label": "Five Hour Limit Remaining",
                    "window": "5h",
                    "remainingPercent": 85.1,
                    "usedPercent": 14.9,
                    "resetsAt": "2026-12-31T15:51:42Z",
                },
                {
                    "id": "3p-weekly",
                    "group": "Claude and GPT models",
                    "label": "Weekly Limit Remaining",
                    "window": "weekly",
                    "remainingPercent": 10.5,
                    "usedPercent": 89.5,
                    "resetsAt": "2027-01-04T13:05:57Z",
                },
                {
                    "id": "3p-5h",
                    "group": "Claude and GPT models",
                    "label": "Five Hour Limit Remaining",
                    "window": "5h",
                    "remainingPercent": 100,
                    "usedPercent": 0,
                },
            ],
        })

        partial = parse_antigravity_quota_json({
            "status": "SUCCESS",
            "command": {"name": "usage", "data": {"groups": [
                {"name": "Group A", "buckets": [{"id": "a", "name": "Weekly", "remaining_fraction": 0}]},
                {"name": "Group B", "buckets": [{"id": "b", "name": "Weekly", "remaining_fraction": 0.4}]},
            ]}},
        }, FIXED_CHECKED_AT)
        self.assertFalse(partial["exhausted"])

        full = parse_antigravity_quota_json({
            "status": "SUCCESS",
            "command": {"name": "usage", "data": {"groups": [
                {"name": "Group A", "buckets": [{"id": "a", "name": "Weekly", "remaining_fraction": -0.2}]},
                {"name": "Group B", "buckets": [{"id": "b", "name": "Weekly", "remaining_fraction": 0}]},
            ]}},
        }, FIXED_CHECKED_AT)
        self.assertTrue(full["exhausted"])
        self.assertEqual(full["windows"][0]["remainingPercent"], 0)
        self.assertEqual(full["windows"][0]["usedPercent"], 100)

        # Near-zero positive remaining_fraction rounds to 0% display but is NOT exhausted.
        near_zero = parse_antigravity_quota_json({
            "status": "SUCCESS",
            "command": {"name": "usage", "data": {"groups": [
                {"name": "Group A", "buckets": [{"id": "a", "name": "Weekly", "remaining_fraction": 0.0004}]},
            ]}},
        }, FIXED_CHECKED_AT)
        self.assertFalse(near_zero["exhausted"])
        self.assertEqual(near_zero["windows"][0]["remainingPercent"], 0)

        # Malformed or huge-int buckets (including buckets: None) fail closed without falling back to response text.
        self.assertIsNone(parse_antigravity_quota_json({
            "status": "SUCCESS",
            "response": "Gemini Models\tWeekly Limit Remaining\t51%\t",
            "command": {"name": "usage", "data": {"groups": [
                {"name": "Group A", "buckets": None},
            ]}},
        }, FIXED_CHECKED_AT))
        self.assertIsNone(parse_antigravity_quota_json({
            "status": "SUCCESS",
            "command": {"name": "usage", "data": {"groups": [
                {"name": "Group A", "buckets": [{"id": "bad", "name": "Weekly"}]},
            ]}},
        }, FIXED_CHECKED_AT))
        self.assertIsNone(parse_antigravity_quota_json({
            "status": "SUCCESS",
            "command": {"name": "usage", "data": {"groups": [
                {"name": "Group A", "buckets": [
                    {"id": "ok", "name": "Weekly", "remaining_fraction": 0.5},
                    {"id": "bad", "name": "5h", "remaining_fraction": 10**400},
                ]},
            ]}},
        }, FIXED_CHECKED_AT))

        text_parsed = parse_antigravity_quota_text(AGY_TEXT_OUTPUT, FIXED_CHECKED_AT)
        self.assertEqual(len(text_parsed["windows"]), 4)
        self.assertEqual(text_parsed["windows"][0]["remainingPercent"], 51)
        self.assertEqual(text_parsed["windows"][1]["window"], "5h")
        self.assertIsNone(parse_antigravity_quota_json({"status": "ERROR", "response": "Please log in"}))

    def test_cursor_json_and_text_parsers(self):
        self.assertEqual(parse_cursor_quota_json(CURSOR_JSON_PAYLOAD, FIXED_CHECKED_AT), {
            "adapter": "cursor",
            "status": "ok",
            "kind": "quota",
            "checkedAt": FIXED_CHECKED_AT,
            "plan": "Pro+",
            "exhausted": False,
            "windows": [{
                "id": "monthly",
                "label": "Monthly limit",
                "window": "monthly",
                "usedPercent": 3.4,
                "remainingPercent": 96.6,
                "resetsAt": "2027-01-07T18:31:56Z",
            }],
        })

        clamped = parse_cursor_quota_json({
            "status": "ok",
            "plan": "Pro+",
            "period": "monthly",
            "usedPercent": 112.7,
            "payAsYouGo": {"mode": "enabled", "balance": "25.00"},
        }, FIXED_CHECKED_AT)
        self.assertTrue(clamped["exhausted"])
        self.assertEqual(clamped["windows"][0]["usedPercent"], 100)
        self.assertEqual(clamped["credits"], {"hasCredits": True, "unlimited": False, "balance": "25.00"})

        # Near-100 usedPercent (99.96) is not exhausted; whole-number float balance formats as "25".
        near_full = parse_cursor_quota_json({
            "status": "ok",
            "plan": "Pro+",
            "period": "monthly",
            "usedPercent": 99.96,
            "payAsYouGo": {"mode": "enabled", "balance": 25.0},
        }, FIXED_CHECKED_AT)
        self.assertFalse(near_full["exhausted"])
        self.assertEqual(near_full["windows"][0]["usedPercent"], 100)
        self.assertEqual(near_full["credits"], {"hasCredits": True, "unlimited": False, "balance": "25"})

        text_parsed = parse_cursor_quota_text("Plan: Pro+\nMonthly limit: 3%\nNext reset: January 8, 02:31\n", FIXED_CHECKED_AT)
        self.assertEqual(text_parsed, {
            "adapter": "cursor",
            "status": "ok",
            "kind": "quota",
            "checkedAt": FIXED_CHECKED_AT,
            "plan": "Pro+",
            "exhausted": False,
            "windows": [{
                "id": "monthly",
                "label": "Monthly limit",
                "window": "monthly",
                "usedPercent": 3,
                "remainingPercent": 97,
                "resetsAt": "January 8, 02:31",
            }],
        })

    def test_codex_rate_limits_parser(self):
        parsed = parse_codex_rate_limits(CODEX_RPC_RESULT, FIXED_CHECKED_AT)
        self.assertEqual(parsed, {
            "adapter": "codex",
            "status": "ok",
            "kind": "quota",
            "checkedAt": FIXED_CHECKED_AT,
            "plan": "pro",
            "exhausted": True,
            "windows": [{
                "id": "codex-primary",
                "group": "codex",
                "label": "Weekly limit",
                "window": "weekly",
                "usedPercent": 100,
                "remainingPercent": 0,
                "resetsAt": "2027-01-06T01:39:38.000Z",
            }],
            "credits": {"hasCredits": False, "unlimited": False, "balance": "0"},
        })
        self.assertNotIn("sensitive-account-id", json.dumps(parsed))

        multi = parse_codex_rate_limits({
            "ordinaryUsageAllowed": True,
            "rateLimits": {
                "limitId": "codex",
                "primary": {"usedPercent": 25, "windowDurationMins": 300, "resetsAt": 1799000000},
                "secondary": {"usedPercent": 60.45, "windowDurationMins": 10080, "resetsAt": 1799199578},
                "planType": "plus",
            },
            "rateLimitsByLimitId": {
                "codex": {"limitId": "codex", "primary": {"usedPercent": 25, "windowDurationMins": 300}},
                "codex_spark": {
                    "limitId": "codex_spark",
                    "limitName": "Spark Models",
                    "primary": {"usedPercent": 100, "windowDurationMins": 1440, "resetsAt": 1799050000},
                },
            },
        }, FIXED_CHECKED_AT)
        self.assertFalse(multi["exhausted"])
        self.assertEqual([w["id"] for w in multi["windows"]], ["codex-primary", "codex-secondary", "codex-spark-primary"])
        self.assertEqual(multi["windows"][1]["usedPercent"], 60.5)
        self.assertEqual(multi["windows"][1]["remainingPercent"], 39.5)

        empty = parse_codex_rate_limits({"rateLimits": None, "rateLimitsByLimitId": {}}, FIXED_CHECKED_AT)
        self.assertEqual(empty["status"], "unsupported")
        self.assertEqual(empty["kind"], "unsupported")

        # Empty rateLimits stub merges with populated rateLimitsByLimitId entry; float balance formats cleanly.
        merged = parse_codex_rate_limits({
            "rateLimits": {"limitId": "codex", "primary": None, "secondary": None},
            "rateLimitsByLimitId": {
                "codex": {
                    "limitId": "codex",
                    "primary": {"usedPercent": 99.96, "windowDurationMins": 300},
                    "planType": "pro",
                    "credits": {"hasCredits": True, "unlimited": False, "balance": 25.0},
                },
            },
        }, FIXED_CHECKED_AT)
        self.assertEqual(merged["status"], "ok")
        self.assertEqual(merged["plan"], "pro")
        self.assertFalse(merged["exhausted"])
        self.assertEqual(merged["credits"], {"hasCredits": True, "unlimited": False, "balance": "25"})
        self.assertEqual(merged["windows"][0]["usedPercent"], 100)

        # Explicit ordinaryUsageAllowed=True is honored even when primary usedPercent == 100.
        allowed = parse_codex_rate_limits({
            "ordinaryUsageAllowed": True,
            "rateLimits": {"limitId": "codex", "primary": {"usedPercent": 100, "windowDurationMins": 300}},
        }, FIXED_CHECKED_AT)
        self.assertFalse(allowed["exhausted"])

    def test_claude_and_opencode_parsers(self):
        claude_ok = parse_claude_auth_quota(CLAUDE_AUTH_PAYLOAD, FIXED_CHECKED_AT)
        self.assertEqual(claude_ok, {
            "adapter": "claude",
            "status": "ok",
            "kind": "plan_only",
            "checkedAt": FIXED_CHECKED_AT,
            "plan": "max_5x",
            "windows": [],
            "note": "Claude CLI exposes subscription tier only; live usage percentage is unavailable via CLI.",
        })
        self.assertNotIn("sensitive", json.dumps(claude_ok))
        self.assertEqual(parse_claude_auth_quota({"loggedIn": False}, FIXED_CHECKED_AT)["status"], "needs_auth")
        self.assertIsNone(parse_claude_auth_quota({}, FIXED_CHECKED_AT))

        oc = parse_opencode_usage_stats(OPENCODE_STATS_PAYLOAD, 7, FIXED_CHECKED_AT)
        self.assertEqual(oc, {
            "adapter": "opencode",
            "status": "ok",
            "kind": "usage_stats",
            "checkedAt": FIXED_CHECKED_AT,
            "windows": [],
            "usageStats": {
                "periodDays": 7,
                "from": "2026-12-24T16:00:00.000Z",
                "to": "2026-12-31T15:02:56.566Z",
                "sessions": 1,
                "prompts": 1,
                "steps": 2,
                "activeDays": 1,
                "costUsd": 0,
                "tokens": {
                    "input": 19305,
                    "output": 104,
                    "reasoning": 28,
                    "cacheRead": 3072,
                    "cacheWrite": 0,
                    "total": 22509,
                },
                "models": [{
                    "id": "deepseek-v4.1-flash-free",
                    "provider": "opencode",
                    "variant": "default",
                    "steps": 2,
                    "costUsd": 0,
                    "tokens": {
                        "input": 19305,
                        "output": 104,
                        "reasoning": 28,
                        "cacheRead": 3072,
                        "cacheWrite": 0,
                        "total": 22509,
                    },
                }],
            },
        })
        self.assertIsNone(parse_opencode_usage_stats({"unrelated": True}, 7, FIXED_CHECKED_AT))


class HermeticQuotaSubprocessTests(unittest.IsolatedAsyncioTestCase):
    def tearDown(self):
        clear_cli_help_cache()

    async def test_antigravity_json_text_unsupported_and_auth(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp).resolve()
            modern = root / "agy-modern.py"
            modern.write_text(
                "import json, sys\n"
                "args = ' '.join(sys.argv[1:])\n"
                "if args == 'usage --help': print('Usage: agy usage [flags]\\n  --json  JSON output')\n"
                f"elif args == 'usage --json': print({json.dumps(AGY_JSON_PAYLOAD)!r})\n"
                "else: sys.exit(1)\n",
                encoding="utf-8",
            )
            res = await probe_quota("antigravity", {"command": sys.executable, "commandArgs": [str(modern)]})
            self.assertEqual(res["status"], "ok")
            self.assertEqual(len(res["windows"]), 4)
            self.assertEqual(res["windows"][0]["remainingPercent"], 51.1)

            legacy = root / "agy-legacy.py"
            legacy.write_text(
                "import sys\n"
                "args = ' '.join(sys.argv[1:])\n"
                "if args == 'usage --help': print('Usage: agy usage\\nShow account quota usage')\n"
                f"elif args == 'usage': sys.stdout.write({AGY_TEXT_OUTPUT!r} + '\\n')\n"
                "else: sys.exit(1)\n",
                encoding="utf-8",
            )
            leg_res = await probe_quota("antigravity", {"command": sys.executable, "commandArgs": [str(legacy)]})
            self.assertEqual(leg_res["status"], "ok")
            self.assertEqual(leg_res["windows"][1]["remainingPercent"], 84)

            ancient = root / "agy-ancient.py"
            ancient.write_text("import sys\nsys.stderr.write('unknown command usage\\n')\nsys.exit(1)\n", encoding="utf-8")
            anc_res = await probe_quota("antigravity", {"command": sys.executable, "commandArgs": [str(ancient)]})
            self.assertEqual(anc_res["status"], "unsupported")
            self.assertEqual(anc_res["kind"], "unsupported")

            auth_fail = root / "agy-auth.py"
            auth_fail.write_text(
                "import sys\n"
                "args = ' '.join(sys.argv[1:])\n"
                "if args == 'usage --help': print('Usage: agy usage\\n  --json')\n"
                "else: print('{\"status\":\"ERROR\",\"response\":\"Please log in (secret-xyz)\"}')\n",
                encoding="utf-8",
            )
            auth_res = await probe_quota("antigravity", {"command": sys.executable, "commandArgs": [str(auth_fail)]})
            self.assertEqual(auth_res["status"], "needs_auth")
            self.assertNotIn("secret-xyz", json.dumps(auth_res))

            malformed = root / "agy-malformed.py"
            malformed.write_text(
                "import sys\n"
                "args = ' '.join(sys.argv[1:])\n"
                "if args == 'usage --help': print('Usage: agy usage\\n  --json')\n"
                "else: print('{\"status\":\"SUCCESS\",\"response\":\"Please log in\\\\nGemini Models\\\\tWeekly\\\\t51%\",\"command\":{\"name\":\"usage\",\"data\":{\"groups\":[{\"name\":\"G\",\"buckets\":null}]}}}')\n",
                encoding="utf-8",
            )
            mal_res = await probe_quota("antigravity", {"command": sys.executable, "commandArgs": [str(malformed)]})
            self.assertEqual(mal_res["status"], "error")
            self.assertEqual(mal_res["error"], "Invalid executor response.")

    async def test_cursor_grok_path_text_legacy_and_transport(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp).resolve()
            grok_dir = root / "grok-only"
            grok_dir.mkdir()
            _write_executable(
                grok_dir,
                "grok",
                "import sys\n"
                "args = ' '.join(sys.argv[1:])\n"
                "if args == 'usage --help': print('Usage: grok usage [OPTIONS]\\n  --json  JSON')\n"
                f"elif args == 'usage --json': print({json.dumps(CURSOR_JSON_PAYLOAD)!r})\n"
                "else: sys.exit(1)\n",
            )
            res = await probe_quota("cursor", {}, {"probeEnv": {"PATH": str(grok_dir)}})
            self.assertEqual(res["status"], "ok")
            self.assertEqual(res["plan"], "Pro+")
            self.assertEqual(res["windows"][0]["usedPercent"], 3.4)

            legacy_dir = root / "legacy-cursor"
            legacy_dir.mkdir()
            _write_executable(
                legacy_dir,
                "cursor-agent",
                "print('Usage: cursor-agent [options]\\n  --output-format <fmt>\\n  --workspace <dir>\\n  --sandbox <m>')\n",
            )
            legacy_res = await probe_quota("cursor", {}, {"probeEnv": {"PATH": str(legacy_dir)}})
            self.assertEqual(legacy_res["status"], "unsupported")
            self.assertEqual(legacy_res["kind"], "unsupported")

            # Custom spawnTransport must NOT rewrite cursor-agent to grok via host PATH.
            seen = []

            def transport(spec, launch):
                seen.append(spec["command"])
                return launch({
                    "command": sys.executable,
                    "args": ["-c", f"print({json.dumps(CURSOR_JSON_PAYLOAD)!r})"],
                    "cwd": spec["cwd"],
                })

            with patch.dict(os.environ, {"PATH": str(grok_dir)}):
                tr_res = await probe_quota("cursor", {}, {"spawnTransport": transport})
            self.assertEqual(tr_res["status"], "ok")
            self.assertEqual(seen, ["cursor-agent"])

    async def test_codex_app_server_rpc_and_process_group_teardown(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp).resolve()
            ok_pid_file = root / "pids-ok.json"
            timeout_pid_file = root / "pids-timeout.json"
            cancel_pid_file = root / "pids-cancel.json"
            fake_codex = root / "fake-codex.py"
            fake_codex.write_text(
                f"import json, os, signal, subprocess, sys, time\n"
                f"scenario = os.environ.get('CODEX_SCENARIO', 'ok')\n"
                f"pid_file = os.environ.get('PID_FILE', '')\n"
                f"if scenario == 'no-subcommand':\n"
                f"    sys.stderr.write(\"error: unrecognized subcommand 'app-server'\\n\")\n"
                f"    sys.exit(2)\n"
                f"if pid_file and scenario in ('ok', 'hang'):\n"
                f"    if scenario == 'ok' or os.name == 'nt':\n"
                f"        gc_code = 'import signal, time; signal.signal(signal.SIGTERM, signal.SIG_IGN); time.sleep(60)' if scenario == 'ok' else 'import time; time.sleep(60)'\n"
                f"        gc = subprocess.Popen([sys.executable, '-c', gc_code])\n"
                f"    else:\n"
                f"        gc = subprocess.Popen(['/bin/sh', '-c', 'sleep 60'])\n"
                f"    tmp_path = pid_file + '.tmp'\n"
                f"    with open(tmp_path, 'w') as f:\n"
                f"        json.dump({{'serverPid': os.getpid(), 'grandchildPid': gc.pid}}, f)\n"
                f"    os.replace(tmp_path, pid_file)\n"
                f"for raw in sys.stdin:\n"
                f"    if scenario == 'hang':\n"
                f"        time.sleep(60)\n"
                f"        continue\n"
                f"    msg = json.loads(raw)\n"
                f"    method = msg.get('method')\n"
                f"    if method == 'initialize':\n"
                f"        print(json.dumps({{'method': 'account/status', 'params': {{}}}}), flush=True)\n"
                f"        print(json.dumps({{'id': 'srv-1', 'method': 'unknown/ping', 'params': {{}}}}), flush=True)\n"
                f"        print(json.dumps({{'id': msg['id'], 'result': {{'userAgent': 'fake'}}}}), flush=True)\n"
                f"    elif method == 'account/rateLimits/read':\n"
                f"        if scenario == 'unsupported-method':\n"
                f"            print(json.dumps({{'id': msg['id'], 'error': {{'code': -32601, 'message': 'Method not found'}}}}), flush=True)\n"
                f"        elif scenario == 'unsupported-serde':\n"
                f"            print(json.dumps({{'id': msg['id'], 'error': {{'code': -32600, 'message': 'Invalid request: unknown variant `account/rateLimits/read`'}}}}), flush=True)\n"
                f"        elif scenario == 'internal-decode-error':\n"
                f"            print(json.dumps({{'id': msg['id'], 'error': {{'code': -32603, 'message': 'Internal error: unknown variant `prolite`'}}}}), flush=True)\n"
                f"        elif scenario == 'unauthorized':\n"
                f"            print(json.dumps({{'id': msg['id'], 'error': {{'codexErrorInfo': 'unauthorized', 'message': 'secret-leak'}}}}), flush=True)\n"
                f"        elif scenario == 'deep-json':\n"
                f"            print(('[' * 2000) + (']' * 2000), flush=True)\n"
                f"        else:\n"
                f"            print(json.dumps({{'id': msg['id'], 'result': {CODEX_RPC_RESULT!r}}}), flush=True)\n",
                encoding="utf-8",
            )

            ok = await probe_quota("codex", {
                "command": sys.executable, "commandArgs": [str(fake_codex)], "env": {"PID_FILE": str(ok_pid_file)},
            })
            self.assertEqual(ok["status"], "ok")
            self.assertEqual(ok["plan"], "pro")
            self.assertTrue(ok["exhausted"])
            self.assertEqual(ok["windows"][0]["usedPercent"], 100)
            self.assertTrue(ok_pid_file.exists())
            pids = json.loads(ok_pid_file.read_text(encoding="utf-8"))
            self.assertTrue(await _wait_until_dead(pids["serverPid"]))
            if os.name != "nt":
                self.assertTrue(await _wait_until_dead(pids["grandchildPid"]))

            for scenario in ("unsupported-method", "unsupported-serde"):
                unsup = await probe_quota("codex", {
                    "command": sys.executable, "commandArgs": [str(fake_codex)],
                    "env": {"CODEX_SCENARIO": scenario},
                })
                self.assertEqual(unsup["status"], "unsupported")

            internal_decode = await probe_quota("codex", {
                "command": sys.executable, "commandArgs": [str(fake_codex)],
                "env": {"CODEX_SCENARIO": "internal-decode-error"},
            })
            self.assertEqual(internal_decode["status"], "error")

            unauth = await probe_quota("codex", {
                "command": sys.executable, "commandArgs": [str(fake_codex)],
                "env": {"CODEX_SCENARIO": "unauthorized"},
            })
            self.assertEqual(unauth["status"], "needs_auth")
            self.assertNotIn("secret-leak", json.dumps(unauth))

            deep = await probe_quota("codex", {
                "command": sys.executable, "commandArgs": [str(fake_codex)],
                "env": {"CODEX_SCENARIO": "deep-json"},
            })
            self.assertEqual(deep["status"], "error")

            no_sub = await probe_quota("codex", {
                "command": sys.executable, "commandArgs": [str(fake_codex)],
                "env": {"CODEX_SCENARIO": "no-subcommand"},
            })
            self.assertEqual(no_sub["status"], "unsupported")

            timed_out = await probe_quota(
                "codex",
                {
                    "command": sys.executable,
                    "commandArgs": [str(fake_codex)],
                    "env": {"CODEX_SCENARIO": "hang", "PID_FILE": str(timeout_pid_file)},
                },
                {"timeoutMs": 3000},
            )
            self.assertEqual(timed_out["status"], "unavailable")
            self.assertEqual(timed_out["error"], "Quota probe timed out.")
            self.assertTrue(timeout_pid_file.exists())
            hang_pids = json.loads(timeout_pid_file.read_text(encoding="utf-8"))
            self.assertTrue(await _wait_until_dead(hang_pids["serverPid"]))
            if os.name != "nt":
                self.assertTrue(await _wait_until_dead(hang_pids["grandchildPid"]))

            abort_event = asyncio.Event()
            cancel_task = asyncio.create_task(probe_quota(
                "codex",
                {
                    "command": sys.executable,
                    "commandArgs": [str(fake_codex)],
                    "env": {"CODEX_SCENARIO": "hang", "PID_FILE": str(cancel_pid_file)},
                },
                {"timeoutMs": 5000, "signal": abort_event},
            ))
            self.assertTrue(await _wait_for_file(cancel_pid_file))
            abort_event.set()
            cancelled = await cancel_task
            self.assertEqual(cancelled["status"], "error")
            self.assertEqual(cancelled["error"], "Quota probe cancelled.")
            cancel_pids = json.loads(cancel_pid_file.read_text(encoding="utf-8"))
            self.assertTrue(await _wait_until_dead(cancel_pids["serverPid"]))
            if os.name != "nt":
                self.assertTrue(await _wait_until_dead(cancel_pids["grandchildPid"]))

    async def test_claude_opencode_custom_and_error_guards(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp).resolve()
            fake_claude = root / "fake-claude.py"
            fake_claude.write_text(
                "import json, os, sys\n"
                "mode = os.environ.get('CLAUDE_MODE', 'ok')\n"
                f"if mode == 'ok': print({json.dumps(CLAUDE_AUTH_PAYLOAD)!r})\n"
                "elif mode == 'logged-out': print(json.dumps({'loggedIn': False})); sys.exit(1)\n"
                "else: print('{}')\n",
                encoding="utf-8",
            )
            ok = await probe_quota("claude", {"command": sys.executable, "commandArgs": [str(fake_claude)]})
            self.assertEqual(ok["status"], "ok")
            self.assertEqual(ok["kind"], "plan_only")
            self.assertEqual(ok["plan"], "max_5x")
            self.assertNotIn("sensitive-user", json.dumps(ok))

            out = await probe_quota("claude", {
                "command": sys.executable, "commandArgs": [str(fake_claude)], "env": {"CLAUDE_MODE": "logged-out"},
            })
            self.assertEqual(out["status"], "needs_auth")

            bad = await probe_quota("claude", {
                "command": sys.executable, "commandArgs": [str(fake_claude)], "env": {"CLAUDE_MODE": "bad"},
            })
            self.assertEqual(bad["status"], "error")

            fake_oc = root / "fake-opencode.py"
            fake_oc.write_text(
                "import os, sys\n"
                "args = ' '.join(sys.argv[1:])\n"
                "mode = os.environ.get('OC_MODE', 'ok')\n"
                "if args == 'stats --help':\n"
                "    if mode == 'no-json': print('USAGE\\n  opencode stats [flags]\\n  --days integer')\n"
                "    elif mode == 'no-stats': sys.stderr.write('unknown command stats\\n'); sys.exit(1)\n"
                "    else: print('USAGE\\n  opencode stats [flags]\\n  --days integer\\n  --json\\n  --standalone')\n"
                "elif args == 'stats --days 14 --json':\n"
                f"    print({json.dumps(OPENCODE_STATS_PAYLOAD)!r})\n"
                "elif args == 'stats --days 7 --json --standalone':\n"
                "    if os.environ.get('OPENAI_API_KEY'): sys.stderr.write('LEAKED'); sys.exit(1)\n"
                f"    print({json.dumps(OPENCODE_STATS_PAYLOAD)!r})\n"
                "else: sys.exit(1)\n",
                encoding="utf-8",
            )
            oc14 = await probe_quota("opencode", {"command": sys.executable, "commandArgs": [str(fake_oc)]}, {"days": 14})
            self.assertEqual(oc14["status"], "ok")
            self.assertEqual(oc14["usageStats"]["periodDays"], 14)

            with patch.dict(os.environ, {"OPENAI_API_KEY": "host-secret"}):
                oc_iso = await probe_quota(
                    "opencode",
                    {"command": sys.executable, "commandArgs": [str(fake_oc)]},
                    {"isolation": {"profileDir": str(root / "oc-iso"), "baseEnvKeys": []}},
                )
            self.assertEqual(oc_iso["status"], "ok")

            oc_no_json_script = root / "fake-opencode-no-json.py"
            oc_no_json_script.write_text("print('USAGE\\n  opencode stats [flags]\\n  --days integer')\n", encoding="utf-8")
            oc_no_json = await probe_quota("opencode", {
                "command": sys.executable, "commandArgs": [str(oc_no_json_script)],
            })
            self.assertEqual(oc_no_json["status"], "unsupported")

            oc_no_stats_script = root / "fake-opencode-no-stats.py"
            oc_no_stats_script.write_text("import sys\nsys.stderr.write('unknown command stats\\n')\nsys.exit(1)\n", encoding="utf-8")
            oc_no_stats = await probe_quota("opencode", {
                "command": sys.executable, "commandArgs": [str(oc_no_stats_script)],
            })
            self.assertEqual(oc_no_stats["status"], "unsupported")

            custom = await probe_quota("custom", {"command": "missing-cli"})
            self.assertEqual(custom["status"], "unsupported")
            self.assertEqual(custom["kind"], "unsupported")

            for kind in ("antigravity", "cursor", "codex", "claude", "opencode"):
                self.assertEqual((await probe_quota(kind, {"command": "missing-exogent-py-bin"}))["status"], "unavailable")
                self.assertEqual((await probe_quota(kind, {"command": ""}))["status"], "unavailable")

            # Pre-aborted signal never spawns --help or any subprocess.
            pre_aborted = asyncio.Event()
            pre_aborted.set()
            marker_file = root / "should-not-spawn"
            marker_script = root / "marker.py"
            marker_script.write_text(f"open({str(marker_file)!r}, 'w').write('ran')\n", encoding="utf-8")
            for kind in ("antigravity", "cursor", "codex", "claude", "opencode"):
                aborted_res = await probe_quota(
                    kind,
                    {"command": sys.executable, "commandArgs": [str(marker_script)]},
                    {"signal": pre_aborted},
                )
                self.assertEqual(aborted_res["status"], "error")
                self.assertEqual(aborted_res["error"], "Quota probe cancelled.")
            self.assertFalse(marker_file.exists())

            # Hanging or empty-failing help probe returns unavailable/timeout, NOT unsupported.
            hang_script = root / "hang.py"
            hang_script.write_text("import time; time.sleep(60)\n", encoding="utf-8")
            empty_fail = root / "empty-fail.py"
            empty_fail.write_text("import sys; sys.exit(1)\n", encoding="utf-8")
            for kind in ("cursor", "opencode", "antigravity"):
                help_timeout = await probe_quota(
                    kind,
                    {"command": sys.executable, "commandArgs": [str(hang_script)]},
                    {"timeoutMs": 80},
                )
                self.assertEqual(help_timeout["status"], "unavailable")
                self.assertEqual(help_timeout["error"], "Quota probe timed out.")
                help_empty = await probe_quota(
                    kind,
                    {"command": sys.executable, "commandArgs": [str(empty_fail)]},
                )
                self.assertEqual(help_empty["status"], "unavailable")
                self.assertEqual(help_empty["error"], "CLI unavailable.")

            # Transient non-zero help error (e.g. ENOSPC) is NOT cached as unsupported; it backs off transiently
            # and recovers cleanly after cache reset / backoff expiry.
            flaky_flag = root / "flaky-recovered"
            flaky_cursor = root / "flaky-cursor.py"
            flaky_cursor.write_text(
                f"import pathlib, sys\n"
                f"args = ' '.join(sys.argv[1:])\n"
                f"flag = pathlib.Path({str(flaky_flag)!r})\n"
                f"if args == 'usage --help':\n"
                f"    if not flag.exists():\n"
                f"        flag.write_text('1')\n"
                f"        sys.stderr.write('Error: ENOSPC: no space left on device\\n')\n"
                f"        sys.exit(1)\n"
                f"    print('Usage: grok usage [OPTIONS]\\n  --json  JSON')\n"
                f"elif args == 'usage --json':\n"
                f"    print({json.dumps(CURSOR_JSON_PAYLOAD)!r})\n"
                f"else: sys.exit(1)\n",
                encoding="utf-8",
            )
            transient_fail = await probe_quota("cursor", {"command": sys.executable, "commandArgs": [str(flaky_cursor)]})
            self.assertEqual(transient_fail["status"], "error")
            backed_off = await probe_quota("cursor", {"command": sys.executable, "commandArgs": [str(flaky_cursor)]})
            self.assertEqual(backed_off["status"], "error")
            clear_cli_help_cache()
            recovered = await probe_quota("cursor", {"command": sys.executable, "commandArgs": [str(flaky_cursor)]})
            self.assertEqual(recovered["status"], "ok")
            self.assertEqual(recovered["plan"], "Pro+")

            # Runtime unknown option maps to unsupported.
            unknown_opt = root / "unknown-opt.py"
            unknown_opt.write_text("import sys; sys.stderr.write(\"unknown option '--json'\\n\"); sys.exit(1)\n", encoding="utf-8")
            opt_res = await probe_quota(
                "cursor",
                {"command": sys.executable, "commandArgs": [str(unknown_opt)]},
                {"skipCliProbe": True},
            )
            self.assertEqual(opt_res["status"], "unsupported")
            self.assertEqual(opt_res["kind"], "unsupported")

            # Outer task cancellation while an unset signal Event is supplied reaps the child process group.
            outer_pid_file = root / "outer-cancel-pids.json"
            outer_hang = root / "outer-hang.py"
            outer_hang.write_text(
                f"import json, os, signal, subprocess, sys, time\n"
                f"gc = subprocess.Popen([sys.executable, '-c', 'import signal, time; signal.signal(signal.SIGTERM, signal.SIG_IGN); time.sleep(60)'])\n"
                f"tmp = {str(outer_pid_file)!r} + '.tmp'\n"
                f"with open(tmp, 'w') as f:\n"
                f"    json.dump({{'pid': os.getpid(), 'grandchildPid': gc.pid}}, f)\n"
                f"os.replace(tmp, {str(outer_pid_file)!r})\n"
                f"time.sleep(60)\n",
                encoding="utf-8",
            )
            unset_signal = asyncio.Event()
            outer_task = asyncio.create_task(probe_quota(
                "claude",
                {"command": sys.executable, "commandArgs": [str(outer_hang)]},
                {"timeoutMs": 5000, "signal": unset_signal},
            ))
            self.assertTrue(await _wait_for_file(outer_pid_file))
            outer_task.cancel()
            with self.assertRaises(asyncio.CancelledError):
                await outer_task
            outer_pids = json.loads(outer_pid_file.read_text(encoding="utf-8"))
            self.assertTrue(await _wait_until_dead(outer_pids["pid"]))
            if os.name != "nt":
                self.assertTrue(await _wait_until_dead(outer_pids["grandchildPid"]))

            with self.assertRaises(ValueError):
                await probe_quota("codex", {}, {"timeoutMs": 0})
            with self.assertRaises(ValueError):
                await probe_quota("codex", {}, {"timeoutMs": -1})
            with self.assertRaises(ValueError):
                await probe_quota("opencode", {}, {"days": -2})
            with self.assertRaises(ValueError):
                await probe_quota("unknown-provider")

            # Method on Adapter instance matches top-level helper.
            adapter_res = await get_builtin_adapter("custom").probe_quota()
            self.assertEqual(adapter_res["status"], "unsupported")

    async def test_async_help_probe_nonblocking_cancellation_and_backoff(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp).resolve()
            slow_cursor = root / "slow-cursor.py"
            slow_cursor.write_text(
                "import sys, time\n"
                "args = ' '.join(sys.argv[1:])\n"
                "if args == 'usage --help':\n"
                "    time.sleep(0.15)\n"
                "    print('Usage: grok usage [OPTIONS]\\n  --json  JSON')\n"
                f"elif args == 'usage --json': print({json.dumps(CURSOR_JSON_PAYLOAD)!r})\n"
                "else: sys.exit(1)\n",
                encoding="utf-8",
            )
            slow_agy = root / "slow-agy.py"
            slow_agy.write_text(
                "import sys, time\n"
                "args = ' '.join(sys.argv[1:])\n"
                "if args == 'usage --help':\n"
                "    time.sleep(0.15)\n"
                "    print('Usage: agy usage [flags]\\n  --json  JSON')\n"
                f"elif args == 'usage --json': print({json.dumps(AGY_JSON_PAYLOAD)!r})\n"
                "else: sys.exit(1)\n",
                encoding="utf-8",
            )
            slow_oc = root / "slow-opencode.py"
            slow_oc.write_text(
                "import sys, time\n"
                "args = ' '.join(sys.argv[1:])\n"
                "if args == 'stats --help':\n"
                "    time.sleep(0.15)\n"
                "    print('USAGE\\n  opencode stats [flags]\\n  --days integer\\n  --json')\n"
                f"elif args == 'stats --days 7 --json': print({json.dumps(OPENCODE_STATS_PAYLOAD)!r})\n"
                "else: sys.exit(1)\n",
                encoding="utf-8",
            )

            ticks = 0
            stop_ticks = asyncio.Event()

            async def ticker():
                nonlocal ticks
                while not stop_ticks.is_set():
                    ticks += 1
                    await asyncio.sleep(0.01)

            tick_task = asyncio.create_task(ticker())
            try:
                cursor_res, agy_res, oc_res = await asyncio.gather(
                    probe_quota("cursor", {"command": sys.executable, "commandArgs": [str(slow_cursor)]}),
                    probe_quota("antigravity", {"command": sys.executable, "commandArgs": [str(slow_agy)]}),
                    probe_quota("opencode", {"command": sys.executable, "commandArgs": [str(slow_oc)]}),
                )
            finally:
                stop_ticks.set()
                await tick_task

            self.assertEqual(cursor_res["status"], "ok")
            self.assertEqual(agy_res["status"], "ok")
            self.assertEqual(oc_res["status"], "ok")
            self.assertGreaterEqual(ticks, 5)

            # Mid-flight signal cancellation during --help reaps process group and does not negative-cache.
            help_pid_file = root / "help-abort-pids.json"
            help_ok_flag = root / "help-abort-ok"
            abortable_cursor = root / "abortable-cursor.py"
            abortable_cursor.write_text(
                f"import json, os, pathlib, subprocess, sys, time\n"
                f"args = ' '.join(sys.argv[1:])\n"
                f"if args == 'usage --help':\n"
                f"    if pathlib.Path({str(help_ok_flag)!r}).exists():\n"
                f"        print('Usage: grok usage [OPTIONS]\\n  --json  JSON')\n"
                f"        sys.exit(0)\n"
                f"    gc_pid = None\n"
                f"    if os.name != 'nt':\n"
                f"        gc = subprocess.Popen([sys.executable, '-c', 'import signal, time; signal.signal(signal.SIGTERM, signal.SIG_IGN); time.sleep(60)'])\n"
                f"        gc_pid = gc.pid\n"
                f"    tmp = {str(help_pid_file)!r} + '.tmp'\n"
                f"    with open(tmp, 'w') as f: json.dump({{'pid': os.getpid(), 'grandchildPid': gc_pid}}, f)\n"
                f"    os.replace(tmp, {str(help_pid_file)!r})\n"
                f"    time.sleep(60)\n"
                f"elif args == 'usage --json': print({json.dumps(CURSOR_JSON_PAYLOAD)!r})\n"
                f"else: sys.exit(1)\n",
                encoding="utf-8",
            )
            recorded_gc = None
            try:
                abort_sig = asyncio.Event()
                abort_task = asyncio.create_task(probe_quota(
                    "cursor",
                    {"command": sys.executable, "commandArgs": [str(abortable_cursor)]},
                    {"timeoutMs": 5000, "signal": abort_sig},
                ))
                self.assertTrue(await _wait_for_file(help_pid_file))
                abort_pids = json.loads(help_pid_file.read_text(encoding="utf-8"))
                recorded_gc = abort_pids["grandchildPid"]
                abort_sig.set()
                cancelled = await abort_task
                self.assertEqual(cancelled["status"], "error")
                self.assertEqual(cancelled["error"], "Quota probe cancelled.")
                self.assertTrue(await _wait_until_dead(abort_pids["pid"]))
                if os.name != "nt" and abort_pids["grandchildPid"] is not None:
                    self.assertTrue(await _wait_until_dead(abort_pids["grandchildPid"]))
            finally:
                if recorded_gc is not None and _pid_alive(recorded_gc):
                    try:
                        os.kill(recorded_gc, 9)
                    except OSError:
                        pass

            help_ok_flag.write_text("1", encoding="utf-8")
            recovered = await probe_quota("cursor", {"command": sys.executable, "commandArgs": [str(abortable_cursor)]})
            self.assertEqual(recovered["status"], "ok")
            self.assertEqual(recovered["plan"], "Pro+")

            # Bounded negative backoff on hung --help in probe_quota, expiring after 30s (fast shell fixture on POSIX).
            import shlex
            clock = [2_000_000.0]
            hang_counter = root / "quota-hang-count"
            hang_recover = root / "quota-hang-recover"
            if os.name == "posix":
                hung_sh = root / "hung-agy.sh"
                hung_sh.write_text(
                    f"if [ \"$1\" = \"usage\" ] && [ \"$2\" = \"--help\" ]; then\n"
                    f"  printf x >> {shlex.quote(str(hang_counter))}\n"
                    f"  if [ -f {shlex.quote(str(hang_recover))} ]; then\n"
                    f"    printf 'Usage: agy usage [flags]\\n  --json  JSON\\n'\n"
                    f"    exit 0\n"
                    f"  fi\n"
                    f"  sleep 60\n"
                    f"elif [ \"$1\" = \"usage\" ] && [ \"$2\" = \"--json\" ]; then\n"
                    f"  printf '%s\\n' {shlex.quote(json.dumps(AGY_JSON_PAYLOAD))}\n"
                    f"else\n"
                    f"  exit 1\n"
                    f"fi\n",
                    encoding="utf-8",
                )
                hung_profile, hung_timeout_ms = {"command": "/bin/sh", "commandArgs": [str(hung_sh)]}, 300
            else:
                hung_agy = root / "hung-agy.py"
                hung_agy.write_text(
                    f"import pathlib, sys, time\n"
                    f"args = ' '.join(sys.argv[1:])\n"
                    f"if args == 'usage --help':\n"
                    f"    pathlib.Path({str(hang_counter)!r}).open('a').write('x')\n"
                    f"    if pathlib.Path({str(hang_recover)!r}).exists():\n"
                    f"        print('Usage: agy usage [flags]\\n  --json  JSON')\n"
                    f"        sys.exit(0)\n"
                    f"    time.sleep(60)\n"
                    f"elif args == 'usage --json': print({json.dumps(AGY_JSON_PAYLOAD)!r})\n"
                    f"else: sys.exit(1)\n",
                    encoding="utf-8",
                )
                hung_profile, hung_timeout_ms = {"command": sys.executable, "commandArgs": [str(hung_agy)]}, 500
            with patch("exogent._probe._now_ms", side_effect=lambda: clock[0]):
                first_to = await probe_quota("antigravity", hung_profile, {"timeoutMs": hung_timeout_ms})
                self.assertEqual(first_to["status"], "unavailable")
                self.assertEqual(first_to["error"], "Quota probe timed out.")
                self.assertEqual(hang_counter.read_text(), "x")

                hang_recover.write_text("1", encoding="utf-8")
                clock[0] += 5_000.0
                cached_to = await probe_quota("antigravity", hung_profile, {"timeoutMs": hung_timeout_ms})
                self.assertEqual(cached_to["status"], "unavailable")
                self.assertEqual(cached_to["error"], "Quota probe timed out.")
                self.assertEqual(hang_counter.read_text(), "x")

                clock[0] += 26_000.0
                recovered_agy = await probe_quota("antigravity", hung_profile, {"timeoutMs": 3000})
                self.assertEqual(recovered_agy["status"], "ok")
                self.assertEqual(hang_counter.read_text(), "xx")
