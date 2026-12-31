import os
import stat
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from exogent import (
    UnsupportedCapabilityError, clear_cli_help_cache, create_isolated_sign_in_spec,
    create_oneshot_session, create_session, get_builtin_adapter, list_models,
    probe_cli_help_sync, resolve_executable_path, strip_ansi, strip_zero_width,
)
from exogent.adapters import (
    claude_stream_args, parse_antigravity_models, parse_cursor_models, parse_opencode_models,
)

AGY_MODERN_HELP = """
Usage of agy:
  --effort   Reasoning effort (none|low|medium|high|xhigh|max)
  --mode     Set the agent execution mode (accept-edits, auto, plan)
  --model    Model for the current CLI session
  --sandbox  Run in a sandbox with terminal restrictions enabled
"""

AGY_LEGACY_HELP = """
Usage of agy:
  --effort   Reasoning effort (none|low|medium|high|xhigh|max)
  --mode     Set the agent execution mode (accept-edits, auto, plan)
  --model    Model for the current CLI session
"""

CLAUDE_MODERN_HELP = """
Options:
  --permission-mode <mode>   Permission mode to use for the session
                             (choices: "acceptEdits", "auto",
                             "bypassPermissions", "manual",
                             "dontAsk", "plan")
  --plugin-dir <paths...>    Load plugins
"""

CLAUDE_LEGACY_HELP = """
Options:
  --permission-mode <mode>   Permission mode to use for the session
                             (choices: "acceptEdits", "bypassPermissions",
                             "default", "dontAsk", "plan")
  --plugin-dir <paths...>    Load plugins
"""

CURSOR_MODERN_HELP = """
Options:
  --output-format <format>   Output format
  --mode <mode>              Execution mode (choices: "plan", "ask")
  -f, --force                Force allow commands
  --yolo                     Alias for --force
  --sandbox <mode>           Sandbox (choices: "enabled", "disabled")
  --trust                    Trust workspace
  --workspace <path>         Workspace directory
"""

CURSOR_LEGACY_HELP = """
Options:
  --output-format <format>   Output format
  --sandbox <mode>           Sandbox (choices: "enabled", "disabled")
  --workspace <path>         Workspace directory
"""

OPENCODE_V1_HELP = """
opencode run [message..]
Options:
  --format     Output format
  --agent      Agent to use
  --session    Session ID
  --model, -m  Model to use
  --variant    Reasoning variant
"""

OPENCODE_V2_HELP = """
USAGE
  opencode run [flags] [<message...>]

FLAGS
  --session, -s string   Session ID
  --model, -m string     Model to use in the format provider/model#variant
  --agent string         Agent to use
  --format choice        Output format (choices: default, json)
  --auto                 Auto-approve permissions

GLOBAL FLAGS
  --standalone           Private server
  --server string        Server URL
"""


def _ctx(**overrides):
    base = {
        "profile": {},
        "cwd": "/workspace",
        "turn": {"turnId": "t1", "prompt": "fix tests"},
        "sessionId": None,
        "model": None,
        "effort": None,
        "ephemeral": False,
        "sandbox": "workspace-write",
        "isolated": False,
        "mcpServers": [],
        "writeJson": lambda _name, _val: "/tmp/mock.json",
        "skipCliProbe": True,
    }
    base.update(overrides)
    return base


class ProbeTests(unittest.TestCase):
    def tearDown(self):
        clear_cli_help_cache()

    def test_strip_ansi_and_zero_width(self):
        self.assertEqual(strip_ansi("\x1b[32mOK\x1b[0m \x1b]8;;https://example.invalid\x07link\x1b]8;;\x07"), "OK link")
        self.assertEqual(strip_zero_width("Grok 4.7 Fast\u200b\u200c\u200d\ufeff"), "Grok 4.7 Fast")

    def test_resolve_executable_and_cached_help_probe(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp).resolve()
            script = root / "tool.py"
            counter = root / "count"
            script.write_text(
                f"import pathlib, sys\n"
                f"pathlib.Path({str(counter)!r}).open('a').write('x')\n"
                f"sys.stdout.write('help-v1\\n')\n"
                f"sys.stderr.write('\\x1b[33m' + ' '.join(sys.argv[1:]) + '\\x1b[0m')\n"
                f"sys.exit(1)\n",
                encoding="utf-8",
            )
            first = probe_cli_help_sync(sys.executable, ["--help"], command_args=[str(script)])
            self.assertEqual(first, {"commandPath": os.path.realpath(sys.executable), "text": "help-v1\n\n--help"})
            second = probe_cli_help_sync(sys.executable, ["--help"], command_args=[str(script)])
            self.assertEqual(second, first)
            self.assertEqual(counter.read_text(), "x")

            # Modifying script invalidates cache entry.
            script.write_text(
                f"import pathlib, sys\n"
                f"pathlib.Path({str(counter)!r}).open('a').write('x')\n"
                f"sys.stdout.write('help-v2-updated\\n')\n",
                encoding="utf-8",
            )
            st = script.stat()
            os.utime(script, ns=(st.st_atime_ns, st.st_mtime_ns + 5_000_000_000))
            updated = probe_cli_help_sync(sys.executable, ["--help"], command_args=[str(script)])
            self.assertIn("help-v2-updated", updated["text"])
            self.assertEqual(counter.read_text(), "xx")

            self.assertIsNone(probe_cli_help_sync("missing-exogent-py-cli", ["--help"]))
            self.assertIsNone(resolve_executable_path("missing-exogent-py-cli", {"PATH": str(root)}))

    def test_relative_command_and_script_cache_keys_are_isolated_by_cwd(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp).resolve()
            ws_a, ws_b = root / "ws-a", root / "ws-b"
            (ws_a / "bin").mkdir(parents=True)
            (ws_b / "bin").mkdir(parents=True)
            (ws_a / "bin/cli.py").write_text("import sys; sys.stdout.write('help-a')", encoding="utf-8")
            (ws_b / "bin/cli.py").write_text("import sys; sys.stdout.write('help-b')", encoding="utf-8")
            for target in (ws_a / "bin/tool", ws_b / "bin/tool"):
                target.write_text("#!/bin/sh\necho ok\n", encoding="utf-8")
                if os.name == "posix":
                    target.chmod(stat.S_IRWXU)
            self.assertEqual(resolve_executable_path("./bin/tool", {}, str(ws_a)), str(ws_a / "bin/tool"))
            self.assertEqual(resolve_executable_path("./bin/tool", {}, str(ws_b)), str(ws_b / "bin/tool"))
            self.assertEqual(
                probe_cli_help_sync(sys.executable, ["--help"], command_args=["./bin/cli.py"], cwd=str(ws_a))["text"],
                "help-a",
            )
            self.assertEqual(
                probe_cli_help_sync(sys.executable, ["--help"], command_args=["./bin/cli.py"], cwd=str(ws_b))["text"],
                "help-b",
            )


class CapabilityTests(unittest.TestCase):
    def tearDown(self):
        clear_cli_help_cache()

    def test_antigravity_sandbox_and_effort_conflict(self):
        agy = get_builtin_adapter("antigravity")
        ws = agy.build_invocation(_ctx(sandbox="workspace-write", cliHelp=AGY_MODERN_HELP))
        self.assertEqual(ws["args"], ["chat", "--mode", "auto", "--output-format", "stream-json", "--sandbox", "--print=fix tests"])
        with self.assertRaisesRegex(UnsupportedCapabilityError, "does not support --sandbox"):
            agy.build_invocation(_ctx(sandbox="workspace-write", cliHelp=AGY_LEGACY_HELP))
        danger = agy.build_invocation(_ctx(sandbox="danger-full-access", cliHelp=AGY_LEGACY_HELP))
        self.assertNotIn("--sandbox", danger["args"])
        ro = agy.build_invocation(_ctx(sandbox="read-only", cliHelp=AGY_LEGACY_HELP))
        self.assertEqual(ro["args"][ro["args"].index("--mode") + 1], "plan")

        matching = agy.build_invocation(_ctx(
            model="gemini-4-neon-high", effort="HIGH",
            profile={"extraArgs": ["--effort=low", "--", "--effort=literal"]},
        ))
        before = matching["args"][:matching["args"].index("--")]
        self.assertNotIn("--effort", before)
        self.assertEqual(matching["args"][matching["args"].index("--"):], ["--", "--effort=literal"])

        with self.assertRaisesRegex(UnsupportedCapabilityError, "conflicts with Antigravity model"):
            agy.build_invocation(_ctx(model="gemini-4-neon-high", effort="max"))

    def test_claude_headless_auto_and_fail_fast(self):
        claude = get_builtin_adapter("claude")
        modern = claude.build_invocation(_ctx(sandbox="workspace-write", cliHelp=CLAUDE_MODERN_HELP))
        self.assertEqual(modern["args"][modern["args"].index("--permission-mode") + 1], "auto")
        with self.assertRaisesRegex(UnsupportedCapabilityError, "does not support --permission-mode auto"):
            claude.build_invocation(_ctx(sandbox="workspace-write", cliHelp=CLAUDE_LEGACY_HELP))
        ro = claude.build_invocation(_ctx(sandbox="read-only", cliHelp=CLAUDE_LEGACY_HELP))
        self.assertEqual(ro["args"][ro["args"].index("--permission-mode") + 1], "plan")
        danger = claude.build_invocation(_ctx(sandbox="danger-full-access", cliHelp=CLAUDE_LEGACY_HELP))
        self.assertEqual(danger["args"][danger["args"].index("--permission-mode") + 1], "bypassPermissions")
        stream_args = claude_stream_args({"profile": {}, "sandbox": "workspace-write"}, [])
        self.assertEqual(stream_args[stream_args.index("--permission-mode") + 1], "acceptEdits")

    def test_cursor_permissions_and_agent_command_fallback(self):
        cursor = get_builtin_adapter("cursor")
        ws = cursor.build_invocation(_ctx(
            sandbox="workspace-write", cliHelp=CURSOR_MODERN_HELP,
            profile={"extraArgs": ["-f", "--yolo", "--trust"]},
        ))
        before = ws["args"][:ws["args"].index("--")]
        self.assertEqual(before[before.index("--sandbox") + 1], "enabled")
        self.assertEqual([a for a in before if a in ("-f", "--force", "--yolo")], ["--force"])
        self.assertEqual([a for a in before if a == "--trust"], ["--trust"])

        ro = cursor.build_invocation(_ctx(
            sandbox="read-only", cliHelp=CURSOR_MODERN_HELP,
            profile={"extraArgs": ["-f", "--force", "--yolo", "--", "--force"]},
        ))
        ro_before = ro["args"][:ro["args"].index("--")]
        self.assertIn("--trust", ro_before)
        self.assertNotIn("--force", ro_before)
        self.assertNotIn("-f", ro_before)
        self.assertNotIn("--yolo", ro_before)

        legacy = cursor.build_invocation(_ctx(sandbox="workspace-write", cliHelp=CURSOR_LEGACY_HELP))
        self.assertNotIn("--force", legacy["args"])
        self.assertNotIn("--trust", legacy["args"])

        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp).resolve()
            only_agent, both, empty = root / "only-agent", root / "both", root / "empty"
            for d in (only_agent, both, empty):
                d.mkdir()
            for target in (only_agent / "agent", both / "agent", both / "cursor-agent"):
                target.write_text("#!/bin/sh\necho ok\n", encoding="utf-8")
                if os.name == "posix":
                    target.chmod(stat.S_IRWXU)
            self.assertEqual(cursor.resolve_command({}, {"PATH": str(both)}), "cursor-agent")
            self.assertEqual(cursor.resolve_command({}, {"PATH": str(only_agent)}), "agent")
            self.assertEqual(cursor.resolve_command({}, {"PATH": str(empty)}), "cursor-agent")
            self.assertEqual(cursor.resolve_command({"command": ""}, {"PATH": str(only_agent)}), "")

    def test_opencode_v1_and_v2_invocations(self):
        opencode = get_builtin_adapter("opencode")
        v1 = opencode.build_invocation(_ctx(
            model="openai/gpt-5", effort="high", sessionId="s1", isolated=True, cliHelp=OPENCODE_V1_HELP,
        ))
        self.assertEqual(v1["args"], [
            "run", "--format", "json", "--agent", "build", "--session", "s1",
            "--model", "openai/gpt-5", "--variant", "high", "--", "fix tests",
        ])

        v2 = opencode.build_invocation(_ctx(
            model="anthropic/claude-sonnet-4#low", effort="high", sessionId="s2", isolated=True, cliHelp=OPENCODE_V2_HELP,
        ))
        self.assertEqual(v2["args"], [
            "run", "--format", "json", "--agent", "build", "--auto", "--standalone",
            "--session", "s2", "--model", "anthropic/claude-sonnet-4#high", "--", "fix tests",
        ])

        v2_ro = opencode.build_invocation(_ctx(
            sandbox="read-only", cliHelp=OPENCODE_V2_HELP, profile={"extraArgs": ["--auto"]},
        ))
        self.assertEqual(v2_ro["args"], ["run", "--format", "json", "--agent", "plan", "--", "fix tests"])

        with self.assertRaisesRegex(UnsupportedCapabilityError, "provider/model#variant"):
            opencode.build_invocation(_ctx(effort="high", cliHelp=OPENCODE_V2_HELP))


class ModelDiscoveryAndHealthTests(unittest.IsolatedAsyncioTestCase):
    def tearDown(self):
        clear_cli_help_cache()

    def test_model_parsers(self):
        self.assertEqual(
            parse_antigravity_models([
                "Fetching available models...",
                "Note: using default account",
                "Info:  cached list",
                "1. gemini-4-neon-high",
                "1.2  release notes",
                "Warning:  quota low",
                "gemini-4-neon-high\tGemini Neon (High)",
                "gemini-pro-orchestrator-neon\tOrchestrator (Neon)",
                "claude-opus-5-5-medium  Claude Opus 5.5 (Medium)",
            ]),
            [
                {"id": "gemini-4-neon-high", "label": "Gemini Neon (High)", "efforts": ["high"]},
                {"id": "gemini-pro-orchestrator-neon", "label": "Orchestrator (Neon)"},
                {"id": "claude-opus-5-5-medium", "label": "Claude Opus 5.5 (Medium)", "efforts": ["medium"]},
            ],
        )
        self.assertEqual(
            parse_cursor_models([
                "Available models",
                "auto - Auto (default)",
                "composer-2.5 - Composer 2.5 (current)",
                "grok-4.7-low-fast - Grok 4.7 Low Fast\u200b\u200b",
                "Tip: use --model <id>",
            ]),
            [
                {"id": "auto", "label": "Auto", "default": True},
                {"id": "composer-2.5", "label": "Composer 2.5"},
                {"id": "grok-4.7-low-fast", "label": "Grok 4.7 Low Fast"},
            ],
        )
        self.assertEqual(
            parse_opencode_models([
                "No plugins were active in /work after 5s, so the result would be incomplete",
                "ollama/llama3.2:3b",
                "opencode/big-pickle",
            ]),
            [
                {"id": "ollama/llama3.2:3b", "provider": "ollama"},
                {"id": "opencode/big-pickle", "provider": "opencode"},
            ],
        )

    async def test_list_models_supported_and_unsupported_adapters(self):
        script = """
import sys
args = " ".join(sys.argv[1:])
if args == "models --help":
    print("GLOBAL FLAGS\\n  --standalone  Private server")
elif args == "models --standalone":
    print("ollama/qwen2.5:3b\\nopencode/big-pickle")
elif args == "models":
    print("Fetching available models...\\ngemini-4-neon-high\\tGemini Neon (High)")
"""
        profile = {"command": sys.executable, "commandArgs": ["-c", script]}
        self.assertEqual(await list_models("antigravity", profile), {
            "supported": True,
            "models": [{"id": "gemini-4-neon-high", "label": "Gemini Neon (High)", "efforts": ["high"]}],
        })
        self.assertEqual(await list_models("opencode", profile), {
            "supported": True,
            "models": [
                {"id": "ollama/qwen2.5:3b", "provider": "ollama"},
                {"id": "opencode/big-pickle", "provider": "opencode"},
            ],
        })
        for unsupported in ("claude", "codex", "custom"):
            result = await list_models(unsupported, {"command": "missing-cli"})
            self.assertFalse(result["supported"])
            self.assertEqual(result["models"], [])
            self.assertTrue(result["reason"])

    async def test_opencode_v2_health_and_cursor_grok_build_api_key(self):
        opencode_script = """
import sys
args = " ".join(sys.argv[1:])
if args == "--version":
    print("2.7.0")
elif args == "auth list":
    print("No authenticated integrations")
elif args == "models --help":
    print("GLOBAL FLAGS\\n  --standalone  Private server")
elif args == "models --standalone":
    print("ollama/llama3.2:3b")
else:
    sys.exit(1)
"""
        result = await get_builtin_adapter("opencode").check_health(
            {"command": sys.executable, "commandArgs": ["-c", opencode_script]},
        )
        self.assertEqual(result, {"status": "ready", "available": True, "version": "2.7.0"})

        cursor_script = """
import os, sys
args = " ".join(sys.argv[1:])
if args == "--version":
    print("2026.12.29")
elif args == "status":
    sys.stderr.write(os.environ.get("STATUS_ERR", "Not logged in"))
    sys.exit(int(os.environ.get("STATUS_CODE", "0")))
"""
        rejections = (
            "HTTP 401 Invalid API key",
            "API key is invalid",
            "Authentication failed: bad key",
            "Invalid credentials",
            "Token revoked",
            "HTTP 403 Forbidden",
            "Token has expired",
            "Unauthorized",
        )
        for key in ("CURSOR_API_KEY", "GROK_BUILD_API_KEY"):
            ok = await get_builtin_adapter("cursor").check_health(
                {"command": sys.executable, "commandArgs": ["-c", cursor_script], "env": {key: "sk-test"}},
            )
            self.assertEqual(ok, {"status": "ready", "available": True, "version": "2026.12.29"})
            for message in rejections:
                bad = await get_builtin_adapter("cursor").check_health(
                    {"command": sys.executable, "commandArgs": ["-c", cursor_script],
                     "env": {key: "sk-bad", "STATUS_ERR": message, "STATUS_CODE": "1"}},
                )
                self.assertFalse(bad["available"], message)
        with patch.dict(os.environ, {"GROK_BUILD_API_KEY": "host-only"}):
            with tempfile.TemporaryDirectory() as tmp:
                isolated = await get_builtin_adapter("cursor").check_health(
                    {"command": sys.executable, "commandArgs": ["-c", cursor_script]},
                    {"isolation": {"profileDir": str(Path(tmp).resolve() / "p"), "isolatedKeychain": True}},
                )
                self.assertEqual(isolated["status"], "needs_auth")

    async def test_empty_command_and_spawn_transport_command_resolution_parity(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp).resolve()
            only_agent = root / "only-agent"
            only_agent.mkdir()
            agent_bin = only_agent / "agent"
            agent_bin.write_text("#!/bin/sh\necho ok\n", encoding="utf-8")
            if os.name == "posix":
                agent_bin.chmod(stat.S_IRWXU)

            # Explicit empty command never falls back to default binary.
            self.assertEqual((await get_builtin_adapter("cursor").check_health({"command": ""}))["status"], "unavailable")
            self.assertEqual(await list_models("cursor", {"command": ""}), {
                "supported": True, "models": [], "reason": "CLI unavailable.",
            })
            with self.assertRaises(UnsupportedCapabilityError):
                create_isolated_sign_in_spec(
                    "cursor", {"profileDir": str(root / "p"), "isolatedKeychain": True}, {"command": ""},
                )
            with self.assertRaises(UnsupportedCapabilityError):
                create_oneshot_session("cursor", {
                    "profile": {"command": ""}, "cwd": str(root),
                    "options": {"executionMode": "oneshot", "trustProfile": "host-workspace"},
                })

            # spawnTransport keeps cursor-agent without probing host PATH.
            seen = []

            def transport(spec, launch):
                seen.append(spec["command"])
                return launch({
                    "command": sys.executable,
                    "args": ["-c", "import json; print(json.dumps({'result': 'ok'}))"],
                    "cwd": spec["cwd"],
                })

            with patch.dict(os.environ, {"PATH": str(only_agent)}):
                session = create_oneshot_session("cursor", {
                    "profile": {}, "cwd": str(root), "spawnTransport": transport,
                    "options": {"executionMode": "oneshot", "trustProfile": "external-sandbox"},
                })
                try:
                    await session.send_turn({"turnId": "t1", "prompt": "hi"})
                    _ = [event async for event in session]
                finally:
                    await session.close()
                self.assertEqual(seen, ["cursor-agent"])

                # Isolated envAllowlist: ["PATH"] propagates PATH into router command resolution.
                iso_session = create_session("cursor", {
                    "profile": {}, "cwd": str(root),
                    "isolation": {
                        "profileDir": str(root / "iso"), "baseEnvKeys": [], "envAllowlist": ["PATH"],
                        "isolatedKeychain": True,
                    },
                    "options": {"executionMode": "oneshot", "trustProfile": "isolated-app"},
                })
                try:
                    self.assertEqual(iso_session._candidate.command, "agent")
                finally:
                    await iso_session.close()
