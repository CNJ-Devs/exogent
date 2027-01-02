import asyncio
import json
import sys
import tempfile
import time
import unittest
from pathlib import Path

from support import ROOT, fixture, read_turn
import exogent
from exogent import (
    get_builtin_adapter,
    parse_claude_rate_limit_event,
    parse_cursor_quota_limit_observation,
    parse_passive_quota_observation,
)
from exogent.adapters import TurnOutput
from exogent.router import create_session

FIXTURES = fixture("passive-quota-observations")
OBSERVED_AT = FIXTURES["observedAt"]


class _RecordingSink:
    def __init__(self, observations=None):
        self._observations = observations

    def delta(self, _text):
        pass

    def result_part(self, _text):
        pass

    def message(self, _text, _item_id=None):
        pass

    def progress(self, _message):
        pass

    def fail(self, _diagnostic):
        pass

    def tool(self, _call_id, _name, _phase):
        pass

    def add_usage(self, _usage):
        pass

    def quota_observation(self, obs):
        if self._observations is not None:
            self._observations.append(obs)


class _LegacySink:
    def delta(self, _text):
        pass

    def result_part(self, _text):
        pass

    def message(self, _text, _item_id=None):
        pass

    def progress(self, _message):
        pass

    def fail(self, _diagnostic):
        pass

    def tool(self, _call_id, _name, _phase):
        pass

    def add_usage(self, _usage):
        pass


class PassiveQuotaConformanceTests(unittest.TestCase):
    def test_claude_fixtures_match_shared_conformance(self):
        opts = {"observedAt": OBSERVED_AT}
        adapter = get_builtin_adapter("claude")
        for case in FIXTURES["claude"]:
            with self.subTest(name=case["name"]):
                expected = case["expected"]
                self.assertEqual(parse_claude_rate_limit_event(case["input"], opts), expected)
                self.assertEqual(parse_passive_quota_observation("claude", case["input"], opts), expected)
                self.assertEqual(parse_passive_quota_observation(adapter, case["input"], opts), expected)
                self.assertEqual(adapter.parse_quota_observation(case["input"], opts), expected)

                serialized = json.dumps(expected)
                self.assertNotIn("private-user@example.invalid", serialized)
                self.assertNotIn("acct-secret-123", serialized)
                self.assertNotIn("Jane Doe", serialized)
                self.assertNotIn("jane_doe", serialized)
                self.assertNotIn("550e8400", serialized)
                self.assertNotIn("cc-private-session", serialized)

    def test_cursor_fixtures_match_shared_conformance(self):
        opts = {"observedAt": OBSERVED_AT}
        adapter = get_builtin_adapter("cursor")
        for case in FIXTURES["cursor"]:
            with self.subTest(name=case["name"]):
                expected = case["expected"]
                self.assertEqual(parse_cursor_quota_limit_observation(case["input"], opts), expected)
                self.assertEqual(parse_passive_quota_observation("cursor", case["input"], opts), expected)
                self.assertEqual(parse_passive_quota_observation(adapter, case["input"], opts), expected)
                self.assertEqual(adapter.parse_quota_observation(case["input"], opts), expected)

                serialized = json.dumps(expected)
                self.assertNotIn("alice@example.invalid", serialized)
                self.assertNotIn("acct-secret-123", serialized)
                self.assertNotIn("claude-acct-secret-123", serialized)
                self.assertNotIn("claude-jane_doe", serialized)
                self.assertNotIn("sk-secret-token", serialized)
                self.assertNotIn("Bearer", serialized)
                self.assertNotIn("/internal/secret/path.js", serialized)

    def test_negative_fixtures_return_none(self):
        opts = {"observedAt": OBSERVED_AT}
        for case in FIXTURES["negative"]:
            with self.subTest(name=case["name"]):
                provider = case["provider"]
                self.assertIsNone(parse_passive_quota_observation(provider, case["input"], opts))
                if provider == "claude":
                    self.assertIsNone(parse_claude_rate_limit_event(case["input"], opts))
                elif provider == "cursor":
                    self.assertIsNone(parse_cursor_quota_limit_observation(case["input"], opts))

    def test_python_non_json_edge_values_and_secret_stripping(self):
        opts = {"observedAt": OBSERVED_AT}
        bad_claude = [
            None, 0, True, False, [], "", "plain text",
            {"type": "rate_limit_event", "rate_limit_info": {"status": "allowed", "rateLimitType": "five_hour", "utilization": float("nan")}},
            {"type": "rate_limit_event", "rate_limit_info": {"status": "allowed", "rateLimitType": "five_hour", "utilization": float("inf")}},
            {"type": "rate_limit_event", "rate_limit_info": {"status": "allowed", "rateLimitType": "five_hour", "utilization": float("-inf")}},
            {"type": "rate_limit_event", "rate_limit_info": {"status": "allowed", "rateLimitType": "five_hour", "utilization": 10**400}},
            {"type": "rate_limit_event", "rate_limit_info": {"status": "allowed", "rateLimitType": "five_hour", "utilization": True}},
            {"type": "rate_limit_event", "rate_limit_info": {"status": "allowed", "rateLimitType": "five_hour", "resetsAt": float("nan")}},
            {"type": "rate_limit_event", "rate_limit_info": {"status": "allowed", "rateLimitType": "five_hour", "resetsAt": 10**400}},
            {"type": "rate_limit_event", "rate_limit_info": "malformed"},
            {"type": "rate_limit_event", "rate_limit_info": {"windows": "not-a-list"}},
            {"type": "rate_limit_event", "rate_limit_info": {"five_hour": "not-a-dict"}},
        ]
        for value in bad_claude:
            self.assertIsNone(parse_claude_rate_limit_event(value, opts))

        bad_cursor = [
            None, 0, True, False, [], "", "   ",
            {"type": "error", "error": {"message": "3P model limit reached", "pool": "3p", "resetsAt": float("nan")}},
            {"type": "error", "error": {"message": "3P model limit reached", "pool": "3p", "resetsAt": 10**400}},
            {"type": "error", "error": {"message": "3P model limit reached", "pool": "3p", "retryAfterSeconds": float("inf")}},
            {"type": "error", "error": {"message": "3P model limit reached", "pool": "3p", "usedPercent": float("nan")}},
            {"type": "error", "error": {"message": "3P model limit reached", "pool": "3p", "utilization": -1}},
        ]
        for value in bad_cursor:
            self.assertIsNone(parse_cursor_quota_limit_observation(value, opts))

        for bad_model in (
            "sk-ant-secret-key-123",
            "acct-secret-123",
            "openai/acct-secret-123",
            "claude-acct-secret-123",
            "claude-jane_doe",
            "gpt-acct-secret-123",
            "claude-opus-123456789012",
            "Jane Doe",
        ):
            parsed = parse_cursor_quota_limit_observation(
                {"type": "error", "error": {"message": "3P model limit reached", "pool": "3p", "model": bad_model}},
                opts,
            )
            self.assertIsNotNone(parsed)
            self.assertNotIn("model", parsed)
            self.assertNotIn(bad_model, json.dumps(parsed))

            parsed_claude = parse_claude_rate_limit_event(
                {"type": "rate_limit_event", "rate_limit_info": {"status": "allowed", "rateLimitType": "five_hour", "model": bad_model, "utilization": 0.4}},
                opts,
            )
            self.assertIsNotNone(parsed_claude)
            self.assertNotIn("model", parsed_claude)
            self.assertNotIn(bad_model, json.dumps(parsed_claude))

        for good_model in (
            "claude-opus-4-6",
            "claude-sonnet-4-6",
            "claude-3-7-sonnet-20250219",
            "claude-3.5-sonnet",
            "anthropic/claude-sonnet-4-5",
            "gpt-5.4",
            "gpt-4o-mini",
            "gpt-5.3-codex",
            "o3-mini",
            "gemini-2.5-pro",
        ):
            parsed = parse_cursor_quota_limit_observation(
                {"type": "error", "error": {"message": "3P model limit reached", "pool": "3p", "model": good_model}},
                opts,
            )
            self.assertIsNotNone(parsed)
            self.assertEqual(parsed.get("model"), good_model)

        # P1-3 & P1-4: adversarial whitespace scaling (ReDoS) and 5,000-digit durations stay linear and safe.
        start = time.monotonic()
        redos = parse_cursor_quota_limit_observation("3p limit reached model" + (" " * 20_000) + "!", opts)
        elapsed_ms = (time.monotonic() - start) * 1000.0
        self.assertIsNotNone(redos)
        self.assertNotIn("model", redos)
        self.assertLess(elapsed_ms, 100.0)

        huge_diag = "3p limit reached retry in " + ("9" * 5_000) + "s"
        huge = parse_cursor_quota_limit_observation(huge_diag, opts)
        self.assertIsNotNone(huge)
        self.assertNotIn("resetsAt", huge)
        # Also verify TurnOutput.finish never raises on huge digit strings with or without callback.
        cursor = get_builtin_adapter("cursor")
        for cb in (None, lambda _obs: None):
            out = TurnOutput(cursor, "t-huge", lambda _ev: None, lambda _id: None, cb)
            final = out.finish(1, huge_diag)
            self.assertEqual(final["type"], "error")

        # R3 P1: truncation at 16,384 chars right before '@' drops the partial token instead of leaking email local-part.
        prefix = "3p limit reached "
        pad_len = 16_384 - len(prefix) - len("claude-opus-4-6")
        truncated_before_at = prefix + ("x " * (pad_len // 2)) + (" " if pad_len % 2 else "") + "claude-opus-4-6@example.org"
        trunc_obs = parse_cursor_quota_limit_observation(truncated_before_at, opts)
        self.assertIsNotNone(trunc_obs)
        self.assertNotIn("model", trunc_obs)
        self.assertNotIn("claude-opus-4-6", json.dumps(trunc_obs))

        # R3 P2-1: untruncated ~16 KiB unbroken non-whitespace characters without '@' stay strictly linear (< 20ms).
        unbroken_start = time.monotonic()
        unbroken_obs = parse_cursor_quota_limit_observation("3p limit reached " + ("a" * 16_360), opts)
        self.assertIsNone(parse_cursor_quota_limit_observation("a" * 16_384, opts))
        unbroken_ms = (time.monotonic() - unbroken_start) * 1000.0
        self.assertIsNotNone(unbroken_obs)
        self.assertLess(unbroken_ms, 20.0)

    def test_read_event_and_turn_output_hooks(self):
        claude = get_builtin_adapter("claude")
        cursor = get_builtin_adapter("cursor")

        claude_obs = []
        self.assertTrue(claude.read_event(FIXTURES["claude"][0]["input"], _RecordingSink(claude_obs)))
        self.assertEqual(len(claude_obs), 1)
        self.assertEqual(claude_obs[0]["pool"], "five_hour")
        self.assertEqual(claude_obs[0]["resetsAt"], "2027-01-01T07:00:00.000Z")
        self.assertTrue(claude.read_event(FIXTURES["claude"][0]["input"], _LegacySink()))

        cursor_obs = []
        self.assertFalse(cursor.read_event(FIXTURES["cursor"][0]["input"], _RecordingSink(cursor_obs)))
        self.assertEqual(len(cursor_obs), 1)
        self.assertEqual(cursor_obs[0]["model"], "claude-opus-4-6")
        self.assertFalse(cursor.read_event(FIXTURES["cursor"][0]["input"], _LegacySink()))

        # Throwing callback (including synchronous CancelledError) never aborts TurnOutput (P1-6).
        for exc_cls in (RuntimeError, asyncio.CancelledError):
            events = []

            def broken_callback(_obs, err=exc_cls):
                raise err("caller bug")

            output = TurnOutput(claude, "t", events.append, lambda _id: None, broken_callback)
            output.record(FIXTURES["claude"][0]["input"])
            output.record({"type": "result", "subtype": "success", "result": "ok"})
            final = output.finish(0, "")
            self.assertEqual(final, {"type": "turn_completed", "turnId": "t", "output": "ok"})

        # P1-2: top-level rejected rate_limit_event never fails a successful TurnOutput or mutates identity/usage.
        rejected_frame = json.loads(FIXTURES["claude"][8]["input"])
        for cb in (None, lambda _obs: None):
            events, ids = [], []
            output = TurnOutput(claude, "t-rej", events.append, ids.append, cb)
            output.record({**rejected_frame, "session_id": "should-not-identify", "usage": {"input_tokens": 999}})
            output.record({"type": "result", "result": "Done"})
            self.assertEqual(ids, [])
            self.assertEqual(output.finish(0, ""), {"type": "turn_completed", "turnId": "t-rej", "output": "Done"})

        # P2-1: duplicate Cursor error frame + result error frame + stderr emit only once.
        dedup_obs = []
        output = TurnOutput(cursor, "t-dedup", lambda _ev: None, lambda _id: None, dedup_obs.append)
        output.record({"type": "error", "error": {"code": "quota_exhausted", "message": "3P model limit reached for claude-opus-4-6. Resets at 2027-01-02T00:00:00Z."}})
        output.record(FIXTURES["cursor"][0]["input"])
        final = output.finish(1, "Error: 3P model limit reached for claude-opus-4-6. Resets at 2027-01-02T00:00:00Z.")
        self.assertEqual(final["error"]["code"], "quota_exhausted")
        self.assertEqual(len(dedup_obs), 1)
        self.assertEqual(dedup_obs[0]["model"], "claude-opus-4-6")

    def test_public_exports_exist_on_exogent_root(self):
        for symbol in (
            "QuotaObservation",
            "QuotaObservationStatus",
            "QuotaWindow",
            "parse_claude_rate_limit_event",
            "parse_cursor_quota_limit_observation",
            "parse_passive_quota_observation",
        ):
            self.assertTrue(hasattr(exogent, symbol), symbol)
            self.assertIn(symbol, exogent.__all__)


class PassiveQuotaSessionTests(unittest.IsolatedAsyncioTestCase):
    async def test_oneshot_claude_and_cursor_passive_observations(self):
        # 1. Claude oneshot: rate_limit_event interleaved without altering AgentEvent stream.
        claude_obs = []
        claude_stdout = "\n".join(json.dumps(r) for r in (
            {"type": "system", "subtype": "init", "session_id": "cc-1"},
            FIXTURES["claude"][0]["input"],
            {"type": "stream_event", "event": {"type": "content_block_delta", "delta": {"type": "text_delta", "text": "Hello"}}},
            {"type": "assistant", "message": {"content": [{"type": "text", "text": "Hello!"}]}},
            FIXTURES["claude"][1]["input"],
            {"type": "result", "subtype": "success", "result": "Hello!", "duration_ms": 10,
             "usage": {"input_tokens": 4, "output_tokens": 2}},
        ))
        script = "import os, sys\nsys.stdin.read()\nsys.stdout.write(os.environ['OUT'])\nsys.stderr.write(os.environ.get('ERR', ''))\nsys.exit(int(os.environ.get('CODE', '0')))\n"
        session = create_session("claude", {
            "cwd": str(ROOT),
            "profile": {"command": sys.executable, "commandArgs": ["-c", script]},
            "options": {"executionMode": "oneshot", "trustProfile": "host-workspace"},
            "envOverrides": {"OUT": claude_stdout},
            "onQuotaObservation": claude_obs.append,
        })
        try:
            await session.send_turn({"turnId": "t1", "prompt": "hi"})
            events = [event async for event in session]
        finally:
            await session.close()

        self.assertEqual(events, [
            {"type": "turn_started", "turnId": "t1"},
            {"type": "output_delta", "turnId": "t1", "delta": "Hello"},
            {"type": "output_delta", "turnId": "t1", "delta": "!"},
            {"type": "turn_completed", "turnId": "t1", "output": "Hello!",
             "usage": {"inputTokens": 4, "outputTokens": 2, "durationMs": 10}},
        ])
        self.assertEqual(len(claude_obs), 2)
        self.assertEqual(claude_obs[0]["status"], "ok")
        self.assertEqual(claude_obs[0]["windows"][0]["usedPercent"], 42)
        self.assertEqual(claude_obs[1]["status"], "warning")
        self.assertEqual(claude_obs[1]["windows"][0]["usedPercent"], 85.4)

        # 2. Cursor oneshot: result error envelope + matching stderr -> exactly ONE observation
        #    without altering existing core error classification.
        cursor_obs = []
        session = create_session("cursor", {
            "cwd": str(ROOT),
            "profile": {"command": sys.executable, "commandArgs": ["-c", script]},
            "options": {"executionMode": "oneshot", "trustProfile": "host-workspace"},
            "envOverrides": {
                "OUT": json.dumps(FIXTURES["cursor"][0]["input"]),
                "ERR": "Error: You have reached your 3P model limit for claude-opus-4-6. Resets at 2027-01-02T00:00:00Z.",
                "CODE": "1",
            },
            "onQuotaObservation": cursor_obs.append,
        })
        try:
            await session.send_turn({"turnId": "t2", "prompt": "hi"})
            events = [event async for event in session]
        finally:
            await session.close()

        self.assertEqual(events, [
            {"type": "turn_started", "turnId": "t2"},
            {"type": "error", "turnId": "t2",
             "error": {"code": "process_failed", "message": "Executor process failed.", "retryable": False}},
        ])
        self.assertEqual(len(cursor_obs), 1)
        self.assertEqual(cursor_obs[0]["pool"], "third_party")
        self.assertEqual(cursor_obs[0]["model"], "claude-opus-4-6")
        self.assertEqual(cursor_obs[0]["resetsAt"], "2027-01-02T00:00:00.000Z")

        # 3. Cursor oneshot: structured quota_exhausted 3P error envelope.
        error_env_obs = []
        session = create_session("cursor", {
            "cwd": str(ROOT),
            "profile": {"command": sys.executable, "commandArgs": ["-c", script]},
            "options": {"executionMode": "oneshot", "trustProfile": "host-workspace"},
            "envOverrides": {"OUT": json.dumps(FIXTURES["cursor"][1]["input"]), "CODE": "1"},
            "onQuotaObservation": error_env_obs.append,
        })
        try:
            await session.send_turn({"turnId": "t2b", "prompt": "hi"})
            events = [event async for event in session]
        finally:
            await session.close()

        self.assertEqual(events, [
            {"type": "turn_started", "turnId": "t2b"},
            {"type": "error", "turnId": "t2b",
             "error": {"code": "quota_exhausted", "message": "Usage limit reached.", "retryable": False}},
        ])
        self.assertEqual(len(error_env_obs), 1)
        self.assertEqual(error_env_obs[0]["model"], "gpt-5.4")

        # 4. Cursor oneshot: stderr-only 3P failure with secrets stripped.
        stderr_obs = []
        session = create_session("cursor", {
            "cwd": str(ROOT),
            "profile": {"command": sys.executable, "commandArgs": ["-c", script]},
            "options": {"executionMode": "oneshot", "trustProfile": "host-workspace"},
            "envOverrides": {"OUT": "", "ERR": FIXTURES["cursor"][3]["input"], "CODE": "1"},
            "onQuotaObservation": stderr_obs.append,
        })
        try:
            await session.send_turn({"turnId": "t3", "prompt": "hi"})
            events = [event async for event in session]
        finally:
            await session.close()

        self.assertEqual(events[-1]["error"]["code"], "quota_exhausted")
        self.assertEqual(len(stderr_obs), 1)
        self.assertEqual(stderr_obs[0]["model"], "claude-sonnet-4-6")
        self.assertEqual(stderr_obs[0]["resetsAt"], "2027-01-03T06:30:00.000Z")
        self.assertNotIn("alice@example.invalid", json.dumps(stderr_obs[0]))
        self.assertNotIn("sk-secret-token", json.dumps(stderr_obs[0]))

    async def test_claude_stream_session_observes_rate_limit_events(self):
        observed = []
        rate_event_json = json.dumps(FIXTURES["claude"][0]["input"])
        rejected_event_json = json.dumps({**json.loads(FIXTURES["claude"][8]["input"]), "session_id": "cc-other"})
        idle_event_json = json.dumps(FIXTURES["claude"][1]["input"])
        with tempfile.TemporaryDirectory() as tmpdir:
            script_path = Path(tmpdir) / "fake_claude_rate.py"
            script_path.write_text(
                "import json, sys\n"
                f"rate_event = json.loads({rate_event_json!r})\n"
                f"rejected_event = json.loads({rejected_event_json!r})\n"
                f"idle_event = json.loads({idle_event_json!r})\n"
                "for _line in sys.stdin:\n"
                "    for frame in (\n"
                "        {'type': 'system', 'subtype': 'init', 'session_id': 'cc-private-session'},\n"
                "        rate_event,\n"
                "        rejected_event,\n"
                "        {'type': 'stream_event', 'event': {'type': 'content_block_delta', 'delta': {'type': 'text_delta', 'text': 'Done'}}},\n"
                "        {'type': 'result', 'subtype': 'success', 'terminal_reason': 'completed', 'session_id': 'cc-private-session', 'is_error': False, 'result': 'Done'},\n"
                "        idle_event,\n"
                "    ):\n"
                "        sys.stdout.write(json.dumps(frame) + '\\n')\n"
                "        sys.stdout.flush()\n",
                encoding="utf-8",
            )
            session = create_session("claude", {
                "cwd": str(ROOT),
                "profile": {"command": sys.executable, "commandArgs": [str(script_path)]},
                "options": {"executionMode": "session", "trustProfile": "host-workspace"},
                "onQuotaObservation": observed.append,
            })
            try:
                iterator = aiter(session)
                await session.send_turn({"turnId": "t-stream", "prompt": "hi"})
                events = await read_turn(iterator)
                # Second turn ensures the idle rate_limit_event emitted after turn 1 was processed.
                await session.send_turn({"turnId": "t-stream-2", "prompt": "hi2"})
                events2 = await read_turn(iterator)
            finally:
                await session.close()

            # P1-6: synchronous callback raising asyncio.CancelledError (e.g. cancelled future.result())
            # must never cancel the native ClaudeStream reader or hang the active turn.
            cancelled = asyncio.get_running_loop().create_future()
            cancelled.cancel()
            session2 = create_session("claude", {
                "cwd": str(ROOT),
                "profile": {"command": sys.executable, "commandArgs": [str(script_path)]},
                "options": {"executionMode": "session", "trustProfile": "host-workspace"},
                "onQuotaObservation": lambda _obs: cancelled.result(),
            })
            try:
                iterator2 = aiter(session2)
                await session2.send_turn({"turnId": "t-cancel-cb", "prompt": "hi"})
                events_cancel_cb = await read_turn(iterator2)
            finally:
                await session2.close()

        self.assertEqual(events, [
            {"type": "turn_started", "turnId": "t-stream"},
            {"type": "output_delta", "turnId": "t-stream", "delta": "Done"},
            {"type": "turn_completed", "turnId": "t-stream", "output": "Done"},
        ])
        self.assertEqual(events2[-1], {"type": "turn_completed", "turnId": "t-stream-2", "output": "Done"})
        self.assertEqual(events_cancel_cb[-1], {"type": "turn_completed", "turnId": "t-cancel-cb", "output": "Done"})
        self.assertGreaterEqual(len(observed), 5)
        self.assertEqual(observed[0]["provider"], "claude")
        self.assertEqual(observed[0]["status"], "ok")
        self.assertEqual(observed[0]["pool"], "five_hour")
        self.assertEqual(observed[0]["resetsAt"], "2027-01-01T07:00:00.000Z")
        self.assertEqual(observed[1]["status"], "limited")
        self.assertTrue(observed[1]["limited"])
        self.assertEqual(observed[1]["pool"], "overage")
        self.assertEqual(observed[2]["status"], "warning")
