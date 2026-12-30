import asyncio
import json
import os
import sys
import tempfile
import unittest
from copy import deepcopy
from pathlib import Path
from unittest.mock import Mock, patch

from support import ROOT, fixture, read_turn, schema, validate, validate_event
from exogent import process
from exogent.core import UnsupportedCapabilityError
from exogent.router import create_claude_stream_session, create_session


GOLD = fixture("claude-stream")
TURN, SUBMIT, IDENTITY = GOLD["turn"], GOLD["submit"], GOLD["identity"]
STREAM, PERMISSION = GOLD["stream"]["events"], GOLD["permission"]
STEER, INTERRUPT = GOLD["steer"], GOLD["interrupt"]
PROMPTED = [STREAM[0], PERMISSION["event"], *STREAM[1:]]
PROFILE = {"command": sys.executable, "commandArgs": [str(ROOT / "python/tests/fake_claude.py")]}
BRIDGE = {"command": sys.executable, "args": [str(ROOT / "python/tests/fake_rpc.py"), "acp"]}
OPTIONS = {"executionMode": "session", "trustProfile": "host-workspace"}


class Replay:
    def __init__(self, test, scenario, **settings):
        temp = tempfile.TemporaryDirectory()
        test.addCleanup(temp.cleanup)
        self.root = Path(temp.name).resolve()
        self.log = self.root / "trace"
        self.launches, self.children = [], []
        self.config = {
            "cwd": str(self.root), "profile": PROFILE, "options": OPTIONS,
            "envOverrides": {"TRACE": str(self.log), "SCENARIO": scenario},
            "spawnTransport": self.spawn, "requestTimeoutMs": 2000, **settings,
        }
        self.session = create_session("claude", self.config)
        self.iterator = aiter(self.session)
        test.addAsyncCleanup(self.session.close)

    async def spawn(self, spec, launch):
        self.launches.append(spec)
        child = await launch(spec)
        self.children.append(child)
        return child

    def trace(self):
        return [json.loads(line) for line in self.log.read_text(encoding="utf-8").splitlines()]

    async def next(self):
        return validate_event(await asyncio.wait_for(anext(self.iterator), 5))

    async def run(self, turn=TURN):
        await self.session.send_turn(turn)
        return await read_turn(self.iterator)


class ClaudeStreamTests(unittest.IsolatedAsyncioTestCase):
    def assert_interrupt(self, frame):
        self.assertIsInstance(frame["request_id"], str)
        self.assertTrue(frame["request_id"].strip())
        self.assertEqual(frame, {**INTERRUPT["send"], "request_id": frame["request_id"]})

    async def test_required_args_and_reconciled_stream_across_two_turns(self):
        replay = Replay(self, "stream")
        session = replay.session
        self.assertIsNone(session.identity)
        validate(TURN, schema("turn"))
        with patch.object(process, "capture_process_start_time", return_value="fingerprint"):
            self.assertEqual(await replay.run(), STREAM)
        self.assertEqual(session.identity, IDENTITY)
        self.assertEqual(session.process, {"pid": replay.children[0].pid, "startedAt": "fingerprint"})
        self.assertEqual(session.handle, {
            **session.process, "adapter": "claude", "cwd": str(replay.root), "mode": "session",
            "sessionId": IDENTITY["nativeSessionId"],
        })
        validate(session.descriptor, schema("session"))
        self.assertEqual(await replay.run({**TURN, "turnId": "next"}), [{**e, "turnId": "next"} for e in STREAM])
        self.assertEqual(replay.trace(), [SUBMIT, SUBMIT])
        self.assertEqual(len(replay.launches), 1)
        self.assertEqual(replay.launches[0]["args"], [*PROFILE["commandArgs"], *GOLD["requiredArgs"]])

    async def test_grants_preserve_the_original_tool_input(self):
        for decision in ("allow_once", "allow_session", "deny"):
            with self.subTest(decision=decision):
                calls = []

                def decide(request):
                    calls.append(deepcopy(request))
                    request["params"]["input"]["file_path"] = "mutated by host"
                    return decision

                replay = Replay(self, "permission", onPermissionRequest=decide)
                self.assertEqual(await replay.run(), PROMPTED)
                self.assertEqual(calls, [{
                    **{k: v for k, v in PERMISSION["event"].items() if k != "type"},
                    "adapter": "claude", "method": "can_use_tool", "sessionId": IDENTITY["nativeSessionId"],
                    "params": PERMISSION["receive"]["request"],
                }])
                expected = PERMISSION["deny"] if decision == "deny" else PERMISSION["allow"]
                self.assertEqual(replay.trace(), [SUBMIT, expected])

    async def test_missing_exceptional_or_invalid_decisions_deny(self):
        cancelled = asyncio.get_running_loop().create_future()
        cancelled.cancel()
        for handler in (None, Mock(side_effect=RuntimeError("private")), lambda request: True,
                        lambda request: cancelled.result(), lambda request: cancelled):
            with self.subTest(handler=handler):
                replay = Replay(self, "permission", **({"onPermissionRequest": handler} if handler else {}))
                self.assertEqual(await replay.run(), PROMPTED)
                self.assertEqual(replay.trace(), [SUBMIT, PERMISSION["deny"]])

    async def test_stale_or_invalid_permissions_bypass_the_host(self):
        for scenario in ["before-init", *(case["name"] for case in PERMISSION["invalid"])]:
            with self.subTest(scenario=scenario):
                handler = Mock(return_value="allow_once")
                replay = Replay(self, scenario, onPermissionRequest=handler)
                self.assertEqual(await replay.run(), STREAM)
                handler.assert_not_called()
                self.assertEqual(replay.trace(), [SUBMIT, PERMISSION["deny"]])

    async def test_withdrawal_discards_late_grant_without_a_response(self):
        answer = asyncio.get_running_loop().create_future()
        handler = Mock(return_value=answer)
        replay = Replay(self, "withdraw", onPermissionRequest=handler)
        await replay.session.send_turn(TURN)
        self.assertEqual(await replay.next(), STREAM[0])
        self.assertEqual(await replay.next(), PERMISSION["event"])
        self.assertEqual(await replay.next(), STEER["events"][1])
        handler.assert_called_once()
        answer.set_result("allow_once")
        await replay.session.steer(STEER["input"])
        self.assertEqual(await read_turn(replay.iterator), STEER["events"][2:])
        await replay.session.close()
        self.assertEqual(replay.trace(), [SUBMIT, STEER["send"]])

    async def test_buffered_withdrawal_or_result_precedes_immediate_grant(self):
        grant = Mock(return_value="allow_once")
        replay = Replay(self, "withdraw", onPermissionRequest=grant)
        await replay.session.send_turn(TURN)
        self.assertEqual([await replay.next() for _ in range(3)], [*PROMPTED[:2], STEER["events"][1]])
        await replay.session.steer(STEER["input"])
        self.assertEqual(await read_turn(replay.iterator), STEER["events"][2:])
        await replay.session.close()
        self.assertEqual(replay.trace(), [SUBMIT, STEER["send"]])
        ended = Replay(self, "terminal-race", onPermissionRequest=grant)
        self.assertEqual(await ended.run(), PROMPTED)
        await ended.session.close()
        self.assertEqual(ended.trace(), [SUBMIT, PERMISSION["deny"]])
        self.assertEqual(grant.call_count, 2)

    async def test_terminal_revocation_prevents_reuse_of_an_old_grant(self):
        answer = asyncio.get_running_loop().create_future()
        calls = []

        def decide(request):
            calls.append(request["requestId"])
            if len(calls) == 1:
                return answer
            answer.set_result("allow_once")
            return "deny"

        replay = Replay(self, "terminal-race", onPermissionRequest=decide)
        self.assertEqual(await replay.run(), PROMPTED)
        self.assertEqual(await replay.run({**TURN, "turnId": "next"}), [{**e, "turnId": "next"} for e in PROMPTED])
        self.assertEqual(calls, [PERMISSION["event"]["requestId"]] * 2)
        self.assertEqual(answer.result(), "allow_once")
        self.assertEqual(replay.trace(), [SUBMIT, PERMISSION["deny"], SUBMIT, PERMISSION["deny"]])

    async def test_duplicate_outstanding_permission_fails_closed(self):
        answer = asyncio.get_running_loop().create_future()
        replay = Replay(self, "duplicate", onPermissionRequest=lambda request: answer)
        events = await replay.run()
        self.assertEqual(events[:2], PROMPTED[:2])
        self.assertEqual(events[-1]["error"]["code"], "protocol_error")
        self.assertEqual(replay.trace(), [SUBMIT])

    async def test_interrupt_denies_pending_request_then_accepts_a_fresh_turn(self):
        answer = asyncio.get_running_loop().create_future()
        replay = Replay(self, "pending", onPermissionRequest=lambda req: answer)
        await replay.session.send_turn(TURN)
        self.assertEqual(await replay.next(), STREAM[0])
        self.assertEqual(await replay.next(), PERMISSION["event"])
        with self.assertRaises(UnsupportedCapabilityError):
            await replay.session.steer("outside a tool boundary")
        await asyncio.gather(replay.session.cancel(), replay.session.cancel())
        self.assertEqual(await replay.next(), INTERRUPT["event"])
        answer.set_result(INTERRUPT["pendingPermission"]["lateDecision"])
        self.assertEqual(await replay.run(), STREAM)
        frames = replay.trace()
        self.assertEqual(len(frames), 4)
        self.assertEqual([frames[0], frames[-1]], [SUBMIT, SUBMIT])
        self.assertIn(PERMISSION["deny"], frames[1:3])
        self.assert_interrupt(next(f for f in frames[1:3] if f["type"] == "control_request"))

    async def test_steer_adds_one_user_frame_at_the_tool_boundary(self):
        replay = Replay(self, "steer")
        await replay.session.send_turn(TURN)
        self.assertEqual([await replay.next(), await replay.next()], STEER["events"][:2])
        await replay.session.steer(STEER["input"])
        self.assertEqual(await read_turn(replay.iterator), STEER["events"][2:])
        with self.assertRaises(RuntimeError):
            await replay.session.steer("too late")
        await replay.session.close()
        with self.assertRaises(StopAsyncIteration):
            await replay.next()
        self.assertEqual(replay.trace(), [SUBMIT, STEER["send"]])

    async def test_interrupt_exit_one_with_and_without_an_aborted_result(self):
        for scenario in ("interrupt-eof", "interrupt-exit"):
            with self.subTest(scenario=scenario):
                replay = Replay(self, scenario)
                await replay.session.send_turn(TURN)
                self.assertEqual([await replay.next(), await replay.next()], STEER["events"][:2])
                await replay.session.cancel()
                self.assertEqual(await replay.next(), INTERRUPT["event"])
                if scenario == "interrupt-eof":
                    await replay.session.close()
                with self.assertRaises(StopAsyncIteration):
                    await replay.next()
                self.assertEqual(replay.children[0].returncode, INTERRUPT["exitCode"])
                frames = replay.trace()
                self.assertEqual(len(frames), 2)
                self.assertEqual(frames[0], SUBMIT)
                self.assert_interrupt(frames[1])
                if scenario == "interrupt-exit" and os.name == "posix":
                    pid = int(replay.log.with_suffix(".pid").read_text(encoding="ascii"))
                    self.assertGreater(pid, 1)
                    self.assertIn(process.inspect_process_liveness(pid, "unobserved")["status"], ("exited", "zombie"))

    async def test_rejected_interrupt_acknowledgement_fails_closed(self):
        replay = Replay(self, "reject-interrupt")
        await replay.session.send_turn(TURN)
        self.assertEqual([await replay.next(), await replay.next()], STEER["events"][:2])
        await replay.session.cancel()
        self.assertEqual((await replay.next())["error"]["code"], "protocol_error")
        with self.assertRaises(StopAsyncIteration):
            await replay.next()

    async def test_identity_survives_missing_process_observation_and_pins_resume(self):
        replay = Replay(self, "stream", acpBridge=BRIDGE)
        with patch.object(process, "capture_process_start_time", return_value=None):
            self.assertEqual(await replay.run(), STREAM)
        await replay.session.close()
        self.assertIsNone(replay.session.process)
        self.assertIsNone(replay.session.handle)
        self.assertEqual(replay.session.identity, IDENTITY)
        validate(replay.session.descriptor, schema("session"))
        binding = json.loads(json.dumps(replay.session.binding))
        self.assertEqual(binding["sessionId"], IDENTITY["nativeSessionId"])
        self.assertEqual(binding["transport"], IDENTITY["transport"])
        self.assertEqual(binding["agentId"], IDENTITY["agent"])
        restored = {**replay.config, "options": {**OPTIONS, "executionMode": "auto"}, "resume": binding}
        for change in ({"profileId": "different"}, {"isTransportAvailable": lambda route: False},
                       {"sessionId": "different"}, {"model": "different"}):
            with self.assertRaises(UnsupportedCapabilityError):
                create_session("claude", {**restored, **change})
        self.assertEqual(len(replay.launches), 1)
        next_session = create_session("claude", restored)
        self.addAsyncCleanup(next_session.close)
        iterator = aiter(next_session)
        await next_session.send_turn(TURN)
        self.assertEqual(await read_turn(iterator), STREAM)
        self.assertEqual(next_session.binding, binding)
        self.assertEqual(len(replay.launches), 2)
        self.assertEqual(replay.launches[1]["args"], [*PROFILE["commandArgs"], *GOLD["requiredArgs"], *GOLD["resume"]["args"]])
        self.assertEqual(replay.trace(), [SUBMIT, SUBMIT])

    async def test_mismatched_resume_id_cannot_rebind_or_replay(self):
        replay = Replay(self, "mismatch", sessionId=IDENTITY["nativeSessionId"], acpBridge=BRIDGE)
        self.assertEqual(await replay.run(), [
            STREAM[0], {"type": "error", "turnId": TURN["turnId"], "error": GOLD["resume"]["error"]},
        ])
        self.assertIsNone(replay.session.identity)
        self.assertIsNone(replay.session.binding)
        self.assertEqual(len(replay.launches), 1)
        self.assertEqual(replay.trace(), [SUBMIT])

    async def test_post_submission_failures_never_replay_to_bridge(self):
        for case in GOLD["postSubmissionFailures"]:
            with self.subTest(scenario=case["name"]):
                replay = Replay(self, case["name"], acpBridge=BRIDGE)
                self.assertEqual(await replay.run(), [
                    STREAM[0], {"type": "error", "turnId": TURN["turnId"], "error": case["error"]},
                ])
                self.assertEqual(len(replay.launches), 1)
                self.assertEqual(replay.trace(), [SUBMIT])

    async def test_scoped_mcp_configuration_is_private_and_removed_on_close(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        root = Path(temp.name).resolve() / "profile"
        servers = fixture("session-options")["attachMcpServers"]
        profile = {**PROFILE, "extraArgs": ["--input-format=text", "--output-format", "json",
                                         "--permission-prompt-tool", "other"]}
        config = {"profile": profile, "cwd": str(ROOT), "isolation": {"profileDir": str(root)},
                  "options": {**OPTIONS, "trustProfile": "isolated-app", "attachMcpServers": servers},
                  "envOverrides": {"TRACE": str(root / "trace"), "SCENARIO": "stream"}}
        calls = []

        def transport(spec, launch):
            calls.append(spec)
            return launch(spec)

        with patch.dict(os.environ, {"ANTHROPIC_API_KEY": "host-only"}):
            session = create_claude_stream_session({**config, "spawnTransport": transport})
            self.addAsyncCleanup(session.close)
            await session.send_turn(TURN)
            iterator = aiter(session)
            self.assertEqual(await read_turn(iterator), STREAM)
        spec, = calls
        self.assertTrue(spec["clearEnv"])
        self.assertEqual(spec["envOverrides"]["CLAUDE_CONFIG_DIR"], str(root / "claude"))
        self.assertNotIn("ANTHROPIC_API_KEY", spec["envOverrides"])
        args = spec["args"]
        self.assertEqual(args[1:-5], GOLD["requiredArgs"])
        self.assertEqual(args[-5:-1], ["--strict-mcp-config", "--setting-sources", "", "--mcp-config"])
        path = Path(args[-1])
        self.assertEqual(path.parent.parent, root / "tmp")
        self.assertEqual(json.loads(path.read_text(encoding="utf-8")), {
            "mcpServers": {s["name"]: {k: v for k, v in s.items() if k != "name"} for s in servers},
        })
        await session.close()
        self.assertFalse(path.exists())
