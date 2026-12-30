import asyncio
import errno
import json
import os
import signal
import sys
import tempfile
import time
import unittest
from contextlib import contextmanager
from pathlib import Path
from unittest.mock import patch

from support import ROOT
from exogent import process


def script(code):
    return {"command": sys.executable, "args": ["-c", code], "cwd": str(ROOT)}


class ProcessGroups(unittest.IsolatedAsyncioTestCase):
    async def spawn(self, spec, transport=None):
        child = await process.spawn_process_group(spec, transport)
        self.addAsyncCleanup(process.stop_process_group, child, 0)
        return child

    async def test_wrapper_preserves_isolation_argv_and_duplex_pipes(self):
        literal = "$(literal) & spaced"
        spec = script(
            "import json,os,sys; print(json.dumps([sys.argv[1],os.getenv('ITEM'),os.getenv('SECRET'),"
            "os.getcwd(),sys.stdin.read()])); print('diagnostics', file=sys.stderr)"
        )
        spec["args"].append(literal)
        spec["clearEnv"] = True

        def wrapper(original, launch):
            wrapped = dict(original, envOverrides={"ITEM": "wrapped"})
            del wrapped["clearEnv"]
            return launch(wrapped)

        with patch.dict(os.environ, SECRET="private"):
            child = await self.spawn(spec, wrapper)
        output, error = await asyncio.wait_for(child.communicate(b"prompt"), 3)
        self.assertEqual(json.loads(output), [literal, "wrapped", None, str(ROOT), "prompt"])
        self.assertEqual(error.strip(), b"diagnostics")
        self.assertEqual(child.returncode, 0)

    async def test_deleting_and_overriding_inherited_variables(self):
        spec = script("import os; print(os.getenv('EXAMPLE'),os.getenv('GONE'))")
        spec["envOverrides"] = {"EXAMPLE": "new", "GONE": None}
        with patch.dict(os.environ, EXAMPLE="old", GONE="old"):
            child = await self.spawn(spec)
        self.assertEqual((await child.communicate())[0].strip(), b"new None")

    async def test_cancel_before_launch_revokes_callback_and_preserves_caller_spec(self):
        spec = dict(script("pass"), clearEnv=True, envOverrides={"TEST": "original"})
        entered = asyncio.Event()
        callbacks = []

        async def transport(wrapped, launch):
            wrapped["args"].append("added")
            wrapped["envOverrides"]["TEST"] = "changed"
            del wrapped["clearEnv"]
            callbacks.append(launch)
            entered.set()
            await asyncio.Event().wait()

        with patch.object(asyncio, "create_subprocess_exec") as start:
            pending = asyncio.create_task(process.spawn_process_group(spec, transport))
            await asyncio.wait_for(entered.wait(), 2)
            pending.cancel()
            with self.assertRaises(asyncio.CancelledError):
                await pending
            with self.assertRaisesRegex(RuntimeError, "already returned"):
                await callbacks[0](spec)
            start.assert_not_called()
        self.assertEqual(spec, dict(script("pass"), clearEnv=True, envOverrides={"TEST": "original"}))

    async def test_cancel_during_os_launch_reaps_child_before_propagating(self):
        started = asyncio.Event()
        release = asyncio.Event()
        children = []
        create = asyncio.create_subprocess_exec

        async def delayed_start(*args, **kwargs):
            child = await create(*args, **kwargs)
            children.append(child)
            started.set()
            await release.wait()
            return child

        async def transport(spec, launch):
            return await launch(spec)

        with patch.object(asyncio, "create_subprocess_exec", delayed_start):
            pending = asyncio.create_task(process.spawn_process_group(script("import time; time.sleep(8)"), transport))
            await asyncio.wait_for(started.wait(), 3)
            pending.cancel()
            await asyncio.sleep(0)
            release.set()
            with self.assertRaises(asyncio.CancelledError):
                await asyncio.wait_for(pending, 2)
        self.assertIsNotNone(children[0].returncode)
        self.assertTrue(children[0].stdout.at_eof())

    async def test_cancel_after_await_launch_reaps_child_and_pins_environment(self):
        child_ready = asyncio.get_running_loop().create_future()
        spec = dict(script("import os,time; print(os.getenv('SECRET'),flush=True); time.sleep(8)"), clearEnv=True)

        async def transport(wrapped, launch):
            wrapped["clearEnv"] = False
            child = await launch(wrapped)
            child_ready.set_result(child)
            await asyncio.Event().wait()

        with patch.dict(os.environ, SECRET="private"):
            pending = asyncio.create_task(process.spawn_process_group(spec, transport))
            child = await asyncio.wait_for(child_ready, 3)
            self.assertEqual(await asyncio.wait_for(child.stdout.readline(), 2), b"None\n")
            pending.cancel()
            with self.assertRaises(asyncio.CancelledError):
                await asyncio.wait_for(pending, 2)
        self.assertTrue(spec["clearEnv"])
        self.assertIsNotNone(child.returncode)
        self.assertTrue(child.stdin.is_closing())
        self.assertTrue(child.stderr.at_eof())

    async def test_cancel_reaps_group_before_wrapper_waits_for_exit_in_finally(self):
        ready = asyncio.get_running_loop().create_future()
        unwound = asyncio.Event()

        async def transport(wrapped, launch):
            child = await launch(wrapped)
            ready.set_result(child)
            try:
                await asyncio.Event().wait()
            finally:
                await child.wait()
                unwound.set()

        spec = script("import time; time.sleep(8)")
        pending = asyncio.create_task(process.spawn_process_group(spec, transport))
        child = await asyncio.wait_for(ready, 3)
        pending.cancel()
        try:
            done, _ = await asyncio.wait([pending], timeout=1)
            self.assertIn(pending, done)
            self.assertTrue(pending.cancelled())
            self.assertTrue(unwound.is_set())
            self.assertIsNotNone(child.returncode)
            self.assertTrue(child.stdout.at_eof())
        finally:
            await process.stop_process_group(child, 0)
            await asyncio.gather(pending, return_exceptions=True)

    async def test_resistant_wrapper_cannot_delay_rollback_or_return_an_orphan(self):
        ready = asyncio.get_running_loop().create_future()
        release = asyncio.Event()
        revoked = asyncio.Event()

        async def transport(wrapped, launch):
            child = await launch(wrapped)
            # A custom transport may also return its own group leader.
            external = await asyncio.create_subprocess_exec(
                wrapped["command"], *wrapped["args"], start_new_session=os.name == "posix",
                stdin=asyncio.subprocess.PIPE, stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.PIPE,
            )
            ready.set_result((child, external))
            try:
                await asyncio.Event().wait()
            except asyncio.CancelledError:
                await release.wait()
                try:
                    unexpected = await launch(dict(wrapped, args=["-c", "pass"]))
                    await unexpected.communicate()
                except RuntimeError:
                    revoked.set()
                return external

        pending = asyncio.create_task(process.spawn_process_group(script("import time; time.sleep(8)"), transport))
        child, external = await asyncio.wait_for(ready, 3)
        pending.cancel()
        try:
            done, _ = await asyncio.wait([pending], timeout=1)
            self.assertIn(pending, done)
            self.assertTrue(pending.cancelled())
            self.assertIsNotNone(child.returncode)
            release.set()
            await asyncio.wait_for(revoked.wait(), 1)
            await asyncio.wait_for(external.wait(), 1)
            self.assertTrue(external.stdout.at_eof())
        finally:
            release.set()
            await asyncio.gather(pending, return_exceptions=True)
            await process.stop_process_group(child, 0)
            if external.returncode is None:
                external.kill()
                await external.wait()

    async def test_transport_failure_reaps_every_launch_and_cannot_enable_fallback(self):
        launched = []
        spec = script("import time; time.sleep(8)")

        async def transport(wrapped, launch):
            launched.append(await launch(wrapped))
            launched.append(await launch(wrapped))
            raise FileNotFoundError(errno.ENOENT, "wrapper setup failed", wrapped["command"])

        with self.assertRaisesRegex(FileNotFoundError, "wrapper setup failed") as caught:
            await asyncio.wait_for(process.spawn_process_group(spec, transport), 3)
        self.assertFalse(getattr(caught.exception, "exogent_missing_executable", False))
        self.assertEqual(len(launched), 2)
        for child in launched:
            self.assertIsNotNone(child.returncode)
            self.assertTrue(child.stdout.at_eof())

    async def test_only_actual_missing_executable_is_marked_for_fallback(self):
        missing = str(ROOT / "missing-exogent-cli")
        spec = {"command": missing, "cwd": str(ROOT)}

        async def broken_wrapper(wrapped, launch):
            raise FileNotFoundError(errno.ENOENT, "setup", wrapped["command"])

        for wrapper, allowed in ((None, True), (lambda wrapped, launch: launch(wrapped), True), (broken_wrapper, False)):
            with self.assertRaises(FileNotFoundError) as caught:
                await process.spawn_process_group(spec, wrapper)
            self.assertEqual(getattr(caught.exception, "exogent_missing_executable", False), allowed)
        with self.assertRaises(FileNotFoundError) as caught:
            await process.spawn_process_group(dict(spec, cwd=missing))
        self.assertFalse(getattr(caught.exception, "exogent_missing_executable", False))

    async def test_missing_executable_unowned_children_and_bad_deadlines(self):
        with self.assertRaises(FileNotFoundError):
            await self.spawn({"command": str(ROOT / "missing-executable"), "cwd": str(ROOT)})
        outside = await asyncio.create_subprocess_exec(sys.executable, "-c", "pass")
        with self.assertRaisesRegex(TypeError, "spawn_process_group"):
            await process.stop_process_group(outside)
        self.assertEqual(await outside.wait(), 0)
        child = await self.spawn(script("import time; time.sleep(8)"))
        for invalid in (-1, 0.1, True, None, float("nan"), 2**31):
            with self.assertRaises(ValueError):
                await process.stop_process_group(child, invalid)
        self.assertIsNone(child.returncode)

    async def test_concurrent_stop_once_and_no_signals_to_reused_pid(self):
        child = await self.spawn(script("import time; time.sleep(8)"))
        await asyncio.gather(process.stop_process_group(child), process.stop_process_group(child))
        await process.stop_process_group(child)
        self.assertIsNotNone(child.returncode)
        if os.name == "posix":
            self.assertEqual(child.returncode, -signal.SIGTERM)
            exited = await self.spawn(script("pass"))
            await exited.wait()
            with patch.object(os, "kill"), patch.object(os, "killpg") as kill_group:
                await process.stop_process_group(exited)
                kill_group.assert_not_called()

    @unittest.skipUnless(os.name == "posix", "Requires POSIX process groups")
    async def test_escalates_after_grace_and_reaps_inherited_pipe(self):
        stubborn = (
            "import signal,time; signal.signal(signal.SIGTERM,lambda *_: print('term',flush=True)); "
            "print('ready',flush=True); time.sleep(8)"
        )
        for leader in (True, False):
            with self.subTest(leader=leader):
                code = stubborn if leader else (
                    "import sys,subprocess; subprocess.Popen([sys.executable,'-c'," + repr(stubborn) + "])"
                )
                child = await self.spawn(script(code))
                self.assertEqual(await asyncio.wait_for(child.stdout.readline(), 3), b"ready\n")
                if not leader:
                    self.assertEqual(await asyncio.wait_for(process.wait_for_exit(child), 2), 0)
                    self.assertFalse(child.stdout.at_eof())
                await asyncio.wait_for(process.stop_process_group(child, 150), 2)
                self.assertEqual(await asyncio.wait_for(child.stdout.read(), 2), b"term\n")
                self.assertEqual(child.returncode, -signal.SIGKILL if leader else 0)


class Liveness(unittest.TestCase):
    def test_opaque_start_tokens_and_legacy_ticks(self):
        linux = "linux:boot:9007199254740993"
        self.assertEqual(process.parse_process_start_fingerprint(linux),
                         {"platform": "linux", "bootId": "boot", "ticks": "9007199254740993"})
        compare = process.compare_process_start_fingerprints
        self.assertTrue(compare(linux, "linux:boot:009007199254740993"))
        self.assertFalse(compare(linux, "linux:boot:9007199254740992"))
        self.assertFalse(compare(linux, "linux:old:9007199254740993"))
        self.assertIsNone(compare("9876", "linux:boot:09876"))
        self.assertIsNone(compare("linux:9876", "9876"))
        self.assertFalse(compare("9875", "linux:9876"))
        darwin = "darwin-utc:Mon Jan  1 12:00:00 2024"
        self.assertTrue(compare(darwin, darwin))
        self.assertFalse(compare(darwin, darwin.replace("12:", "13:")))
        self.assertIsNone(compare(darwin, linux))
        for bad in ("", "linux::1", "linux:bad boot:2", "linux:0:1:2", "12.5", "unknown",
                    darwin.replace("Mon", "Tue"), darwin.replace("Jan  1", "Feb 31")):
            self.assertIsNone(process.parse_process_start_fingerprint(bad))
            self.assertIsNone(compare(bad, bad))

    def test_reserved_and_overflowing_pid_never_signalled(self):
        with patch.object(os, "kill") as kill:
            for pid in (0, 1, -2, 2**31, 5.0, True, float("nan")):
                self.assertIsNone(process.capture_process_start_time(pid))
                self.assertIsNone(process.probe_process_alive(pid, "x"))
                self.assertEqual(process.inspect_process_liveness(pid, "x"), {"status": "unknown"})
            self.assertIsNone(process.probe_process_alive(2, ""))
            kill.assert_not_called()

    def test_live_observation_and_exact_probe(self):
        pid = os.getpid()
        saved = process.capture_process_start_time(pid)
        if saved:
            self.assertEqual(process.inspect_process_liveness(pid, saved), {"status": "alive", "observedStartedAt": saved})
            self.assertTrue(process.probe_process_alive(pid, saved))
            self.assertFalse(process.probe_process_alive(pid, "stale"))
        else:
            self.assertIn(process.inspect_process_liveness(pid, "x")["status"], ("unknown", "permission_denied"))
            self.assertIsNone(process.probe_process_alive(pid, "x"))

    def test_linux_comm_reuse_uncertainty_and_zombies(self):
        stat = "123 (name ) with spaces) S " + "0 " * 18 + "9876 20"
        token = "linux:boot:9876"
        with patch.object(sys, "platform", "linux"), patch.object(process, "_signal_zero", return_value="present"), \
                patch.object(Path, "read_text", side_effect=lambda **kw: "boot\n" if kw["encoding"] == "ascii" else stat):
            self.assertEqual(process.capture_process_start_time(123), token)
            self.assertEqual(process.inspect_process_liveness(123, "linux:old:9876"),
                             {"status": "reused_pid", "observedStartedAt": token})
            self.assertEqual(process.inspect_process_liveness(123, "9876"),
                             {"status": "unknown", "observedStartedAt": token})
            self.assertFalse(process.probe_process_alive(123, "9876"))
            for marker, status in (("Z", "zombie"), ("X", "exited")):
                with patch.object(Path, "read_text", return_value=stat.replace(") S", ") " + marker)):
                    self.assertEqual(process.inspect_process_liveness(123, token), {"status": status})
                    self.assertFalse(process.probe_process_alive(123, token))

    def test_darwin_ps_is_locale_independent_and_metadata_loss_is_not_exit(self):
        date = "Mon Jan  1 12:00:00 2024"
        with patch.object(sys, "platform", "darwin"), patch.object(process, "_signal_zero") as probe, \
                patch.object(process.subprocess, "check_output") as ps:
            probe.return_value = "permission_denied"
            ps.return_value = " S+  " + date + "\n"
            self.assertEqual(process.capture_process_start_time(123), "darwin-utc:" + date)
            self.assertEqual(ps.call_args.kwargs["env"], {"LC_ALL": "C", "TZ": "UTC"})
            ps.return_value = "Z " + date
            self.assertEqual(process.inspect_process_liveness(123, "token"), {"status": "zombie"})
            ps.side_effect = FileNotFoundError
            self.assertEqual(process.inspect_process_liveness(123, "token"), {"status": "permission_denied"})
            probe.return_value = "present"
            self.assertEqual(process.inspect_process_liveness(123, "token"), {"status": "unknown"})
            probe.side_effect = ["present", "exited"]
            self.assertEqual(process.inspect_process_liveness(123, "token"), {"status": "exited"})


class StateFiles(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.path = Path(temp.name) / "state"

    async def test_initial_missing_then_create_and_atomic_replace(self):
        self.assertTrue(await process.watch_state_file(self.path, lambda value: value is None, timeout_ms=0))
        self.path.write_text("before")
        ready = asyncio.create_task(process.watch_state_file(self.path, lambda value: value == "ready", timeout_ms=5000))
        await asyncio.sleep(0)
        for value in ("pending", "ready"):
            new = self.path.with_name("next")
            new.write_text(value)
            new.replace(self.path)
            await asyncio.sleep(0.01)
        self.assertTrue(await asyncio.wait_for(ready, 1))

    async def test_moving_file_out_of_watched_directory_wakes_waiter(self):
        self.path.write_text("pending")
        destination = self.path.parent / "archive"
        destination.mkdir()
        waiting = asyncio.create_task(process.watch_state_file(self.path, lambda value: value is None, timeout_ms=5000))
        await asyncio.sleep(0)
        self.path.replace(destination / self.path.name)
        self.assertTrue(await asyncio.wait_for(waiting, 1))

    async def test_setup_exhausting_deadline_still_takes_a_final_snapshot(self):
        @contextmanager
        def slow_arm(path, changed):
            time.sleep(0.02)
            yield

        snapshots = []

        def matches(contents):
            snapshots.append(contents)
            if contents is None:
                self.path.write_text("ready")
            return contents == "ready"

        with patch.object(process, "_state_changes", slow_arm):
            self.assertTrue(await process.watch_state_file(self.path, matches, timeout_ms=10))
        self.assertEqual(snapshots, [None, "ready"])

    async def test_cancel_timeout_final_snapshot_and_errors(self):
        seen = []
        self.assertFalse(await process.watch_state_file(self.path / "missing", seen.append, timeout_ms=10))
        self.assertEqual(seen, [None, None])
        with self.assertRaises(IsADirectoryError):
            await process.watch_state_file(self.path.parent, bool)
        with self.assertRaises(ValueError):
            await process.watch_state_file(self.path, bool, timeout_ms=-1)
        stop = asyncio.Event()
        task = asyncio.create_task(process.watch_state_file(self.path, bool, signal=stop))
        await asyncio.sleep(0)
        stop.set()
        with self.assertRaises(asyncio.CancelledError):
            await asyncio.wait_for(task, 1)
        with self.assertRaises(asyncio.CancelledError):
            await process.watch_state_file(self.path, lambda value: True, signal=stop)
