import asyncio
import json
import sys
import tempfile
import unittest
from pathlib import Path

from support import ROOT, fixture, read_turn, schema, validate, validate_event
from exogent.acp import Acp
from exogent.codex_app_server import CodexAppServer
from exogent.core import ExogentError, UnsupportedCapabilityError
from exogent.router import create_acp_session, create_codex_app_server_session, create_session

SERVER = str(ROOT / "python/tests/fake_rpc.py")
BRIDGE = {"command": sys.executable, "args": [SERVER, "acp"]}
OPTIONS = {"executionMode": "session", "trustProfile": "host-workspace"}


class Peer:
    def __init__(self, test, kind, scenario="", direct=False, **settings):
        tmp = tempfile.TemporaryDirectory()
        test.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name).resolve()
        self.log = self.root / "trace"
        defaults = {
            "cwd": str(self.root), "profile": {"command": sys.executable, "commandArgs": [SERVER]},
            "options": OPTIONS, "requestTimeoutMs": 2000,
        }
        config = {**defaults, **settings, "envOverrides": {"TRACE": str(self.log)}}
        if scenario:
            config["envOverrides"]["SCENARIO"] = scenario
        if direct:
            factory = create_codex_app_server_session if kind == "codex" else create_acp_session
            self.session = factory(config)
        else:
            self.session = create_session(kind, config)
        self.events = aiter(self.session)
        test.addAsyncCleanup(self.session.close)
        self.count = 0

    def trace(self):
        return [json.loads(row) for row in self.log.read_text(encoding="utf-8").splitlines()]

    def methods(self):
        return [f.get("method") for f in self.trace()]

    async def submit(self, prompt, **extra):
        self.count += 1
        turn = {"turnId": str(self.count), "prompt": prompt, **extra}
        await asyncio.wait_for(self.session.send_turn(turn), 5)

    async def next(self):
        event = await asyncio.wait_for(anext(self.events), 5)
        validate_event(event)
        return event

    async def run(self, prompt, **extra):
        await self.submit(prompt, **extra)
        return await read_turn(self.events)


class RpcTests(unittest.IsolatedAsyncioTestCase):
    async def test_acp_multiple_turns_and_replay_filtering(self):
        client = {"terminal": False}
        peer = Peer(self, "antigravity", direct=True, clientCapabilities=client)
        self.assertFalse(peer.session.capabilities["midTurnSteer"])
        self.assertEqual(await peer.run("hello 🌍"), [
            {"type": "turn_started", "turnId": "1"},
            {"type": "output_delta", "turnId": "1", "delta": "hello 🌍"},
            {"type": "progress", "turnId": "1", "message": "Reasoning"},
            {"type": "tool_event", "turnId": "1", "toolCallId": "read", "toolName": "Read files", "phase": "started"},
            {"type": "tool_event", "turnId": "1", "toolCallId": "read", "toolName": "Read files", "phase": "completed"},
            {"type": "output_delta", "turnId": "1", "delta": "!"},
            {"type": "turn_completed", "turnId": "1", "output": "hello 🌍!",
             "usage": {"inputTokens": 12, "outputTokens": 0}},
        ])
        self.assertEqual((await peer.run("again"))[-1]["output"], "again!")
        self.assertEqual(peer.methods(), ["initialize", "session/new", "session/prompt", "session/prompt"])
        hello, opened, prompt, _ = peer.trace()
        self.assertEqual(hello["params"]["clientCapabilities"], client)
        self.assertEqual(hello["params"]["protocolVersion"], 1)
        self.assertEqual(opened["params"], {"cwd": str(peer.root), "mcpServers": []})
        self.assertEqual(prompt["params"], {"sessionId": "acp-session", "prompt": [{"type": "text", "text": "hello 🌍"}]})
        self.assertEqual(peer.session.identity, {
            "agent": "antigravity", "transport": "acp-v1", "nativeSessionId": "acp-session",
        })
        resumed = Peer(self, "opencode", "selector", sessionId="existing", model="chosen")
        self.assertEqual((await resumed.run("live"))[-1]["output"], "live!")
        self.assertEqual(resumed.methods(), ["initialize", "session/load", "session/set_config_option", "session/prompt"])
        self.assertEqual(resumed.trace()[2]["params"], {
            "sessionId": "existing", "configId": "model-key", "value": "chosen",
        })
        self.assertEqual(resumed.session.identity["nativeSessionId"], "existing")

    async def test_generic_acp_launch_keeps_the_callers_identity(self):
        peer = Peer(self, "generic", direct=True, agentId="custom-agent", profile={}, launch=BRIDGE)
        self.assertEqual((await peer.run("prompt"))[-1]["output"], "prompt!")
        self.assertEqual(peer.session.route, {"agentId": "custom-agent", "source": "launch", "transport": "acp-v1"})
        self.assertFalse(peer.session.capabilities["oneshot"])
        self.assertEqual(peer.session.identity["agent"], "custom-agent")
        validate(peer.session.descriptor, schema("session"))

    async def test_codex_correlation_usage_schema_early_items_and_terminal_only(self):
        peer = Peer(self, "codex", direct=True, clientCapabilities={"experimentalApi": True}, model="model-name")
        events = await peer.run("answer", effort="high", outputSchema={}, ephemeral=True)
        self.assertEqual(events[1]["message"], "Retrying")
        self.assertEqual([(e["phase"], e["toolName"]) for e in events[2:4]],
                         [("started", "commandExecution"), ("failed", "commandExecution")])
        self.assertEqual([e["delta"] for e in events[4:-1]], ["answer", "!"])
        self.assertEqual(events[-1], {
            "type": "turn_completed", "turnId": "1", "output": "answer!",
            "usage": {"inputTokens": 43, "outputTokens": 17, "reasoningTokens": 8, "cachedInputTokens": 0, "durationMs": 15},
        })
        self.assertIsNone(peer.session.identity)
        self.assertEqual((await peer.run("early"))[-1]["output"], "early")
        self.assertEqual((await peer.run("terminal-only"))[-1], {
            "type": "turn_completed", "turnId": "3", "output": "final", "usage": {"inputTokens": 31, "cachedInputTokens": 0},
        })
        with self.assertRaises(UnsupportedCapabilityError):
            await peer.submit("invalid", ephemeral=False)
        self.assertEqual(peer.methods(), ["initialize", "initialized", "thread/start"] + ["turn/start"] * 3)
        hello, _, opened, start = peer.trace()[:4]
        self.assertEqual(hello["params"]["capabilities"], {"experimentalApi": True})
        self.assertEqual(opened["params"], {
            "cwd": str(peer.root), "model": "model-name", "ephemeral": True, "sandbox": "workspace-write",
            "approvalPolicy": "on-request", "approvalsReviewer": "user",
        })
        self.assertEqual(start["params"], {
            "threadId": "codex-thread", "input": [{"type": "text", "text": "answer"}], "effort": "high", "outputSchema": {},
        })

    async def test_invalid_or_busy_resume_never_submits(self):
        for kind, scenario, code in (
            ("antigravity", "no-load", "unsupported_capability"),
            ("antigravity", "wrong-version", "protocol_error"),
            ("codex", "busy", "session_gone"), ("codex", "ongoing", "session_gone"),
            ("codex", "wrong-id", "protocol_error"),
        ):
            with self.subTest(kind=kind, scenario=scenario):
                peer = Peer(self, kind, scenario, sessionId="saved")
                event = (await peer.run("unreachable"))[-1]
                self.assertEqual(event["error"]["code"], code)
                self.assertEqual(event["error"]["retryable"], code == "session_gone")
                self.assertNotIn("turn/start", peer.methods())
                self.assertNotIn("session/prompt", peer.methods())

    async def test_safely_fall_back_on_well_formed_missing_mcp_capability(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        profile_dir = str(Path(tmp.name).resolve() / "agent")
        servers = fixture("session-options")["attachMcpServers"]
        launches = []

        async def transport(spec, launch):
            launches.append(spec)
            return await launch(spec)

        peer = Peer(self, "opencode", options={**OPTIONS, "trustProfile": "isolated-app", "attachMcpServers": servers},
                    spawnTransport=transport, isolation={"profileDir": profile_dir},
                    acpBridge={**BRIDGE, "env": {"SCENARIO": "http"}}, model="chosen")
        self.assertEqual((await peer.run("hello"))[-1]["output"], "hello!")
        self.assertEqual(len(launches), 2)
        self.assertEqual(peer.session.route["source"], "acpBridge")
        for spec in launches:
            self.assertTrue(spec["clearEnv"])
            self.assertEqual(spec["envOverrides"]["OPENCODE_CONFIG_DIR"], str(Path(profile_dir) / "opencode"))
        self.assertEqual(peer.methods(), ["initialize", "initialize", "session/new", "session/set_model", "session/prompt"])
        self.assertEqual(peer.trace()[2]["params"]["mcpServers"], [
            {"name": "local", "command": servers[0]["command"], "args": servers[0]["args"],
             "env": [{"name": name, "value": value} for name, value in servers[0]["env"].items()]},
            {**servers[1], "headers": [{"name": name, "value": value} for name, value in servers[1]["headers"].items()]},
        ])

    async def test_malformed_handshake_and_setup_errors_are_terminal(self):
        for scenario, code in (
            ("bad-load", "protocol_error"), ("bad-capabilities", "protocol_error"), ("bad-http", "protocol_error"),
            ("bad-mcp", "protocol_error"), ("auth", "needs_auth"), ("quota", "quota_exhausted"),
            ("denied", "permission_denied"), ("open-failed", "unsupported_capability"),
        ):
            with self.subTest(scenario=scenario):
                peer = Peer(self, "opencode", scenario, acpBridge=BRIDGE)
                self.assertEqual((await peer.run("no replay"))[-1]["error"]["code"], code)
                self.assertEqual(peer.methods(), ["initialize", "session/new"] if scenario == "open-failed" else ["initialize"])

    async def test_interrupt_and_reuse(self):
        for kind in ("codex", "antigravity"):
            peer = Peer(self, kind, sessionId="existing")
            await peer.submit("hold")
            self.assertEqual((await peer.next())["type"], "turn_started")
            self.assertEqual((await peer.next())["delta"], "live")
            with self.assertRaises(RuntimeError):
                await peer.submit("overlap")
            if kind == "codex":
                await peer.session.steer("more")
                self.assertEqual((await peer.next())["delta"], "more")
                self.assertEqual(peer.trace()[-1]["params"], {
                    "expectedTurnId": "native-1", "threadId": "existing", "input": [{"type": "text", "text": "more"}],
                })
            await asyncio.gather(peer.session.cancel(), peer.session.cancel())
            self.assertEqual((await peer.next())["type"], "error")
            self.assertEqual((await peer.run("again"))[-1]["output"], "again!")
            self.assertEqual(peer.methods().count("turn/interrupt" if kind == "codex" else "session/cancel"), 1)

    async def test_rpc_error_is_normalized_and_scoped_to_its_turn(self):
        for kind, code in (("antigravity", "needs_auth"), ("codex", "quota_exhausted")):
            peer = Peer(self, kind, acpBridge=BRIDGE)
            events = await peer.run("failed")
            self.assertEqual(events[-1]["error"]["code"], code)
            self.assertEqual(events[-1]["error"]["retryable"], kind == "codex")
            self.assertNotIn("private", json.dumps(events))
            self.assertEqual((await peer.run("recovered"))[-1]["output"], "recovered!")
            self.assertEqual(peer.methods().count("initialize"), 1)

    async def test_termination_and_malformed_frames_do_not_replay(self):
        for kind, prompt, code in (("codex", "invalid", "protocol_error"), ("opencode", "crash", "process_failed"),
                                   ("codex", "malformed-terminal", "protocol_error")):
            peer = Peer(self, kind, acpBridge=BRIDGE)
            events = await peer.run(prompt)
            self.assertEqual([e["type"] for e in events], ["turn_started", "error"])
            self.assertEqual(events[-1]["error"]["code"], code)
            self.assertNotIn("private", json.dumps(events))
            self.assertEqual(peer.methods().count("initialize"), 1)
            with self.assertRaises(StopAsyncIteration):
                await peer.next()

    async def test_deadlines_bound_handshake_and_unacknowledged_interrupt(self):
        peer = Peer(self, "codex", "stall", requestTimeoutMs=150)
        self.assertEqual((await peer.run("never"))[-1]["error"]["code"], "protocol_error")
        for kind in ("opencode", "codex"):
            peer = Peer(self, kind, "ignore-cancel", requestTimeoutMs=350)
            await peer.submit("hold")
            await peer.next()
            self.assertEqual((await peer.next())["delta"], "live")
            await peer.session.cancel()
            self.assertEqual((await peer.next())["error"]["code"], "protocol_error")
            with self.assertRaises(StopAsyncIteration):
                await peer.next()

    async def test_cancel_during_setup_accepts_replacement_without_duplicate_prompt(self):
        for kind in ("opencode", "codex"):
            launching, resume = asyncio.Event(), asyncio.Event()

            async def transport(spec, launch):
                launching.set()
                await resume.wait()
                return await launch(spec)

            peer = Peer(self, kind, spawnTransport=transport)
            submission = asyncio.create_task(peer.submit("discarded"))
            await asyncio.wait_for(launching.wait(), 2)
            self.assertEqual((await peer.next())["type"], "turn_started")
            try:
                await asyncio.wait_for(peer.session.cancel(), 2)
                self.assertEqual((await peer.next())["type"], "error")
                await asyncio.wait_for(submission, 2)
            finally:
                resume.set()
            self.assertEqual((await peer.run("replacement"))[-1]["output"], "replacement!")
            self.assertEqual(peer.methods().count("initialize"), 1)
            self.assertEqual(peer.methods().count("session/prompt" if kind == "opencode" else "turn/start"), 1)

    async def test_turn_deadline_survives_submission(self):
        for kind in ("opencode", "codex"):
            peer = Peer(self, kind, timeoutMs=400)
            events = await peer.run("hold")
            self.assertEqual(events[1]["delta"], "live")
            self.assertEqual(events[-1]["error"]["code"], "process_failed")
            with self.assertRaises(StopAsyncIteration):
                await peer.next()

    async def test_close_settles_an_outstanding_steer_rpc(self):
        peer = Peer(self, "codex", "stall-steer")
        await peer.submit("hold")
        await peer.next()
        self.assertEqual((await peer.next())["delta"], "live")
        pending = asyncio.create_task(peer.session.steer("unanswered"))

        async def sent():
            while peer.methods()[-1] != "turn/steer":
                await asyncio.sleep(0.01)

        await asyncio.wait_for(sent(), 2)
        await asyncio.gather(peer.session.close(), peer.session.close())
        with self.assertRaises(ExogentError) as caught:
            await asyncio.wait_for(pending, 1)
        self.assertEqual(caught.exception.code, "process_failed")
        self.assertEqual((await peer.next())["type"], "error")
        with self.assertRaises(StopAsyncIteration):
            await peer.next()

    async def test_acp_stop_reasons_are_fail_closed(self):
        peer = Peer(self, "opencode")
        for reason, expected in (("refusal", "permission_denied"), ("max_tokens", "process_failed"),
                                 ("max_turn_requests", "process_failed"), ("cancelled", "process_failed"),
                                 ("unknown", "protocol_error")):
            event = (await peer.run("stop=" + reason))[-1]
            self.assertEqual(event["error"]["code"], expected)

    async def test_acp_approvals_are_narrow_unambiguous_and_bound_to_the_request(self):
        asked = []

        async def approve(request):
            asked.append(request)
            request["params"]["options"][1]["optionId"] = "tampered"
            return "allow_session"

        peer = Peer(self, "antigravity", onPermissionRequest=approve)
        for prompt, selected in (("permissions", "local"), ("once-only", "single"), ("ambiguous", None),
                                 ("duplicate-kind", None), ("stale", None)):
            events = await peer.run(prompt)
            self.assertEqual(events[-1]["type"], "turn_completed")
            self.assertEqual(len(events), 2 if prompt == "stale" else 3)
            if prompt != "stale":
                self.assertEqual(events[1]["requestId"], str(peer.trace()[-2]["id"]))
                self.assertEqual(events[1]["toolName"], "Read files")
            outcome = {"outcome": "selected", "optionId": selected} if selected else {"outcome": "cancelled"}
            self.assertEqual(peer.trace()[-1], {"jsonrpc": "2.0", "id": peer.trace()[-2]["id"],
                                                "result": {"outcome": outcome}})
        self.assertEqual(len(asked), 4)
        self.assertEqual(asked[0]["adapter"], "antigravity")
        self.assertEqual(asked[0]["sessionId"], "acp-session")
        self.assertEqual(asked[0]["params"]["toolCall"]["rawInput"], {"path": "./input"})

    async def test_codex_approvals_respect_scope_and_form_shape(self):
        asked = []
        peer = Peer(self, "codex", onPermissionRequest=lambda req: asked.append(req) or "allow_session")
        for prompt, results in (
            ("permissions", [{"decision": "acceptForSession"}, {"decision": "acceptForSession"},
                             {"permissions": {"network": {"enabled": True}}, "scope": "session"}]),
            ("human", [{"decision": "accept"}]),
            ("limited", [{"decision": "decline"}]),
            ("legacy", [{"decision": "approved_for_session"}] * 2),
            ("elicitation", [{"action": "accept", "content": {}}, {"action": "decline"}, {"action": "decline"}]),
            ("stale", [{"decision": "decline"}, {"decision": "decline"}, {"permissions": {}, "scope": "turn"}]),
        ):
            events = await peer.run(prompt)
            self.assertEqual(events[-1]["type"], "turn_completed")
            self.assertEqual([row["result"] for row in peer.trace()[-len(results):]], results)
            if prompt == "permissions":
                self.assertEqual([e["requestId"] for e in events[1:-1]], ["0", "file", "net"])
            if prompt == "stale":
                self.assertEqual(len(events), 2)
        self.assertEqual([r["toolName"] for r in asked][-1], "read")
        self.assertEqual(len(asked), 8)

    async def test_queued_terminal_revokes_an_immediate_permission_grant(self):
        for kind, expected in (("opencode", {"outcome": {"outcome": "cancelled"}}),
                               ("codex", {"decision": "decline"})):
            peer = Peer(self, kind, onPermissionRequest=lambda request: "allow_once")
            events = await peer.run("ended")
            self.assertEqual([e["type"] for e in events], ["turn_started", "permission_request", "turn_completed"])
            self.assertEqual((await peer.run("after"))[-1]["output"], "after!")
            self.assertEqual([row["result"] for row in peer.trace() if "result" in row], [expected])

    async def test_missing_exceptional_and_invalid_handler_decisions_fail_closed(self):
        async def broken(_request):
            raise RuntimeError("private exception")

        cancelled = asyncio.get_running_loop().create_future()
        cancelled.cancel()
        for kind in ("antigravity", "codex"):
            expected = ([{"outcome": {"outcome": "cancelled"}}] if kind == "antigravity" else
                        [{"decision": "decline"}, {"decision": "decline"}, {"permissions": {}, "scope": "turn"}])
            for handler in (None, broken, lambda request: "yes", lambda request: cancelled.result()):
                peer = Peer(self, kind, **({"onPermissionRequest": handler} if handler else {}))
                events = await peer.run("permissions")
                self.assertEqual(events[-1]["type"], "turn_completed")
                self.assertEqual([f["result"] for f in peer.trace() if "result" in f], expected)
                self.assertNotIn("private", json.dumps(events))
                await peer.run("unknown")
                self.assertEqual(peer.trace()[-1]["error"]["code"], -32601)

    async def test_late_permission_cannot_authorize_a_cancelled_turn(self):
        for kind in ("antigravity", "codex"):
            grant = asyncio.Event()

            async def approve(_request):
                await grant.wait()
                return "allow_once"

            peer = Peer(self, kind, onPermissionRequest=approve)
            await peer.submit("pending")
            await peer.next()
            self.assertEqual((await peer.next())["type"], "permission_request")
            await peer.session.cancel()
            self.assertEqual((await peer.next())["type"], "error")
            grant.set()
            self.assertEqual((await peer.run("another"))[-1]["output"], "another!")
            expected = {"outcome": {"outcome": "cancelled"}} if kind == "antigravity" else {"decision": "decline"}
            self.assertEqual([row["result"] for row in peer.trace() if "result" in row], [expected])

    async def test_rpc_framing_rejects_ambiguous_messages_and_boolean_ids(self):
        class Host:
            config = {}
            active = None

        for protocol in (Acp, CodexAppServer):
            rpc = protocol(Host())
            for invalid in ({"id": True, "result": {}}, {"id": 1}, {"method": "x", "id": None},
                            {"id": 1, "result": {}, "error": {}}, {"method": "x", "id": 1, "result": {}},
                            {"method": "x", "params": []}, {"jsonrpc": "1.0", "id": 1, "result": {}}):
                with self.assertRaises(ExogentError) as caught:
                    rpc.receive({"jsonrpc": "2.0", **invalid})
                self.assertEqual(caught.exception.code, "protocol_error")
        with self.assertRaises(ExogentError):
            Acp(Host()).receive({"id": 1, "result": {}})
