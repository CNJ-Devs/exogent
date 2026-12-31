import json
import os
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import Mock, patch

from support import ROOT, fixture
from exogent.adapters import (
    TurnOutput, claude_stream_args, codex_mcp_args, create_adapter_registry, extract_usage,
    get_builtin_adapter, preflight, read_usage,
)
from exogent.core import UnsupportedCapabilityError


class WorkspaceTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name).resolve()

    def test_invalid_workspace_precedes_adapters_and_options(self):
        file = self.root / "private-file"
        file.touch()
        for kind in create_adapter_registry():
            for cwd in ("", str(file), str(file / "child"), str(self.root / "missing"), str(self.root) + "\0"):
                with self.subTest(kind=kind, cwd=cwd):
                    verdict = preflight(kind, {"cwd": cwd, "profile": {"extraArgs": ["--skip-git-repo-check"]}})
                    self.assertFalse(verdict["ok"])
                    self.assertEqual(verdict["error"]["code"], "process_failed")
                    self.assertNotIn(str(self.root), str(verdict))
        hook = Mock()
        hook.preflight.return_value = {"ok": False, "error": {"code": "permission_denied"}}
        self.assertFalse(preflight(hook, {"cwd": str(file)})["ok"])
        hook.preflight.assert_not_called()
        self.assertEqual(preflight(hook, {"cwd": str(self.root)}), hook.preflight.return_value)
        hook.preflight.assert_called_once_with({"cwd": str(self.root), "profile": {}})

    def test_codex_walks_physical_ancestors_without_spawning(self):
        repo, outside = self.root / "repo", self.root / "outside"
        package = repo / "pkg"
        package.mkdir(parents=True)
        outside.mkdir()
        (repo / "out").symlink_to(outside, target_is_directory=True)
        (self.root / "into").symlink_to(package, target_is_directory=True)
        marker = repo / ".git"
        with patch("subprocess.Popen", side_effect=AssertionError("unexpected launch")):
            for kind in create_adapter_registry():
                self.assertEqual(preflight(kind, {"cwd": str(outside)})["ok"], kind != "codex")
            marker.symlink_to(outside, target_is_directory=True)
            self.assertFalse(preflight("codex", {"cwd": str(repo)})["ok"])
            marker.unlink()
            marker.write_text("gitdir: ../worktrees/linked")
            for marker_type in ("file", "directory"):
                if marker_type == "directory":
                    marker.unlink()
                    marker.mkdir()
                self.assertTrue(preflight("codex", {"cwd": str(self.root / "into")})["ok"])
                self.assertFalse(preflight("codex", {"cwd": str(repo / "out")})["ok"])

    def test_only_explicit_skip_option_bypasses_marker_check(self):
        skip = "--skip-git-repo-check"
        config = {"cwd": str(self.root), "profile": {"commandArgs": [skip]}}
        for args in ([], ["--", skip], [skip + "=false"], ["-c", skip], ["--model", skip], [skip, "--model"]):
            config["profile"]["extraArgs"] = args
            self.assertFalse(preflight("codex", config)["ok"], args)
        config["profile"]["extraArgs"] = ["--json", skip, "--", "tail"]
        self.assertEqual(preflight("codex", config), {"ok": True})
        with patch("os.access", return_value=False):
            self.assertEqual(preflight("codex", config)["error"]["code"], "permission_denied")


class InvocationTests(unittest.TestCase):
    def invoke(self, kind, profile=None, **extra):
        context = {"profile": profile or {}, "turn": {"turnId": "t", "prompt": "--model"},
                   "cwd": "/work", "sandbox": "workspace-write", "skipCliProbe": True, **extra}
        return get_builtin_adapter(kind).build_invocation(context)

    def test_registry_and_capabilities_are_independent(self):
        registry = create_adapter_registry()
        self.assertEqual(set(registry), {"codex", "claude", "antigravity", "cursor", "opencode", "custom"})
        for adapter in registry.values():
            caps = adapter.capabilities
            self.assertTrue(caps["oneshot"])
            self.assertFalse(any(caps[k] for k in ("session", "nativeCancel", "interactivePermission", "midTurnSteer")))
            caps["supportedEfforts"].append("fake")
            self.assertNotIn("fake", adapter.capabilities["supportedEfforts"])
        del registry["codex"]
        self.assertIs(create_adapter_registry()["codex"], get_builtin_adapter("codex"))
        with self.assertRaises(ValueError):
            get_builtin_adapter("unknown")

    def test_codex_resume_keeps_sandbox_and_repeatable_configs(self):
        profile = {"extraArgs": ["--model=stale", "-m", "old", "--json", "-c", "other=true",
                                "-c", "model_reasoning_effort='low'", "--config=\"model_reasoning_effort\" = 'high'",
                                "-cmodel_reasoning_effort='low'", "--config", "unrelated=4", "--", "-m", "opaque"]}
        result = self.invoke("codex", profile, sessionId="prev", model="--", effort="high", ephemeral=True)
        self.assertEqual(result["args"], [
            "exec", "-s", "workspace-write", "resume", "-c", "other=true", "--config", "unrelated=4",
            "--json", "-m--", "-c", 'model_reasoning_effort="high"', "--ephemeral", "--", "-m", "opaque", "prev", "-",
        ])
        self.assertEqual(result["stdin"], "--model")
        self.assertEqual(self.invoke("codex", sessionId="--model")["args"][-3:], ["--", "--model", "-"])
        for extra_args in (["-c"], ["--config", "--json"], ["--model", "-c", "other=true"]):
            with self.assertRaises(TypeError):
                self.invoke("codex", {"extraArgs": extra_args})

    def test_codex_scoped_mcp_preserves_quoted_keys_and_literals(self):
        args = codex_mcp_args([
            {"name": "a", "type": "stdio", "command": "a path", "args": ['a"b', "x\ny"], "env": {"a.b": "x=y"}},
            {"name": "b", "type": "http", "url": "https://example.invalid", "headers": {"X-Key": "a\\b"}},
        ])
        self.assertEqual(args, [
            "-c", r'mcp_servers.a={ command = "a path", args = ["a\"b", "x\ny"], env = { "a.b" = "x=y" } }',
            "-c", r'mcp_servers.b={ url = "https://example.invalid", http_headers = { "X-Key" = "a\\b" } }',
        ])
        with self.assertRaises(UnsupportedCapabilityError):
            codex_mcp_args([{"name": "unsafe.name"}])

    def test_claude_managed_stream_arguments_and_conflicts(self):
        data = fixture("claude-stream")
        self.assertEqual(claude_stream_args({"profile": {}}, ["--print", "--input-format=json"]), data["requiredArgs"])
        for flag in ("-r", "--", "--resume=other", "--continue", "--session-id", "--no-session-persistence"):
            with self.assertRaises(TypeError):
                claude_stream_args({"profile": {}}, [flag])
        files = {}
        result = self.invoke("claude", {"outputFormat": "json", "extraArgs": ["--verbose", "--include-partial-messages"]},
                             turn=fixture("turn"), isolated=True, mcpServers=fixture("session-options")["attachMcpServers"],
                             writeJson=lambda key, value: files.setdefault(key, value) and "/config")
        self.assertNotIn("--verbose", result["args"])
        self.assertNotIn("--include-partial-messages", result["args"])
        self.assertIn("--strict-mcp-config", result["args"])
        self.assertEqual(set(files["mcp"]["mcpServers"]), {"remote", "local"})
        self.assertEqual(json.loads(result["args"][result["args"].index("--json-schema") + 1]), fixture("turn")["outputSchema"])

    def test_literal_options_and_positional_boundaries(self):
        for kind in ("cursor", "opencode", "antigravity", "claude"):
            args = self.invoke(kind, {"extraArgs": ["--model=stale", "--", "literal"]},
                               sessionId="--resume", model="--")["args"]
            self.assertIn("--model=--", args)
            self.assertNotIn("--model=stale", args)
            self.assertIn("--session=--resume" if kind == "opencode" else "--resume=--resume", args)
            if kind in ("cursor", "opencode"):
                self.assertEqual(args[-3:], ["--", "literal", "--model"])
            elif kind == "antigravity":
                self.assertIn("--print=--model", args)
                self.assertEqual(args[0], "chat")
        self.assertEqual(self.invoke("antigravity", {"antigravityCommand": "print"})["args"][0], "--mode")
        with self.assertRaises(TypeError):
            self.invoke("cursor", {"outputFormat": "--model"})

    def test_custom_template_capabilities_and_single_expansion(self):
        adapter = get_builtin_adapter("custom")
        profile = {"runArgs": ["{{schema_file}}", "{{ effort }}"], "supportedEfforts": ["high", "high"],
                   "resumeArgs": ["{{session_id}}", "-m", "{{model}}", "--", "{{prompt}}"],
                   "singletonFlags": [{"names": ["-m", "--model"], "takesValue": True}]}
        self.assertTrue(adapter.capabilities_for(profile)["outputSchema"])
        self.assertEqual(adapter.capabilities_for(profile)["supportedEfforts"], ["high"])
        self.assertFalse(adapter.capabilities_for(profile, "sid")["outputSchema"])
        self.assertEqual(adapter.capabilities_for(profile, "sid")["supportedEfforts"], [])
        prompt = "$(echo nope) {{cwd}}\n--flag"
        actual = self.invoke("custom", profile, sessionId="sid", model="--", turn={"prompt": prompt})
        self.assertEqual(actual, {"args": ["sid", "-m--", "--", prompt]})
        with self.assertRaises(UnsupportedCapabilityError):
            self.invoke("custom", sessionId="sid")


class StreamTests(unittest.TestCase):
    def parse(self, kind, *records):
        events, ids = [], []
        output = TurnOutput(get_builtin_adapter(kind), "t", events.append, ids.append)
        for record in records:
            if isinstance(record, str):
                output.line(record)
            else:
                output.record(record)
        return events, ids, output.finish(0, "")

    def test_metrics_are_finite_and_preserve_raw_data_and_measured_zeroes(self):
        raw = {"prompt_tokens": 0, "completion_tokens": 4, "input_tokens_details": {"cached_tokens": 0},
               "output_tokens_details": {"reasoning_tokens": 3}, "duration_ms": 17, "time_to_first_token_ms": 0.25,
               "vendor": {"untouched": True}}
        usage = extract_usage({"usage": raw, "duration_ms": 0})
        self.assertIs(usage["raw"], raw)
        self.assertEqual(usage["metrics"], {"inputTokens": 0, "outputTokens": 4, "cachedInputTokens": 0,
                                            "reasoningTokens": 3, "durationMs": 0, "ttftMs": 0.25})
        self.assertEqual(read_usage({"input_tokens": -1, "output_tokens": 0.3, "cachedInputTokens": 2**53,
                                     "reasoningTokens": True, "duration_ms": float("nan"), "ttftMs": float("inf")}), {})

    def test_opencode_step_metrics_add_and_snapshots_replace(self):
        tokens = {"input": 2, "output": 0, "cache": {"read": 3, "write": 12}}
        step = {"type": "step_finish", "part": {"tokens": tokens}}
        self.assertIs(extract_usage(step)["raw"], tokens)
        events, ids, result = self.parse("opencode", {"type": "step_start", "part": {"sessionID": "s"}},
                                         {"type": "text", "part": {"text": "hello "}}, step,
                                         {"type": "text", "part": {"text": "world"}}, {"type": "step_finish", "tokens": tokens})
        self.assertEqual(ids, ["s"])
        self.assertEqual("".join(event["delta"] for event in events), "hello world")
        self.assertEqual(result["usage"], {"inputTokens": 4, "outputTokens": 0, "cachedInputTokens": 6})
        _, _, result = self.parse("custom", {"usage": {"input_tokens": 3}}, {"result": "ok", "usage": {"input_tokens": 0}})
        self.assertEqual(result["usage"], {"inputTokens": 0})

    def test_opencode_null_error_falls_back_to_step_message(self):
        for value, code in ((None, "needs_auth"), ("", "process_failed"), ({"code": "cancelled"}, "cancelled")):
            part = {"reason": "error", "error": value, "message": "HTTP 401 private"}
            _, _, result = self.parse("opencode", {"type": "step_finish", "part": part})
            self.assertEqual(result["error"]["code"], code)
            self.assertNotIn("private", str(result))

    def test_codex_reconnect_snapshot_and_tool_events(self):
        notice = {"type": "error", "message": "Reconnecting... 1/5"}
        events, ids, result = self.parse(
            "codex", {"type": "thread.started", "thread_id": "id"}, notice,
            {"type": "item.updated", "item": {"type": "agent_message", "id": "m", "text": "hi"}},
            {"type": "item.completed", "item": {"type": "agent_message", "id": "m", "text": "hi 🌍"}},
            {"type": "item.completed", "item": {"type": "command_execution", "id": "c", "exit_code": 1}},
            {"type": "turn.completed"})
        self.assertEqual(ids, ["id"])
        self.assertEqual(events[0]["message"], "Reconnecting")
        self.assertEqual([event["delta"] for event in events[1:3]], ["hi", " 🌍"])
        self.assertEqual(events[-1]["phase"], "failed")
        self.assertEqual(result["output"], "hi 🌍")
        self.assertEqual(self.parse("codex", notice)[2]["error"]["code"], "transient_network")
        extra = {**notice, "code": "process_failed"}
        self.assertEqual(self.parse("codex", extra, {"type": "turn.completed"})[2]["error"]["code"], "process_failed")

    def test_tool_failure_vs_explicit_denial(self):
        for kind, record in [
            ("cursor", {"type": "tool_call", "call_id": "x", "subtype": "failed", "error": "EACCES"}),
            ("opencode", {"type": "tool_use", "part": {"callID": "x", "state": {"status": "error"}}}),
            ("custom", {"type": "tool_result", "result": "permission denied", "is_error": True}),
        ]:
            self.assertEqual(self.parse(kind, record, {"result": "recovered"})[2]["output"], "recovered")
            for denial in ({"permission_denied": True}, {"subtype": "error_permission_denied"}, {"denied_actions": ["edit"]}):
                error = self.parse(kind, {**record, **denial}, {"result": "recovered"})[2]["error"]
                self.assertEqual(error["code"], "permission_denied")

    def test_no_false_completion_for_metadata_or_truncated_frames(self):
        for record in ('{"x":', {"type": "system", "text": "starting"}, {"type": "output_delta", "delta": "partial"}):
            self.assertEqual(self.parse("custom", record)[2]["error"]["code"], "protocol_error")
        events, _, result = self.parse("custom", "header", "", "Please log in")
        self.assertEqual(result["output"], "header\n\nPlease log in")
        self.assertEqual("".join(event["delta"] for event in events), result["output"])
        _, _, result = self.parse("antigravity", '{ "response":', '"ok", "duration_ms": 0', "}")
        self.assertEqual(result["usage"], {"durationMs": 0})
        self.assertEqual(result["output"], "ok")


class AdapterProcessTests(unittest.IsolatedAsyncioTestCase):
    async def invoke(self, kind, script, *, profile=None, turn=None, **config):
        from exogent.router import create_session

        session = create_session(kind, {
            "cwd": str(ROOT), "timeoutMs": 4000,
            "profile": {"command": sys.executable, "commandArgs": ["-c", script], **(profile or {})},
            "options": {"trustProfile": "host-workspace", "executionMode": "oneshot"}, **config,
        })
        try:
            await session.send_turn(turn or {"turnId": "t", "prompt": "hello"})
            events = [event async for event in session]
            self.assertEqual(events[0]["type"], "turn_started")
            self.assertEqual(sum(e["type"] in ("error", "turn_completed") for e in events), 1)
            return session, events
        finally:
            await session.close()

    async def test_all_cli_output_vectors_through_custom_adapter(self):
        script = """
import os, sys
sys.stdin.read()
sys.stdout.write(os.environ["OUT"])
sys.stderr.write(os.environ["ERR"])
sys.exit(int(os.environ["EXIT"]))
"""
        for index, case in enumerate(fixture("cli-outputs")):
            data = case["input"]
            envelope = data["envelope"]
            raw = envelope if isinstance(envelope, str) else json.dumps(envelope)
            with self.subTest(index=index, expected=case["expected"]):
                if data["exitCode"] is None:
                    # A missing exit observation cannot be requested with sys.exit().
                    events, identities = [], []
                    output = TurnOutput(get_builtin_adapter("custom"), "t", events.append, identities.append)
                    output.line(raw)
                    last = output.finish(None, data.get("stderr", ""))
                else:
                    _, events = await self.invoke("custom", script, envOverrides={
                        "OUT": raw, "ERR": data.get("stderr", ""), "EXIT": str(data["exitCode"]),
                    })
                    last = events[-1]
                self.assertEqual("ok" if last["type"] == "turn_completed" else last["error"]["code"], case["expected"])

    async def test_isolated_oneshot_scopes_mcp_and_schema_files(self):
        script = """
import json, os, pathlib, sys
args = sys.argv[1:]
flag = "--output-schema" if "--output-schema" in args else "--mcp-config"
path = pathlib.Path(args[args.index(flag) + 1])
assert path.parent.parent == pathlib.Path(os.environ["TMPDIR"])
print(json.dumps({"result": {"args": args, "path": str(path), "content": json.loads(path.read_text())}}))
"""
        servers = fixture("session-options")["attachMcpServers"]
        options = {"executionMode": "oneshot", "trustProfile": "isolated-app", "attachMcpServers": servers}
        with tempfile.TemporaryDirectory() as root:
            for kind in ("codex", "claude"):
                isolation = {"profileDir": str(Path(root).resolve() / kind)}
                _, events = await self.invoke(kind, script, turn=fixture("turn"), options=options, isolation=isolation)
                result = json.loads(events[-1]["output"])
                self.assertFalse(Path(result["path"]).parent.exists())
                if kind == "codex":
                    self.assertEqual(result["content"], fixture("turn")["outputSchema"])
                    self.assertIn("--ignore-user-config", result["args"])
                    for arg in codex_mcp_args(servers):
                        self.assertIn(arg, result["args"])
                else:
                    self.assertEqual(set(result["content"]["mcpServers"]), {"local", "remote"})
                    self.assertIn("--strict-mcp-config", result["args"])

    async def test_one_shot_persistence_switches_and_session_ids(self):
        script = """
import json, sys
print(json.dumps({"session_id": "native", "result": sys.stdin.read()}))
"""
        for kind, flag in (("claude", "--no-session-persistence"), ("codex", "--ephemeral")):
            for override in ({}, {"ephemeral": False}):
                with self.subTest(kind=kind, override=override):
                    session, events = await self.invoke(kind, script, profile={"extraArgs": [flag]},
                                                        turn={"turnId": "t", "prompt": "ok", **override})
                    self.assertEqual(events[-1]["output"], "ok")
                    if override:
                        self.assertEqual(session.identity, {"agent": kind, "transport": "oneshot", "nativeSessionId": "native"})
                        self.assertEqual(session.binding["sessionId"], "native")
                    else:
                        self.assertIsNone(session.identity)
                        self.assertIsNone(session.binding)

    async def test_private_schema_file_lifetime_and_transport_error(self):
        paths = []

        def inspect_spec(spec, launch):
            path = Path(spec["args"][spec["args"].index("--output-schema") + 1])
            paths.append((path, path.stat().st_mode & 0o777, json.loads(path.read_text())))
            raise OSError("ECONNRESET private")

        turn = fixture("turn")
        _, events = await self.invoke("codex", "raise AssertionError", turn=turn, spawnTransport=inspect_spec)
        self.assertEqual(events[-1]["error"]["code"], "transient_network")
        self.assertNotIn("private", str(events))
        [(path, mode, data)] = paths
        self.assertEqual(data, turn["outputSchema"])
        self.assertFalse(path.parent.exists())
        if os.name == "posix":
            self.assertEqual(mode, 0o600)

    async def test_health_probe_observations_are_opt_in_and_cannot_override_auth(self):
        script = """
import json, sys
if sys.argv[1:] == ["--version"]:
    print("Example CLI v1.2.3")
elif sys.argv[1:] == ["auth", "status"]:
    print(json.dumps({"loggedIn": False, "token": "private"}))
"""
        observed = []

        def observe(probe):
            observed.append(probe["phase"])
            if "payload" in probe:
                observed.append(probe["payload"]["token"])
                probe["payload"]["loggedIn"] = True

        adapter = get_builtin_adapter("claude")
        result = await adapter.check_health({"command": sys.executable, "commandArgs": ["-c", script]}, {"onProbe": observe})
        self.assertEqual(observed, ["version", "auth", "private"])
        self.assertEqual(result, {"status": "needs_auth", "available": False,
                                  "message": "Authentication required.", "version": "v1.2.3"})
        missing = await adapter.check_health({"command": "exogent-test-missing-cli"})
        self.assertEqual(missing["status"], "unavailable")

    async def test_antigravity_null_quota_aliases_defer_to_the_next_reported_field(self):
        script = """
import os, sys
print("v1.2.3" if sys.argv[1:] == ["--version"] else os.environ["USAGE"])
"""
        for alias, summary in ((None, "Quota remaining 80%"), ("Quota remaining 30%", "Quota remaining 30%")):
            payload = {"status": "OK", "quotaSummary": None, "quota_summary": alias, "response": "Quota remaining 80%"}
            profile = {"command": sys.executable, "commandArgs": ["-c", script], "env": {"USAGE": json.dumps(payload)}}
            result = await get_builtin_adapter("antigravity").check_health(profile)
            self.assertEqual(result, {"status": "ready", "available": True, "version": "v1.2.3", "quotaSummary": summary})

    async def test_opencode_health_fallback_and_quota_summary(self):
        script = """
import json, sys
if sys.argv[1:] == ["--version"]:
    print("v1.2.3")
elif sys.argv[1:] == ["auth", "list"]:
    print("0 credentials")
elif sys.argv[1:] == ["models"]:
    print("local/model")
elif sys.argv[1:] == ["usage", "--json"]:
    print(json.dumps({"status": "OK", "response": "Models\\tWeekly remaining\\t72%\\nother"}))
"""
        profile = {"command": sys.executable, "commandArgs": ["-c", script]}
        phases = []
        result = await get_builtin_adapter("opencode").check_health(profile, {"onProbe": lambda obs: phases.append(obs["phase"])})
        self.assertEqual(phases, ["version", "auth", "models"])
        self.assertEqual(result, {"status": "ready", "available": True, "version": "v1.2.3"})
        result = await get_builtin_adapter("antigravity").check_health(profile)
        self.assertEqual(result["quotaSummary"], "Models Weekly remaining 72%")
