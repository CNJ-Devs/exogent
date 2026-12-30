import asyncio
import json
import sys
import tempfile
import unittest
from copy import deepcopy
from pathlib import Path
from unittest.mock import Mock, patch

from support import ROOT, fixture, read_turn, schema, validate
from exogent.adapters import get_builtin_adapter
from exogent.core import UnsupportedCapabilityError
from exogent.router import (
    create_acp_session, create_claude_stream_session, create_codex_app_server_session, create_session,
)


SERVER = str(ROOT / "python/tests/fake_rpc.py")
PROFILE = {"command": sys.executable, "commandArgs": [SERVER]}
LAUNCH = {"command": sys.executable, "args": [SERVER, "--acp"]}
BRIDGE = {"command": sys.executable, "args": [SERVER, "acp"], "env": {"BRIDGE": "yes"}}
AUTO = {"executionMode": "auto", "trustProfile": "host-workspace"}
NATIVE = {**AUTO, "executionMode": "session"}
ONESHOT = {**AUTO, "executionMode": "oneshot"}
INTERACTIVE = ("interactivePermission", "midTurnSteer", "nativeCancel")
ECHO = {"command": sys.executable, "commandArgs": ["-c", """
import json, sys
prompt = next((a.removeprefix("--print=") for a in sys.argv[1:] if a.startswith("--print=")), sys.stdin.read())
print(json.dumps({"session_id": "saved", "result": prompt}))
"""]}


class RouterTests(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.root = Path(directory.name).resolve()
        self.log = self.root / "trace"
        self.missing = str(self.root / "missing-executable")
        self.attempts = []
        self.streams = {}

    def transport(self, spec, launch):
        self.attempts.append(deepcopy(spec))
        return launch(spec)

    def config(self, **settings):
        return {"cwd": str(self.root), "options": AUTO, "profile": PROFILE, "spawnTransport": self.transport,
                "requestTimeoutMs": 2000, "envOverrides": {"TRACE": str(self.log)}, **settings}

    def open(self, agent="codex", **settings):
        session = create_session(agent, self.config(**settings))
        self.streams[session] = aiter(session)
        self.addAsyncCleanup(session.close)
        return session

    async def submit(self, session, prompt="hello", **turn):
        await asyncio.wait_for(session.send_turn({"turnId": "t", "prompt": prompt, **turn}), 5)
        events = await read_turn(self.streams[session])
        self.assertEqual(events[0], {"type": "turn_started", "turnId": "t"})
        validate(session.descriptor, schema("session"))
        return events[-1]

    def methods(self):
        return [json.loads(line).get("method") for line in self.log.read_text(encoding="utf-8").splitlines()]

    async def test_explicit_transport_never_tries_an_alternate_route(self):
        for protocol in ("oneshot", "codex-app-server", "acp-v1"):
            query = Mock(return_value=False)
            with self.assertRaises(UnsupportedCapabilityError):
                self.open(transport=protocol, launch=LAUNCH, acpBridge=BRIDGE, isTransportAvailable=query)
            query.assert_called_once_with({"agentId": "codex", "transport": protocol,
                                           "source": "profile" if protocol == "oneshot" else "launch"})
        self.assertFalse(self.attempts)
        session = self.open(transport="acp-v1", launch=LAUNCH, acpBridge=BRIDGE)
        self.assertEqual((await self.submit(session))["output"], "hello!")
        self.assertEqual(self.attempts[0]["args"], LAUNCH["args"])
        self.assertEqual(self.methods(), ["initialize", "session/new", "session/prompt"])

    def test_invalid_selectors_deadlines_and_conflicting_factories(self):
        for factory, selected in ((create_acp_session, "codex-app-server"), (create_codex_app_server_session, "acp-v1"),
                                  (create_claude_stream_session, "acp-v1")):
            with self.assertRaises(UnsupportedCapabilityError):
                factory(self.config(transport=selected))
        for settings in ({"transport": ""}, {"transport": "unknown"}, {"transport": None},
                         {"options": NATIVE, "transport": "oneshot"},
                         {"options": ONESHOT, "transport": "codex-app-server"},
                         {"options": {**AUTO, "executionMode": "unknown"}},
                         {"requiredCapabilities": {"unknown": True}}, {"requiredCapabilities": {"nativeCancel": 1}}):
            with self.assertRaises(UnsupportedCapabilityError):
                self.open(**settings)
        for key in ("timeoutMs", "requestTimeoutMs"):
            for value in (-1, 1.5, float("nan"), True, 2**31):
                with self.assertRaises(ValueError):
                    self.open(**{key: value})
        with self.assertRaises(TypeError):
            self.open(sessionId="  ")
        self.assertFalse(self.attempts)

    async def test_oneshot_rejects_interaction_including_claimed_custom_features(self):
        adapter = Mock(kind="custom", command=sys.executable)
        adapter.capabilities = get_builtin_adapter("custom").capabilities
        adapter.capabilities_for.return_value = {**adapter.capabilities, **dict.fromkeys(INTERACTIVE, True)}
        for key in INTERACTIVE:
            for settings in ({"options": ONESHOT}, {"transport": "oneshot"}):
                with self.assertRaises(UnsupportedCapabilityError):
                    self.open(**settings, requiredCapabilities={key: True}, acpBridge=BRIDGE)
            with self.assertRaises(UnsupportedCapabilityError):
                self.open(adapter, requiredCapabilities={key: True})
        with self.assertRaises(UnsupportedCapabilityError):
            self.open(options=ONESHOT, onPermissionRequest=lambda request: "deny")
        self.assertFalse(self.attempts)
        session = self.open("claude", options=ONESHOT, profile=ECHO, requiredCapabilities={"outputSchema": True})
        self.assertEqual((await self.submit(session, outputSchema={}))["output"], "hello")
        self.assertFalse(session.capabilities["session"])

    async def test_session_requires_a_single_fully_capable_transport(self):
        for agent in ("antigravity", "opencode", "cursor", "custom"):
            for required in ({"midTurnSteer": True}, {"nativeCancel": True, "outputSchema": True}, {"ephemeral": True}):
                with self.assertRaises(UnsupportedCapabilityError):
                    self.open(agent, options=NATIVE, requiredCapabilities=required, acpBridge=BRIDGE)
        for agent in ("claude", "antigravity"):
            session = self.open(agent, options=NATIVE)
            for fields in ({"effort": "high"}, {"outputSchema": {}}, {"ephemeral": True}):
                with self.assertRaises(UnsupportedCapabilityError):
                    await session.send_turn({"turnId": "t", "prompt": "no launch", **fields})
        with self.assertRaises(UnsupportedCapabilityError):
            self.open(options=NATIVE, requiredCapabilities={"ephemeral": True}, sessionId="saved")
        with self.assertRaises(UnsupportedCapabilityError):
            self.open("claude", options=NATIVE, isTransportAvailable=lambda route: False)
        self.assertFalse(self.attempts)
        for agent in ("antigravity", "opencode", "cursor"):
            session = self.open(get_builtin_adapter(agent), options=NATIVE)
            self.assertEqual(session.route, {"agentId": agent, "transport": "acp-v1", "source": "profile"})
            self.assertEqual((await self.submit(session))["output"], "hello!")
            self.assertEqual(self.attempts[-1]["args"], [SERVER, "acp"])
            await session.close()

    async def test_auto_prefers_capable_oneshot_and_can_exclude_it_before_submission(self):
        for agent in ("claude", "codex", "antigravity"):
            session = self.open(agent, profile=ECHO, requiredCapabilities={"outputSchema": True}, acpBridge=BRIDGE)
            self.assertEqual(session.route["transport"], "oneshot")
            self.assertEqual((await self.submit(session, outputSchema={}))["output"], "hello")
        query = Mock(side_effect=lambda route: route["transport"] != "oneshot")
        session = self.open(acpBridge=BRIDGE, isTransportAvailable=query)
        self.assertEqual([c.args[0]["transport"] for c in query.call_args_list], ["oneshot", "codex-app-server"])
        self.assertEqual((await self.submit(session))["output"], "hello!")
        profile = {**ECHO, "runArgs": ["{{schema_file}}"], "resumeArgs": ["{{session_id}}"]}
        needs_schema = {"outputSchema": True}
        self.assertTrue(self.open("custom", profile=profile, requiredCapabilities=needs_schema).capabilities["outputSchema"])
        with self.assertRaises(UnsupportedCapabilityError):
            self.open("custom", profile=profile, requiredCapabilities=needs_schema, sessionId="saved")

    async def test_interactive_auto_queries_native_then_acp_launch_then_permitted_bridge(self):
        routes = [
            {"agentId": "codex", "transport": "codex-app-server", "source": "profile"},
            {"agentId": "codex", "transport": "acp-v1", "source": "launch"},
            {"agentId": "codex", "transport": "acp-v1", "source": "acpBridge"},
        ]
        for index, route in enumerate(routes):
            query = Mock(side_effect=lambda candidate: candidate == route)
            session = self.open(launch=LAUNCH, acpBridge=BRIDGE, requiredCapabilities={"nativeCancel": True},
                                isTransportAvailable=query)
            self.assertEqual(session.route, route)
            self.assertEqual([c.args[0] for c in query.call_args_list], routes[:index + 1])
            self.assertEqual((await self.submit(session))["output"], "hello!")
            await session.close()
        self.assertEqual([spec["args"] for spec in self.attempts],
                         [[SERVER, "app-server", "--stdio"], LAUNCH["args"], BRIDGE["args"]])
        for key in ("midTurnSteer", "outputSchema", "ephemeral"):
            with self.assertRaises(UnsupportedCapabilityError):
                self.open(options=NATIVE, acpBridge=BRIDGE, requiredCapabilities={key: True},
                          isTransportAvailable=lambda route: route["source"] == "acpBridge")

    async def test_handler_implies_interactive_permissions_even_when_explicitly_false(self):
        handler = Mock(return_value="deny")
        session = self.open(requiredCapabilities={"interactivePermission": False}, onPermissionRequest=handler)
        self.assertEqual(session.route["transport"], "codex-app-server")
        self.assertEqual((await self.submit(session, "permissions"))["type"], "turn_completed")
        self.assertEqual(handler.call_count, 3)

    def test_availability_is_a_strict_synchronous_decision_and_caller_errors_are_terminal(self):
        for invalid in (None, 1, "yes", {}):
            query = Mock(return_value=invalid)
            with self.assertRaises(TypeError):
                self.open(isTransportAvailable=query, acpBridge=BRIDGE)
            query.assert_called_once()
        error = UnsupportedCapabilityError("isolated-app")
        query = Mock(side_effect=error)
        with self.assertRaises(UnsupportedCapabilityError) as caught:
            self.open(isTransportAvailable=query, acpBridge=BRIDGE)
        self.assertIs(caught.exception, error)
        query.assert_called_once()
        self.assertFalse(self.attempts)

    def test_missing_trust_boundaries_and_duplicate_attachments_are_rejected(self):
        server = fixture("session-options")["attachMcpServers"][0]
        for options in (AUTO, ONESHOT, NATIVE):
            with self.assertRaises(UnsupportedCapabilityError):
                self.open(options={**options, "trustProfile": "isolated-app"})
            with self.assertRaises(UnsupportedCapabilityError):
                self.open(options={**options, "trustProfile": "external-sandbox"}, spawnTransport=None)
            with self.assertRaises(TypeError):
                self.open(options={**options, "attachMcpServers": [server, server]})
        with self.assertRaises(UnsupportedCapabilityError):
            self.open(options={**NATIVE, "attachMcpServers": [server]})
        self.assertFalse(self.attempts)

    async def test_live_missing_executables_preserve_isolation_and_snapshot_across_fallback(self):
        profile_dir = self.root / "private"
        bridge = deepcopy(BRIDGE)
        profile = {"command": self.missing, "env": {"ACCOUNT": "A"}}
        handler = Mock(return_value="deny")
        session = self.open(profile=profile, acpBridge=bridge, launch={"command": self.missing + "-acp"},
                            options={**AUTO, "trustProfile": "isolated-app"}, isolation={"profileDir": str(profile_dir)},
                            onPermissionRequest=handler)
        self.assertTrue(session.capabilities["midTurnSteer"])
        bridge["args"].append("changed")
        profile["env"]["ACCOUNT"] = "B"
        self.assertEqual((await self.submit(session, "permissions"))["type"], "turn_completed")
        self.assertEqual(session.binding["source"], "acpBridge")
        self.assertIsNone(session.steer)
        self.assertEqual(handler.call_count, 1)
        self.assertEqual(handler.call_args.args[0]["adapter"], "codex")
        self.assertEqual([spec["command"] for spec in self.attempts], [self.missing, self.missing + "-acp", sys.executable])
        for spec in self.attempts:
            self.assertTrue(spec["clearEnv"])
            self.assertEqual(spec["envOverrides"]["ACCOUNT"], "A")
            self.assertEqual(spec["envOverrides"]["CODEX_HOME"], str(profile_dir / "codex"))
        self.assertEqual(self.attempts[-1]["args"], BRIDGE["args"])
        self.assertEqual(self.methods().count("session/prompt"), 1)
        self.assertEqual((await self.submit(session, "next"))["output"], "next!")
        self.assertEqual(len(self.attempts), 3)
        self.assertEqual(self.methods().count("session/new"), 1)

    async def test_claude_native_precedes_bridge_and_missing_binary_requires_permission(self):
        required = {"nativeCancel": True, "interactivePermission": True}
        for allowed in (False, True):
            session = self.open("claude", profile={"command": self.missing}, requiredCapabilities=required,
                                **({"acpBridge": BRIDGE} if allowed else {}))
            self.assertEqual(session.route, {"agentId": "claude", "transport": "claude-stream-json", "source": "profile"})
            result = await self.submit(session)
            if allowed:
                self.assertEqual(result["output"], "hello!")
                self.assertEqual(session.route["source"], "acpBridge")
                self.assertEqual(session.identity, {"agent": "claude", "transport": "acp-v1", "nativeSessionId": "acp-session"})
            else:
                self.assertEqual(result["error"]["code"], "unsupported_capability")
        with self.assertRaises(UnsupportedCapabilityError):
            self.open("claude", acpBridge=BRIDGE, requiredCapabilities={"midTurnSteer": True},
                      isTransportAvailable=lambda route: route["source"] == "acpBridge")

    async def test_no_fallback_for_wrapper_errors_or_missing_workspace(self):
        for error in (FileNotFoundError(2, "private", "sandbox-policy.json"), FileNotFoundError("private"),
                      FileNotFoundError(2, "private", "wrapper"), PermissionError("private")):
            transport = Mock(side_effect=error)
            session = self.open(options={**NATIVE, "trustProfile": "external-sandbox"}, spawnTransport=transport,
                                acpBridge=BRIDGE)
            result = await self.submit(session)
            self.assertEqual(result["type"], "error")
            self.assertNotIn("private", str(result))
            transport.assert_called_once()
        session = self.open(options=NATIVE, cwd=self.missing, acpBridge=BRIDGE)
        self.assertEqual((await self.submit(session))["type"], "error")
        self.assertEqual(len(self.attempts), 1)

    async def test_missing_primary_cannot_drop_pinning_or_turn_requirements(self):
        for settings, extra in (({"transport": "codex-app-server"}, {}), ({"sessionId": "saved"}, {}),
                                ({"requiredCapabilities": {"midTurnSteer": True}}, {}),
                                ({}, {"outputSchema": {}}), ({}, {"effort": "high"}), ({}, {"ephemeral": True})):
            self.attempts.clear()
            session = self.open(options=NATIVE, profile={"command": self.missing}, acpBridge=BRIDGE, **settings)
            event = await self.submit(session, **extra)
            self.assertEqual(event["type"], "error")
            if extra:
                self.assertEqual(event["error"]["code"], "unsupported_capability")
            self.assertEqual(len(self.attempts), 1)
            self.assertIsNone(session.binding)

    async def test_no_replay_after_a_oneshot_or_bidirectional_submission(self):
        fail = {"command": sys.executable, "commandArgs": [
            "-c", 'import sys;sys.stdin.read();sys.stderr.write("Unsupported option");sys.exit(1)',
        ]}
        once = self.open(profile=fail, acpBridge=BRIDGE)
        self.assertEqual((await self.submit(once))["error"]["code"], "unsupported_capability")
        self.assertEqual(len(self.attempts), 1)
        for index, (kind, prompt) in enumerate((("codex", "failed"), ("antigravity", "failed"),
                                                ("codex", "invalid"), ("antigravity", "crash")), 1):
            session = self.open(kind, options=NATIVE, acpBridge=BRIDGE)
            self.assertEqual((await self.submit(session, prompt))["type"], "error")
            await session.close()
            self.assertEqual(len(self.attempts), index + 1)
            methods = self.methods()
            self.assertEqual(methods.count("turn/start") + methods.count("session/prompt"), index)

    async def test_resume_pins_native_profile_even_with_an_alternate_acp_launch(self):
        profile = {**PROFILE, "extraArgs": ["--profile", "A"]}
        config = {"launch": LAUNCH, "sandbox": "read-only", "profile": profile}
        session = self.open(options=NATIVE, **config)
        self.assertEqual((await self.submit(session))["output"], "hello!")
        saved = session.binding
        await session.close()
        self.assertEqual((saved["transport"], saved["source"]), ("codex-app-server", "profile"))
        restored = self.open(resume=saved, **config)
        self.assertEqual((await self.submit(restored))["output"], "hello!")
        self.assertEqual(restored.binding, saved)
        self.assertEqual(self.methods().count("thread/resume"), 1)
        for change in ({"sandbox": "danger-full-access"}, {"profile": {**profile, "extraArgs": ["--profile", "B"]}},
                       {"transport": "codex-app-server", "launch": {"command": sys.executable,
                                                                    "args": [SERVER, "app-server", "--stdio"]}}):
            with self.assertRaises(UnsupportedCapabilityError):
                self.open(resume=saved, **{**config, **change})
        self.assertEqual(len(self.attempts), 2)

    async def test_auto_bridge_resume_pins_scope_and_never_retries_a_restored_primary(self):
        config = {"acpBridge": BRIDGE, "profileId": "account-a",
                  "envOverrides": {"TRACE": str(self.log), "TOKEN": "sensitive", "DELETE": None}}
        session = self.open(isTransportAvailable=lambda route: route["source"] == "acpBridge", **config)
        self.assertIsNone(session.binding)
        self.assertEqual((await self.submit(session))["output"], "hello!")
        await session.close()
        serialized = json.dumps(session.binding)
        self.assertNotIn("sensitive", serialized)
        saved = json.loads(serialized)
        self.assertEqual(saved, {"agentId": "codex", "source": "acpBridge", "transport": "acp-v1",
                                 "sessionId": "acp-session", "scope": saved["scope"]})
        self.assertRegex(saved["scope"], "^[a-f0-9]{64}$")
        query = Mock(return_value=True)
        config["envOverrides"] = dict(reversed(list(config["envOverrides"].items())))
        restored = self.open(resume=saved, isTransportAvailable=query, **config)
        self.assertEqual((await self.submit(restored))["output"], "hello!")
        self.assertEqual(restored.binding, saved)
        query.assert_called_once_with(restored.route)
        self.assertEqual(self.methods(), ["initialize", "session/new", "session/prompt",
                                          "initialize", "session/load", "session/prompt"])
        for change in (
            {"sessionId": "other"}, {"profileId": "account-b"}, {"transport": "codex-app-server"},
            {"profile": {**PROFILE, "env": {"ACCOUNT": "other"}}}, {"cwd": str(ROOT)},
            {"envOverrides": {"TOKEN": "sensitive", "TRACE": str(self.log)}},
            {"acpBridge": {**BRIDGE, "command": "other"}}, {"isolation": {"profileDir": str(self.root / "other")}},
            {"options": {**AUTO, "trustProfile": "external-sandbox"}}, {"options": ONESHOT},
            {"requiredCapabilities": {"midTurnSteer": True}}, {"isTransportAvailable": lambda route: False},
        ):
            with self.subTest(change=change), self.assertRaises(UnsupportedCapabilityError):
                self.open(resume=saved, **{**config, **change})
        with self.assertRaises(UnsupportedCapabilityError):
            self.open("claude", resume=saved, **config)
        self.assertEqual(len(self.attempts), 2)

    async def test_oneshot_binding_survives_unobservable_process_but_cannot_be_upgraded(self):
        for kind in ("claude", "codex"):
            with patch("exogent.process.capture_process_start_time", return_value=None):
                session = self.open(kind, profile=ECHO)
                self.assertEqual((await self.submit(session))["output"], "hello")
            self.assertIsNone(session.process)
            self.assertIsNone(session.handle)
            self.assertEqual(session.identity, {"agent": kind, "transport": "oneshot", "nativeSessionId": "saved"})
            saved = session.binding
            self.assertEqual(saved["transport"], "oneshot")
            with self.assertRaises(UnsupportedCapabilityError):
                self.open(kind, profile=ECHO, resume=saved, requiredCapabilities={"nativeCancel": True})
            restored = self.open(kind, profile=ECHO, resume=saved)
            self.assertEqual((await self.submit(restored))["output"], "hello")
            self.assertEqual(restored.binding, saved)
            self.assertIn("saved", self.attempts[-1]["args"])

    async def test_close_or_abort_before_oneshot_submission_ends_the_iterator(self):
        for action in ("close", "abort", "pre-abort"):
            signal = asyncio.Event()
            if action == "pre-abort":
                signal.set()
            session = self.open(signal=signal)
            waiting = asyncio.create_task(anext(self.streams[session]))
            await asyncio.sleep(0)
            if action == "close":
                await session.close()
            else:
                signal.set()
            with self.assertRaises(StopAsyncIteration):
                await asyncio.wait_for(waiting, 2)
            with self.assertRaises(RuntimeError):
                await session.send_turn({"turnId": "t", "prompt": "too late"})
        self.assertFalse(self.attempts)
