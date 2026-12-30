import asyncio
import json
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from support import ROOT, fixture, read_turn, validate_event
from exogent import create_session, stop_process_group
from exogent._cli import run_cli

TURN = {"turnId": "t", "prompt": "test"}


def config(mode, **overrides):
    return {
        "cwd": str(ROOT),
        "options": {"executionMode": mode, "trustProfile": "external-sandbox"},
        "profile": {"command": sys.executable, "commandArgs": ["-c", "import time; time.sleep(10)"]},
        **overrides,
    }


class LifecycleTests(unittest.IsolatedAsyncioTestCase):
    async def stalled(self, mode, action, spawn):
        entered = asyncio.Event()
        aborted = asyncio.Event()
        released = asyncio.Event()
        children = []

        async def transport(spec, launch):
            try:
                if spawn:
                    children.append(await launch(spec))
                entered.set()
                await asyncio.Event().wait()
            finally:
                released.set()

        options = {"signal": aborted, "spawnTransport": transport}
        if action == "timeout":
            options["timeoutMs"] = 250
        session = create_session("codex", config(mode, **options))
        submission = asyncio.create_task(session.send_turn(TURN))
        await asyncio.wait_for(entered.wait(), 2)
        if action == "close":
            await asyncio.wait_for(asyncio.gather(session.close(), session.close()), 2)
        elif action == "abort":
            aborted.set()
        await asyncio.wait_for(submission, 2)
        stream = aiter(session)
        events = await read_turn(stream)
        self.assertEqual([e["type"] for e in events], ["turn_started", "error"])
        self.assertEqual(events[-1]["error"]["code"], "process_failed")
        with self.assertRaises(StopAsyncIteration):
            await asyncio.wait_for(anext(stream), 2)
        self.assertTrue(released.is_set())
        self.assertEqual(len(children), int(spawn))
        for child in children:
            self.assertIsNotNone(child.returncode)
            self.assertTrue(child.stdout.at_eof())
        self.assertIsNone(session.binding)

    async def test_timeout_close_and_abort_release_stalled_transport(self):
        for mode in ("session", "oneshot"):
            for action in ("timeout", "close", "abort"):
                for spawn in (False, True):
                    with self.subTest(mode=mode, action=action, spawn=spawn):
                        await self.stalled(mode, action, spawn)

    async def test_close_and_timeout_reap_before_transport_cleanup_finishes(self):
        for mode in ("session", "oneshot"):
            for action in ("close", "timeout"):
                ready, finished = asyncio.Event(), asyncio.Event()

                async def transport(spec, launch):
                    child = await launch(spec)
                    self.addAsyncCleanup(stop_process_group, child, 0)
                    ready.set()
                    try:
                        await asyncio.Event().wait()
                    finally:
                        await child.wait()
                        finished.set()

                options = {"timeoutMs": 350} if action == "timeout" else {}
                session = create_session("codex", config(mode, spawnTransport=transport, **options))
                submit = asyncio.create_task(session.send_turn(TURN))
                await asyncio.wait_for(ready.wait(), 2)
                if action == "close":
                    await asyncio.wait_for(session.close(), 2)
                await asyncio.wait_for(asyncio.shield(submit), 2)
                await asyncio.wait_for(session.close(), 2)
                self.assertTrue(finished.is_set())
                events = [validate_event(e) async for e in session]
                self.assertEqual([e["type"] for e in events], ["turn_started", "error"])

    async def test_cancelled_send_turn_cleans_up_private_files_and_spawn(self):
        for mode in ("session", "oneshot"):
            ready = asyncio.Event()
            private = []
            children = []

            async def transport(spec, launch):
                if mode == "oneshot":
                    private.append(Path(spec["args"][spec["args"].index("--output-schema") + 1]))
                children.append(await launch(spec))
                ready.set()
                await asyncio.Event().wait()

            session = create_session("codex", config(mode, spawnTransport=transport))
            task = asyncio.create_task(session.send_turn(fixture("turn")))
            await asyncio.wait_for(ready.wait(), 2)
            for path in private:
                self.assertTrue(path.exists())
            task.cancel()
            with self.assertRaises(asyncio.CancelledError):
                await asyncio.wait_for(task, 2)
            await asyncio.wait_for(session.close(), 2)
            self.assertIsNotNone(children[0].returncode)
            for path in private:
                self.assertFalse(path.parent.exists())

    async def test_pre_aborted_or_unsubmitted_session_ends_without_spawn(self):
        for mode in ("session", "oneshot"):
            for pre_abort in (False, True):
                signal = asyncio.Event()
                if pre_abort:
                    signal.set()
                session = create_session("claude", config(mode, signal=signal, spawnTransport=self.fail))
                if not pre_abort:
                    await session.close()
                with self.assertRaisesRegex(RuntimeError, "closed"):
                    await session.send_turn(TURN)
                with self.assertRaises(StopAsyncIteration):
                    await asyncio.wait_for(anext(aiter(session)), 2)

    async def test_one_shot_close_immediately_after_submission(self):
        for _ in range(3):
            session = create_session("claude", config("oneshot", spawnTransport=lambda spec, launch: launch(spec)))
            pending = asyncio.create_task(session.send_turn(TURN))
            await asyncio.sleep(0)
            await asyncio.wait_for(session.close(), 2)
            await pending
            events = [validate_event(e) async for e in session]
            self.assertEqual([e["type"] for e in events], ["turn_started", "error"])

    async def test_cancelled_first_close_does_not_abandon_one_shot_startup(self):
        async def transport(spec, launch):
            await asyncio.Event().wait()

        session = create_session("codex", config("oneshot", spawnTransport=transport))
        submit = asyncio.create_task(session.send_turn(TURN))
        first = asyncio.create_task(session.close())
        await asyncio.sleep(0)
        first.cancel()
        with self.assertRaises(asyncio.CancelledError):
            await first
        await asyncio.wait_for(session.close(), 2)
        await asyncio.wait_for(submit, 2)
        events = [validate_event(e) async for e in session]
        self.assertEqual([e["type"] for e in events], ["turn_started", "error"])

    async def test_cancel_during_cli_reader_failure_cleanup_reaps_the_group(self):
        draining, release = asyncio.Event(), asyncio.Event()
        children = []

        async def feed(child, stdin):
            children.append(child)
            self.addAsyncCleanup(stop_process_group, child, 0)
            try:
                await asyncio.Event().wait()
            finally:
                draining.set()
                await release.wait()

        code = "import time; print('broken', flush=True); time.sleep(10)"
        spec = {"command": sys.executable, "args": ["-c", code], "cwd": str(ROOT)}
        with patch("exogent._cli._feed", feed):
            pending = asyncio.create_task(run_cli(spec, line=json.loads))
            await asyncio.wait_for(draining.wait(), 2)
            pending.cancel()
            release.set()
            with self.assertRaises(asyncio.CancelledError):
                await asyncio.wait_for(pending, 2)
        self.assertIsNotNone(children[0].returncode)

    async def test_cli_reader_failure_stops_the_writer(self):
        code = "import time; print('broken', flush=True); time.sleep(10)"
        spec = {"command": sys.executable, "args": ["-c", code], "cwd": str(ROOT)}
        with self.assertRaises(json.JSONDecodeError):
            await asyncio.wait_for(run_cli(spec, line=json.loads), 2)

    async def test_native_exit_keeps_the_final_buffered_frames(self):
        gold = fixture("claude-stream")
        records = [gold["init"], *[{"type": "progress", "message": "busy"}] * 500, *gold["stream"]["receive"]]
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        script = Path(temp.name) / "buffered.py"
        script.write_text("import sys; sys.stdin.readline(); print(" + repr("\n".join(map(json.dumps, records))) + ")")
        settings = config("session", spawnTransport=lambda spec, launch: launch(spec),
                          profile={"command": sys.executable, "commandArgs": [str(script)]})
        async with create_session("claude", settings) as session:
            await session.send_turn(gold["turn"])
            events = await read_turn(aiter(session))
            self.assertEqual(events[-1], gold["stream"]["events"][-1])
            self.assertEqual(len(events), 500 + len(gold["stream"]["events"]))

    async def test_probe_timeout_covers_transport_setup(self):
        async def transport(spec, launch):
            await asyncio.Event().wait()

        result = await asyncio.wait_for(run_cli(
            {"command": "unused", "cwd": str(ROOT)}, transport=transport, timeout_ms=10,
        ), 1)
        self.assertTrue(result["stopped"])
        self.assertIsNone(result["exitCode"])
