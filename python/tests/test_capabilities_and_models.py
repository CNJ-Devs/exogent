import asyncio
import json
import os
import shlex
import signal
import stat
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from exogent import (
    UnsupportedCapabilityError, clear_cli_help_cache, create_isolated_sign_in_spec,
    create_oneshot_session, create_session, get_builtin_adapter, list_models,
    probe_cli_help_async, probe_cli_help_outcome_async, probe_cli_help_outcome_sync,
    probe_cli_help_sync, resolve_executable_path, strip_ansi, strip_zero_width,
)
from exogent.adapters import (
    TurnOutput, claude_stream_args, parse_antigravity_models, parse_cursor_models, parse_opencode_models,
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

GROK_UNIFIED_HELP = """
Grok Build TUI

Usage: grok [OPTIONS] [PROMPT]... [COMMAND]

Options:
      --always-approve
          Auto-approve all tool executions
      --cwd <CWD>
          Working directory
      --include-partial-messages
          Emit incremental text and thinking deltas alongside whole messages
      --json-schema <SCHEMA>
          JSON Schema for structured output
  -m, --model <MODEL>
          Model ID to use
      --output-format <OUTPUT_FORMAT>
          Output format for headless mode [default: plain] [possible values: plain, json, streaming-json, streaming-messages-json, stream-json]
  -p, --single [<PROMPT>]
          Single-turn prompt. Prints the response to stdout and exits
      --permission-mode <MODE>
          Permission mode [possible values: default, acceptEdits, auto, dontAsk, bypassPermissions, plan]
  -r, --resume [<SESSION_ID_OR_TITLE>]
          Resume a session by ID or title, or the most recent if omitted
      --reasoning-effort <EFFORT>
          Reasoning effort for reasoning models [aliases: --effort]
      --sandbox <PROFILE>
          Sandbox profile for filesystem and network access, or `enabled` / `disabled` [env: GROK_SANDBOX=]
"""

GROK_UNIFIED_NO_AUTO_HELP = """
Usage: grok [OPTIONS] [PROMPT]...

Options:
      --cwd <CWD>
          Working directory
      --output-format <OUTPUT_FORMAT>
          Output format [possible values: plain, json, stream-json]
      --permission-mode <MODE>
          Permission mode [default: default] [possible values: default, acceptEdits, dontAsk, bypassPermissions, plan]
      --sandbox <PROFILE>
          Sandbox profile
"""

GROK_UNIFIED_CHOICES_FALLBACK_HELP = """
Options:
  --output-format <format>   Output format
  --permission-mode <mode>   Permission mode (choices: "auto", "plan", "bypassPermissions")
  --workspace <path>         Workspace directory
  --effort <level>           Reasoning effort (choices: "low", "high")
  --sandbox <mode>           Sandbox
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


def _pid_alive(pid: int) -> bool:
    try:
        os.kill(pid, 0)
        return True
    except ProcessLookupError:
        return False
    except PermissionError:
        return True


async def _wait_for_file(path: Path, timeout: float = 4.0) -> bool:
    loop = asyncio.get_running_loop()
    deadline = loop.time() + timeout
    while loop.time() < deadline:
        if path.exists():
            return True
        await asyncio.sleep(0.015)
    return path.exists()


async def _wait_until_dead(pid: int, timeout: float = 4.0) -> bool:
    loop = asyncio.get_running_loop()
    deadline = loop.time() + timeout
    while loop.time() < deadline:
        if not _pid_alive(pid):
            return True
        await asyncio.sleep(0.02)
    return not _pid_alive(pid)


class AsyncProbeTests(unittest.IsolatedAsyncioTestCase):
    def tearDown(self):
        clear_cli_help_cache()

    async def test_async_help_probe_shares_cache_and_does_not_block_event_loop(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp).resolve()
            script = root / "slow-help.py"
            counter = root / "count"
            script.write_text(
                f"import pathlib, sys, time\n"
                f"pathlib.Path({str(counter)!r}).open('a').write('x')\n"
                f"time.sleep(0.15)\n"
                f"sys.stdout.write('async-help\\n')\n"
                f"sys.stderr.write('\\x1b[33m' + ' '.join(sys.argv[1:]) + '\\x1b[0m')\n"
                f"sys.exit(1)\n",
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
                first = await probe_cli_help_async(sys.executable, ["--help"], command_args=[str(script)])
            finally:
                stop_ticks.set()
                await tick_task

            self.assertEqual(first, {"commandPath": os.path.realpath(sys.executable), "text": "async-help\n\n--help"})
            self.assertGreaterEqual(ticks, 5)
            self.assertEqual(counter.read_text(), "x")

            # Sync siblings share the positive cache populated by probe_cli_help_async.
            self.assertEqual(probe_cli_help_sync(sys.executable, ["--help"], command_args=[str(script)]), first)
            self.assertEqual(
                probe_cli_help_outcome_sync(sys.executable, ["--help"], command_args=[str(script)]),
                {"status": "ok", **first},
            )
            self.assertEqual(counter.read_text(), "x")

    async def test_abort_signal_and_task_cancellation_reap_process_group_without_negative_caching(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp).resolve()
            pre_marker = root / "pre-ran"
            pre_script = root / "pre.py"
            pre_script.write_text(
                f"import pathlib\npathlib.Path({str(pre_marker)!r}).write_text('1')\nprint('Usage: ok')\n",
                encoding="utf-8",
            )
            pre_signal = asyncio.Event()
            pre_signal.set()
            self.assertEqual(
                await probe_cli_help_outcome_async(
                    sys.executable, ["--help"], command_args=[str(pre_script)], signal=pre_signal,
                ),
                {"status": "aborted"},
            )
            self.assertIsNone(
                await probe_cli_help_async(
                    sys.executable, ["--help"], command_args=[str(pre_script)], signal=pre_signal,
                ),
            )
            self.assertFalse(pre_marker.exists())
            ok = await probe_cli_help_outcome_async(sys.executable, ["--help"], command_args=[str(pre_script)])
            self.assertEqual(ok["status"], "ok")

            # Mid-flight signal.set() reaps leader + (on POSIX) a stubborn SIGTERM-ignoring grandchild.
            pid_file = root / "hang-pids.json"
            ok_flag = root / "ok-now"
            hang_script = root / "hang.py"
            hang_script.write_text(
                f"import json, os, pathlib, subprocess, sys, time\n"
                f"if pathlib.Path({str(ok_flag)!r}).exists():\n"
                f"    print('Usage: recovered')\n"
                f"    sys.exit(0)\n"
                f"gc_pid = None\n"
                f"if os.name != 'nt':\n"
                f"    gc = subprocess.Popen([sys.executable, '-c', 'import signal, time; signal.signal(signal.SIGTERM, signal.SIG_IGN); time.sleep(60)'])\n"
                f"    gc_pid = gc.pid\n"
                f"tmp = {str(pid_file)!r} + '.tmp'\n"
                f"with open(tmp, 'w') as f: json.dump({{'pid': os.getpid(), 'grandchildPid': gc_pid}}, f)\n"
                f"os.replace(tmp, {str(pid_file)!r})\n"
                f"time.sleep(60)\n",
                encoding="utf-8",
            )
            recorded_gc = None
            try:
                mid_signal = asyncio.Event()
                in_flight = asyncio.create_task(probe_cli_help_outcome_async(
                    sys.executable, ["--help"], command_args=[str(hang_script)], timeout_ms=5000, signal=mid_signal,
                ))
                self.assertTrue(await _wait_for_file(pid_file))
                pids = json.loads(pid_file.read_text(encoding="utf-8"))
                recorded_gc = pids["grandchildPid"]
                mid_signal.set()
                self.assertEqual(await in_flight, {"status": "aborted"})
                self.assertTrue(await _wait_until_dead(pids["pid"]))
                if os.name != "nt" and pids["grandchildPid"] is not None:
                    self.assertTrue(await _wait_until_dead(pids["grandchildPid"]))
            finally:
                if recorded_gc is not None and _pid_alive(recorded_gc):
                    try:
                        os.kill(recorded_gc, getattr(signal, "SIGKILL", 9))
                    except OSError:
                        pass

            # Outer task cancellation also reaps process group and never negative-caches.
            pid_file.unlink()
            recorded_gc2 = None
            try:
                cancel_task = asyncio.create_task(probe_cli_help_outcome_async(
                    sys.executable, ["--help"], command_args=[str(hang_script)], timeout_ms=5000,
                ))
                self.assertTrue(await _wait_for_file(pid_file))
                pids2 = json.loads(pid_file.read_text(encoding="utf-8"))
                recorded_gc2 = pids2["grandchildPid"]
                cancel_task.cancel()
                with self.assertRaises(asyncio.CancelledError):
                    await cancel_task
                self.assertTrue(await _wait_until_dead(pids2["pid"]))
                if os.name != "nt" and pids2["grandchildPid"] is not None:
                    self.assertTrue(await _wait_until_dead(pids2["grandchildPid"]))
            finally:
                if recorded_gc2 is not None and _pid_alive(recorded_gc2):
                    try:
                        os.kill(recorded_gc2, getattr(signal, "SIGKILL", 9))
                    except OSError:
                        pass

            ok_flag.write_text("1", encoding="utf-8")
            recovered = await probe_cli_help_outcome_async(
                sys.executable, ["--help"], command_args=[str(hang_script)], timeout_ms=3000,
            )
            self.assertEqual(recovered["status"], "ok")
            self.assertIn("Usage: recovered", recovered["text"])

    async def test_in_flight_deduplication_isolates_caller_abort(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp).resolve()
            counter = root / "dedup-count"
            started = root / "dedup-started"
            script = root / "dedup.py"
            script.write_text(
                f"import pathlib, time\n"
                f"pathlib.Path({str(counter)!r}).open('a').write('x')\n"
                f"pathlib.Path({str(started)!r}).write_text('1')\n"
                f"time.sleep(0.14)\n"
                f"print('Usage: deduplicated')\n",
                encoding="utf-8",
            )
            signal_a = asyncio.Event()
            task_a = asyncio.create_task(probe_cli_help_outcome_async(
                sys.executable, ["--help"], command_args=[str(script)], timeout_ms=3000, signal=signal_a,
            ))
            task_b = asyncio.create_task(probe_cli_help_outcome_async(
                sys.executable, ["--help"], command_args=[str(script)], timeout_ms=3000,
            ))
            self.assertTrue(await _wait_for_file(started))
            signal_a.set()
            outcome_a, outcome_b = await asyncio.gather(task_a, task_b)
            self.assertEqual(outcome_a, {"status": "aborted"})
            self.assertEqual(outcome_b["status"], "ok")
            self.assertIn("Usage: deduplicated", outcome_b["text"])
            self.assertEqual(counter.read_text(), "x")

    async def test_bounded_failure_backoff_expiry_and_cache_reset(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp).resolve()
            clock = [1_000_000.0]

            with patch("exogent._probe._now_ms", side_effect=lambda: clock[0]):
                timeout_counter = root / "timeout-count"
                timeout_fix = root / "timeout-fix"
                if os.name == "posix":
                    timeout_sh = root / "timeout.sh"
                    timeout_sh.write_text(
                        f"printf x >> {shlex.quote(str(timeout_counter))}\n"
                        f"if [ -f {shlex.quote(str(timeout_fix))} ]; then\n"
                        f"  printf 'Usage: recovered\\n'\n"
                        f"  exit 0\n"
                        f"fi\n"
                        f"sleep 60\n",
                        encoding="utf-8",
                    )
                    timeout_cmd, timeout_args, probe_timeout_ms = "/bin/sh", [str(timeout_sh)], 300
                else:
                    timeout_script = root / "timeout.py"
                    timeout_script.write_text(
                        f"import pathlib, sys, time\n"
                        f"pathlib.Path({str(timeout_counter)!r}).open('a').write('x')\n"
                        f"if pathlib.Path({str(timeout_fix)!r}).exists():\n"
                        f"    print('Usage: recovered')\n"
                        f"    sys.exit(0)\n"
                        f"time.sleep(60)\n",
                        encoding="utf-8",
                    )
                    timeout_cmd, timeout_args, probe_timeout_ms = sys.executable, [str(timeout_script)], 500
                self.assertEqual(
                    await probe_cli_help_outcome_async(
                        timeout_cmd, ["--help"], command_args=timeout_args, timeout_ms=probe_timeout_ms,
                    ),
                    {"status": "timed_out"},
                )
                self.assertEqual(timeout_counter.read_text(), "x")

                timeout_fix.write_text("1", encoding="utf-8")
                clock[0] += 10_000.0
                self.assertEqual(
                    await probe_cli_help_outcome_async(
                        timeout_cmd, ["--help"], command_args=timeout_args, timeout_ms=probe_timeout_ms,
                    ),
                    {"status": "timed_out"},
                )
                self.assertEqual(timeout_counter.read_text(), "x")

                clock[0] += 21_000.0
                ok = await probe_cli_help_outcome_async(
                    timeout_cmd, ["--help"], command_args=timeout_args, timeout_ms=3000,
                )
                self.assertEqual(ok["status"], "ok")
                self.assertIn("Usage: recovered", ok["text"])
                self.assertEqual(timeout_counter.read_text(), "xx")

                fail_counter = root / "fail-count"
                fail_script = root / "fail.py"
                fail_script.write_text(
                    f"import pathlib, sys\n"
                    f"pathlib.Path({str(fail_counter)!r}).open('a').write('x')\n"
                    f"sys.stderr.write('Error: ENOSPC: no space left on device\\n')\n"
                    f"sys.exit(1)\n",
                    encoding="utf-8",
                )
                first_fail = await probe_cli_help_outcome_async(
                    sys.executable, ["--help"], command_args=[str(fail_script)], cache_non_zero=False,
                )
                self.assertEqual(first_fail["status"], "failed")
                second_fail = await probe_cli_help_outcome_async(
                    sys.executable, ["--help"], command_args=[str(fail_script)], cache_non_zero=False,
                )
                self.assertEqual(second_fail["status"], "failed")
                self.assertEqual(fail_counter.read_text(), "x")

                # failure_backoff_ms=0 bypasses negative cache.
                bypass_fail = await probe_cli_help_outcome_async(
                    sys.executable, ["--help"], command_args=[str(fail_script)],
                    cache_non_zero=False, failure_backoff_ms=0,
                )
                self.assertEqual(bypass_fail["status"], "failed")
                self.assertEqual(fail_counter.read_text(), "xx")

                # clear_cli_help_cache() resets negative cache too.
                clear_cli_help_cache()
                third_fail = await probe_cli_help_outcome_async(
                    sys.executable, ["--help"], command_args=[str(fail_script)], cache_non_zero=False,
                )
                self.assertEqual(third_fail["status"], "failed")
                self.assertEqual(fail_counter.read_text(), "xxx")

                # Spawn error on broken executable backs off and invalidates when binary is replaced.
                if os.name == "posix":
                    broken_bin = root / "broken-bin"
                    broken_bin.write_text("#!/nonexistent-exogent-interpreter-xyz\n", encoding="utf-8")
                    broken_bin.chmod(stat.S_IRWXU)
                    self.assertEqual(
                        await probe_cli_help_outcome_async(str(broken_bin), ["--help"]),
                        {"status": "unavailable"},
                    )
                    self.assertEqual(
                        await probe_cli_help_outcome_async(str(broken_bin), ["--help"]),
                        {"status": "unavailable"},
                    )
                    broken_bin.write_text("#!/bin/sh\necho 'Usage: fixed-bin'\n", encoding="utf-8")
                    broken_bin.chmod(stat.S_IRWXU)
                    st = broken_bin.stat()
                    os.utime(broken_bin, ns=(st.st_atime_ns, st.st_mtime_ns + 5_000_000_000))
                    fixed = await probe_cli_help_outcome_async(str(broken_bin), ["--help"])
                    self.assertEqual(fixed["status"], "ok")
                    self.assertIn("Usage: fixed-bin", fixed["text"])

    async def test_policy_isolation_context_isolation_signal_parity_budgets_and_high_output_teardown(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp).resolve()

            # 1. P1-1: Permissive non-usage non-zero output never poisons strict callers (concurrent & sequential).
            policy_counter = root / "policy-count"
            enospc_script = root / "enospc.py"
            enospc_script.write_text(
                f"import pathlib, sys, time\n"
                f"pathlib.Path({str(policy_counter)!r}).open('a').write('x')\n"
                f"time.sleep(0.06)\n"
                f"sys.stderr.write('Error: ENOSPC: no space left on device\\n')\n"
                f"sys.exit(1)\n",
                encoding="utf-8",
            )
            conc_perm, conc_strict = await asyncio.gather(
                probe_cli_help_outcome_async(
                    sys.executable, ["--help"], command_args=[str(enospc_script)], cache_non_zero=True,
                ),
                probe_cli_help_outcome_async(
                    sys.executable, ["--help"], command_args=[str(enospc_script)], cache_non_zero=False,
                ),
            )
            self.assertEqual(conc_perm["status"], "ok")
            self.assertEqual(conc_strict, {"status": "failed", "text": "Error: ENOSPC: no space left on device\n"})
            self.assertEqual(policy_counter.read_text(), "x")

            # Subsequent strict call with backoff disabled must still return failed, never poisoned ok.
            self.assertEqual(
                await probe_cli_help_outcome_async(
                    sys.executable, ["--help"], command_args=[str(enospc_script)],
                    cache_non_zero=False, failure_backoff_ms=0,
                ),
                {"status": "failed", "text": "Error: ENOSPC: no space left on device\n"},
            )
            self.assertEqual(policy_counter.read_text(), "xx")

            # Sequential permissive -> strict (both async and sync).
            clear_cli_help_cache()
            policy_counter.write_text("", encoding="utf-8")
            self.assertEqual(
                (await probe_cli_help_outcome_async(
                    sys.executable, ["--help"], command_args=[str(enospc_script)], cache_non_zero=True,
                ))["status"],
                "ok",
            )
            self.assertEqual(
                (await probe_cli_help_outcome_async(
                    sys.executable, ["--help"], command_args=[str(enospc_script)], cache_non_zero=False,
                ))["status"],
                "failed",
            )
            self.assertEqual(
                probe_cli_help_outcome_sync(
                    sys.executable, ["--help"], command_args=[str(enospc_script)], cache_non_zero=False,
                )["status"],
                "failed",
            )

            # 2. P1-2: Distinct cwd and env never collide in-flight or in cache, and nonexistent cwd fails on warm cache.
            dir_a = root / "dir-a"
            dir_b = root / "dir-b"
            dir_a.mkdir()
            dir_b.mkdir()
            ctx_script = root / "ctx.py"
            ctx_script.write_text(
                "import os, sys, time\n"
                "time.sleep(0.08)\n"
                "sys.stdout.write('cwd=' + os.getcwd() + '|tag=' + os.environ.get('EXOGENT_TAG', ''))\n",
                encoding="utf-8",
            )
            res_a, res_b = await asyncio.gather(
                probe_cli_help_outcome_async(sys.executable, ["--help"], command_args=[str(ctx_script)], cwd=str(dir_a)),
                probe_cli_help_outcome_async(sys.executable, ["--help"], command_args=[str(ctx_script)], cwd=str(dir_b)),
            )
            self.assertEqual(res_a["text"], f"cwd={dir_a}|tag=")
            self.assertEqual(res_b["text"], f"cwd={dir_b}|tag=")

            env_a = {**os.environ, "EXOGENT_TAG": "alpha"}
            env_b = {**os.environ, "EXOGENT_TAG": "beta"}
            eres_a, eres_b = await asyncio.gather(
                probe_cli_help_outcome_async(
                    sys.executable, ["--help"], command_args=[str(ctx_script)], cwd=str(dir_a), env=env_a,
                ),
                probe_cli_help_outcome_async(
                    sys.executable, ["--help"], command_args=[str(ctx_script)], cwd=str(dir_a), env=env_b,
                ),
            )
            self.assertEqual(eres_a["text"], f"cwd={dir_a}|tag=alpha")
            self.assertEqual(eres_b["text"], f"cwd={dir_a}|tag=beta")

            # Nonexistent, overlong, or NUL-containing cwd fails closed even after positive cache is warm.
            for bad_cwd in (str(root / "does-not-exist"), str(root / ("a" * 300)), "bad\0dir"):
                self.assertEqual(
                    await probe_cli_help_outcome_async(
                        sys.executable, ["--help"], command_args=[str(ctx_script)], cwd=bad_cwd,
                    ),
                    {"status": "unavailable"},
                )
                self.assertEqual(
                    probe_cli_help_outcome_sync(
                        sys.executable, ["--help"], command_args=[str(ctx_script)], cwd=bad_cwd,
                    ),
                    {"status": "unavailable"},
                )

            # 3. P1-3: Preserve exact base synchronous signal-exit semantics while async maps signal exit to unavailable
            # and never reuses a warm synchronous signal-terminated positive entry.
            if os.name == "posix":
                sig_empty = root / "sig-empty.py"
                sig_empty.write_text("import os, signal; os.kill(os.getpid(), signal.SIGTERM)\n", encoding="utf-8")
                self.assertEqual(
                    probe_cli_help_outcome_sync(sys.executable, ["--help"], command_args=[str(sig_empty)]),
                    {"status": "empty_failure"},
                )
                self.assertEqual(
                    await probe_cli_help_outcome_async(sys.executable, ["--help"], command_args=[str(sig_empty)]),
                    {"status": "unavailable"},
                )

                sig_nonempty = root / "sig-nonempty.py"
                sig_nonempty.write_text(
                    "import os, signal, sys; sys.stderr.write('boom\\n'); sys.stderr.flush(); os.kill(os.getpid(), signal.SIGTERM)\n",
                    encoding="utf-8",
                )
                self.assertEqual(
                    probe_cli_help_outcome_sync(
                        sys.executable, ["--help"], command_args=[str(sig_nonempty)], cache_non_zero=False,
                    ),
                    {"status": "failed", "text": "boom\n"},
                )
                self.assertEqual(
                    probe_cli_help_outcome_sync(
                        sys.executable, ["--help"], command_args=[str(sig_nonempty)], cache_non_zero=True,
                    )["status"],
                    "ok",
                )
                # Without clearing cache, warm async must NOT reuse the synchronous signal-terminated positive entry.
                self.assertEqual(
                    await probe_cli_help_outcome_async(sys.executable, ["--help"], command_args=[str(sig_nonempty)]),
                    {"status": "unavailable"},
                )

                sig_usage = root / "sig-usage.py"
                sig_usage.write_text(
                    "import os, signal, sys; sys.stderr.write('unknown option --foo\\n'); sys.stderr.flush(); os.kill(os.getpid(), signal.SIGTERM)\n",
                    encoding="utf-8",
                )
                # Sync caches usage-like signal output as ok for sync callers, while warm strict/permissive async still returns unavailable.
                self.assertEqual(
                    probe_cli_help_outcome_sync(
                        sys.executable, ["--help"], command_args=[str(sig_usage)], cache_non_zero=False,
                    )["status"],
                    "ok",
                )
                self.assertEqual(
                    await probe_cli_help_outcome_async(
                        sys.executable, ["--help"], command_args=[str(sig_usage)], cache_non_zero=False,
                    ),
                    {"status": "unavailable"},
                )
                self.assertEqual(
                    await probe_cli_help_outcome_async(
                        sys.executable, ["--help"], command_args=[str(sig_usage)], cache_non_zero=True,
                    ),
                    {"status": "unavailable"},
                )
                # Warm sync still hits its cached ok entry.
                self.assertEqual(
                    probe_cli_help_outcome_sync(
                        sys.executable, ["--help"], command_args=[str(sig_usage)], cache_non_zero=False,
                    )["status"],
                    "ok",
                )

            # 4. P2-1: Shorter timeout backoff does not suppress a larger timeout budget, and stale completions cannot overwrite newer attempts.
            if os.name == "posix":
                slow_sh = root / "slow-400.sh"
                slow_sh.write_text("sleep 0.4\nprintf 'Usage: finished-400ms\\n'\n", encoding="utf-8")
                slow_cmd, slow_args, short_budget = "/bin/sh", [str(slow_sh)], 150
            else:
                slow_py = root / "slow-400.py"
                slow_py.write_text("import time; time.sleep(0.5); print('Usage: finished-400ms')\n", encoding="utf-8")
                slow_cmd, slow_args, short_budget = sys.executable, [str(slow_py)], 150

            self.assertEqual(
                await probe_cli_help_outcome_async(slow_cmd, ["--help"], command_args=slow_args, timeout_ms=short_budget),
                {"status": "timed_out"},
            )
            self.assertEqual(
                await probe_cli_help_outcome_async(slow_cmd, ["--help"], command_args=slow_args, timeout_ms=short_budget),
                {"status": "timed_out"},
            )
            longer = await probe_cli_help_outcome_async(slow_cmd, ["--help"], command_args=slow_args, timeout_ms=3000)
            self.assertEqual(longer["status"], "ok")
            self.assertIn("Usage: finished-400ms", longer["text"])

            if os.name == "posix":
                from exogent import _probe as probe_mod
                race_fast = root / "race-fast"
                attempt2_started = root / "attempt2-started"
                allow_finish = root / "allow-finish"
                race_sh = root / "race.sh"
                race_sh.write_text(
                    f"if [ -f {shlex.quote(str(race_fast))} ]; then\n"
                    f"  printf 1 > {shlex.quote(str(attempt2_started))}\n"
                    f"  while [ ! -f {shlex.quote(str(allow_finish))} ]; do sleep 0.02; done\n"
                    f"  printf 'Usage: attempt-2-ok\\n'\n"
                    f"else\n"
                    f"  sleep 60\n"
                    f"fi\n",
                    encoding="utf-8",
                )
                reap_entered = asyncio.Event()
                release_reap = asyncio.Event()
                real_stop = probe_mod.stop_process_group
                stop_calls = [0]

                async def gated_stop(child, *args, **kwargs):
                    await real_stop(child, *args, **kwargs)
                    stop_calls[0] += 1
                    if stop_calls[0] == 1:
                        reap_entered.set()
                        await release_reap.wait()

                with patch.object(probe_mod, "stop_process_group", side_effect=gated_stop):
                    attempt1 = asyncio.create_task(probe_cli_help_outcome_async(
                        "/bin/sh", ["--help"], command_args=[str(race_sh)], timeout_ms=250,
                    ))
                    await asyncio.wait_for(reap_entered.wait(), timeout=4.0)
                    race_fast.write_text("1", encoding="utf-8")
                    attempt2 = asyncio.create_task(probe_cli_help_outcome_async(
                        "/bin/sh", ["--help"], command_args=[str(race_sh)], timeout_ms=5000,
                    ))
                    self.assertTrue(await _wait_for_file(attempt2_started))
                    release_reap.set()
                    self.assertEqual(await attempt1, {"status": "timed_out"})
                    # Use a third caller whose budget is <= attempt1's 250ms timeout so budget-aware bypass CANNOT mask a broken generation guard.
                    attempt3 = asyncio.create_task(probe_cli_help_outcome_async(
                        "/bin/sh", ["--help"], command_args=[str(race_sh)], timeout_ms=250,
                    ))
                    allow_finish.write_text("1", encoding="utf-8")
                    res2, res3 = await asyncio.gather(attempt2, attempt3)
                    self.assertEqual(res2["status"], "ok")
                    self.assertEqual(res3["status"], "ok")

            # 5. P2-3: High-output SIGTERM-ignoring writer keeps draining during termination with zero backlog and closed transport.
            if os.name == "posix":
                from exogent import _probe as probe_mod
                flood_started = root / "flood-started"
                flood_script = root / "flood.py"
                flood_script.write_text(
                    f"import pathlib, signal, sys\n"
                    f"signal.signal(signal.SIGTERM, signal.SIG_IGN)\n"
                    f"pathlib.Path({str(flood_started)!r}).write_text('1')\n"
                    f"chunk = b'x' * 65536\n"
                    f"while True:\n"
                    f"    sys.stdout.buffer.write(chunk)\n"
                    f"    sys.stdout.buffer.flush()\n",
                    encoding="utf-8",
                )
                captured_children = []
                real_spawn = probe_mod.spawn_process_group

                async def capture_spawn(*args, **kwargs):
                    child = await real_spawn(*args, **kwargs)
                    captured_children.append(child)
                    return child

                with patch.object(probe_mod, "spawn_process_group", side_effect=capture_spawn):
                    abort_ev = asyncio.Event()
                    flood_task = asyncio.create_task(probe_cli_help_outcome_async(
                        sys.executable, ["--help"], command_args=[str(flood_script)], timeout_ms=5000, signal=abort_ev,
                    ))
                    self.assertTrue(await _wait_for_file(flood_started))
                    await asyncio.sleep(0.05)
                    abort_ev.set()
                    self.assertEqual(await flood_task, {"status": "aborted"})

                self.assertEqual(len(captured_children), 1)
                flood_child = captured_children[0]
                self.assertIsNotNone(flood_child.returncode)
                self.assertEqual(len(flood_child.stdout._buffer), 0)
                self.assertEqual(len(flood_child.stderr._buffer), 0)
                transport = getattr(flood_child, "_transport", None)
                if transport is not None:
                    self.assertTrue(transport.is_closing())

            # 6. In-flight clear_cli_help_cache() prevents stale completion from populating the new epoch.
            clear_counter = root / "clear-count"
            clear_started = root / "clear-started"
            clear_script = root / "clear-race.py"
            clear_script.write_text(
                f"import pathlib, time\n"
                f"pathlib.Path({str(clear_counter)!r}).open('a').write('x')\n"
                f"pathlib.Path({str(clear_started)!r}).write_text('1')\n"
                f"time.sleep(0.12)\n"
                f"print('Usage: epoch-check')\n",
                encoding="utf-8",
            )
            before_clear = asyncio.create_task(probe_cli_help_outcome_async(
                sys.executable, ["--help"], command_args=[str(clear_script)], timeout_ms=3000,
            ))
            self.assertTrue(await _wait_for_file(clear_started))
            clear_cli_help_cache()
            self.assertEqual((await before_clear)["status"], "ok")
            self.assertEqual(
                (await probe_cli_help_outcome_async(
                    sys.executable, ["--help"], command_args=[str(clear_script)], timeout_ms=3000,
                ))["status"],
                "ok",
            )
            self.assertEqual(clear_counter.read_text(), "xx")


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
            only_grok, agent_and_grok, all_three, empty = (
                root / "only-grok", root / "agent-and-grok", root / "all-three", root / "empty",
            )
            for d in (only_grok, agent_and_grok, all_three, empty):
                d.mkdir()
            for target in (
                only_grok / "grok",
                agent_and_grok / "grok", agent_and_grok / "agent",
                all_three / "grok", all_three / "agent", all_three / "cursor-agent",
            ):
                target.write_text("#!/bin/sh\necho ok\n", encoding="utf-8")
                if os.name == "posix":
                    target.chmod(stat.S_IRWXU)
            self.assertEqual(cursor.resolve_command({}, {"PATH": str(all_three)}), "cursor-agent")
            self.assertEqual(cursor.resolve_command({}, {"PATH": str(agent_and_grok)}), "agent")
            self.assertEqual(cursor.resolve_command({}, {"PATH": str(only_grok)}), "grok")
            self.assertEqual(cursor.resolve_command({}, {"PATH": str(empty)}), "cursor-agent")
            self.assertEqual(cursor.resolve_command({"command": ""}, {"PATH": str(only_grok)}), "")

    def test_cursor_unified_grok_v2_capabilities_and_invocation(self):
        cursor = get_builtin_adapter("cursor")
        ws = cursor.build_invocation(_ctx(
            sandbox="workspace-write", effort="low", model="grok-4.7", sessionId="ses-1",
            cliHelp=GROK_UNIFIED_HELP,
            profile={"extraArgs": [
                "--single", "--workspace", "/old", "--cwd", "/older", "--permission-mode", "bypassPermissions",
                "--mode", "plan", "--effort", "high", "--reasoning-effort=xhigh", "--always-approve", "--always-approve",
                "--trust", "--trust", "--include-partial-messages", "--stream-partial-output", "-m", "old", "-r", "old",
            ]},
        ))
        ws_before = ws["args"][:ws["args"].index("--")]
        self.assertEqual(ws_before[ws_before.index("--cwd") + 1], "/workspace")
        self.assertNotIn("--workspace", ws_before)
        self.assertNotIn("--single", ws_before)
        self.assertNotIn("--mode", ws_before)
        self.assertNotIn("--force", ws_before)
        self.assertNotIn("--stream-partial-output", ws_before)
        self.assertNotIn("--json-schema", ws_before)
        self.assertEqual(ws_before[ws_before.index("--permission-mode") + 1], "auto")
        self.assertEqual(ws_before[ws_before.index("--sandbox") + 1], "enabled")
        self.assertEqual(ws_before[ws_before.index("--reasoning-effort") + 1], "low")
        self.assertEqual([a for a in ws_before if a == "--effort" or a.startswith("--effort=")], [])
        self.assertEqual([a for a in ws_before if a == "--include-partial-messages"], ["--include-partial-messages"])
        self.assertEqual([a for a in ws_before if a == "--always-approve"], ["--always-approve"])
        self.assertEqual([a for a in ws_before if a == "--trust"], ["--trust"])
        self.assertEqual(ws["args"][ws["args"].index("--"):], ["--", "fix tests"])

        json_ws = cursor.build_invocation(_ctx(
            sandbox="workspace-write", effort="medium", cliHelp=GROK_UNIFIED_HELP,
            profile={"outputFormat": "json", "extraArgs": ["--include-partial-messages", "--stream-partial-output"]},
        ))
        self.assertEqual(json_ws["args"], [
            "-p", "--output-format", "json", "--cwd", "/workspace", "--reasoning-effort", "medium",
            "--permission-mode", "auto", "--sandbox", "enabled", "--", "fix tests",
        ])

        ro = cursor.build_invocation(_ctx(
            sandbox="read-only", cliHelp=GROK_UNIFIED_HELP,
            profile={"extraArgs": ["-f", "--force", "--yolo", "--always-approve", "--permission-mode", "auto", "--", "--always-approve"]},
        ))
        self.assertEqual(ro["args"], [
            "-p", "--output-format", "stream-json", "--cwd", "/workspace",
            "--permission-mode", "plan", "--sandbox", "enabled", "--include-partial-messages",
            "--", "--always-approve", "fix tests",
        ])

        danger = cursor.build_invocation(_ctx(sandbox="danger-full-access", cliHelp=GROK_UNIFIED_NO_AUTO_HELP))
        self.assertEqual(danger["args"], [
            "-p", "--output-format", "stream-json", "--cwd", "/workspace",
            "--permission-mode", "bypassPermissions", "--sandbox", "disabled", "--", "fix tests",
        ])

        with self.assertRaisesRegex(UnsupportedCapabilityError, "does not support --permission-mode auto"):
            cursor.build_invocation(_ctx(sandbox="workspace-write", cliHelp=GROK_UNIFIED_NO_AUTO_HELP))

        fallback = cursor.build_invocation(_ctx(
            sandbox="workspace-write", effort="high", cliHelp=GROK_UNIFIED_CHOICES_FALLBACK_HELP,
        ))
        self.assertEqual(fallback["args"], [
            "-p", "--output-format", "stream-json", "--workspace", "/workspace", "--effort", "high",
            "--permission-mode", "auto", "--sandbox", "enabled", "--", "fix tests",
        ])

        self.assertFalse(cursor.capabilities["outputSchema"])
        self.assertEqual(cursor.capabilities["supportedEfforts"], [])
        caps_unified = cursor.capabilities_for({}, None, {"cliHelp": GROK_UNIFIED_HELP})
        self.assertFalse(caps_unified["outputSchema"])
        self.assertEqual(caps_unified["supportedEfforts"], ["low", "medium", "high", "xhigh"])
        self.assertEqual(
            cursor.capabilities_for({}, None, {"cliHelp": GROK_UNIFIED_CHOICES_FALLBACK_HELP})["supportedEfforts"],
            ["low", "high"],
        )
        self.assertEqual(cursor.capabilities_for({}, None, {"cliHelp": CURSOR_MODERN_HELP})["supportedEfforts"], [])
        self.assertEqual(cursor.capabilities_for({}, None, {"skipCliProbe": True})["supportedEfforts"], [])

    def test_cursor_unified_grok_stream_and_json_output_parsing(self):
        cursor = get_builtin_adapter("cursor")
        events, ids = [], []
        out = TurnOutput(cursor, "t1", events.append, ids.append)
        for rec in (
            {"type": "system", "subtype": "init", "session_id": "grok-s"},
            {"type": "user", "message": {"role": "user", "content": [{"type": "text", "text": "count"}]}},
            {"type": "thinking", "subtype": "delta", "text": "secret reasoning", "timestamp_ms": 1},
            {"type": "thinking", "subtype": "completed", "timestamp_ms": 2},
            {"type": "assistant", "message": {"role": "assistant", "content": [{"type": "text", "text": "1 "}]}, "timestamp_ms": 3},
            {"type": "assistant", "message": {"role": "assistant", "content": [{"type": "text", "text": "2"}]}, "timestamp_ms": 4},
            {"type": "assistant", "message": {"role": "assistant", "content": [{"type": "text", "text": "1 2"}]}},
            {
                "type": "result", "subtype": "success", "duration_ms": 42, "is_error": False, "result": "1 2",
                "session_id": "grok-s",
                "usage": {"inputTokens": 100, "outputTokens": 12, "cacheReadTokens": 40, "reasoningTokens": 8},
            },
        ):
            out.record(rec)
        done = out.finish(0, "")
        self.assertEqual([e["delta"] for e in events], ["1 ", "2"])
        self.assertEqual(done, {
            "type": "turn_completed", "turnId": "t1", "output": "1 2",
            "usage": {"inputTokens": 100, "cachedInputTokens": 40, "outputTokens": 12, "reasoningTokens": 8, "durationMs": 42},
        })
        self.assertIn("grok-s", ids)

        # Truncated thinking-only stream must fail closed.
        fail_out = TurnOutput(cursor, "t2", lambda _e: None, lambda _id: None)
        fail_out.record({"type": "thinking", "subtype": "delta", "text": "still thinking", "timestamp_ms": 1})
        self.assertEqual(fail_out.finish(0, "")["error"]["code"], "protocol_error")

        # Single-object --output-format json response.
        json_events, json_ids = [], []
        json_out = TurnOutput(cursor, "t3", json_events.append, json_ids.append)
        json_out.record({
            "text": "done", "stopReason": "end_turn", "sessionId": "grok-json",
            "usage": {"inputTokens": 20, "outputTokens": 5, "cacheReadTokens": 4, "reasoningTokens": 2},
        })
        self.assertEqual(json_ids, ["grok-json"])
        self.assertEqual([e["delta"] for e in json_events], ["done"])
        self.assertEqual(json_out.finish(0, ""), {
            "type": "turn_completed", "turnId": "t3", "output": "done",
            "usage": {"inputTokens": 20, "cachedInputTokens": 4, "outputTokens": 5, "reasoningTokens": 2},
        })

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
            parse_cursor_models([
                "You are logged in with cursor.com.",
                "",
                "Default model: grok-4.7",
                "",
                "\x1b[1mAvailable models:\x1b[0m",
                "  - default",
                "  \x1b[32m*\x1b[0m \x1b[1mgrok-4.7\x1b[0m (default)\u200b",
                "  - grok-4.7",
                "  - grok-4.6",
                "  - composer-2.5 (current)",
                "  * claude-opus-5-6",
                "  - Run grok login to switch accounts",
                "  - Note:",
            ]),
            [
                {"id": "default"},
                {"id": "grok-4.7", "default": True},
                {"id": "grok-4.6"},
                {"id": "composer-2.5"},
                {"id": "claude-opus-5-6", "default": True},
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
        grok_models_script = """
print("You are logged in with cursor.com.\\n\\nDefault model: grok-4.7\\n\\nAvailable models:\\n  - default\\n  * grok-4.7 (default)\\n  - claude-opus-5-6")
"""
        self.assertEqual(
            await list_models("cursor", {"command": sys.executable, "commandArgs": ["-c", grok_models_script]}),
            {
                "supported": True,
                "models": [
                    {"id": "default"},
                    {"id": "grok-4.7", "default": True},
                    {"id": "claude-opus-5-6"},
                ],
            },
        )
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
        for key in ("CURSOR_API_KEY", "GROK_BUILD_API_KEY", "XAI_API_KEY"):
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
        with patch.dict(os.environ, {"GROK_BUILD_API_KEY": "host-only", "XAI_API_KEY": "host-xai"}):
            with tempfile.TemporaryDirectory() as tmp:
                isolated = await get_builtin_adapter("cursor").check_health(
                    {"command": sys.executable, "commandArgs": ["-c", cursor_script]},
                    {"isolation": {"profileDir": str(Path(tmp).resolve() / "p"), "isolatedKeychain": True}},
                )
                self.assertEqual(isolated["status"], "needs_auth")

    async def test_cursor_unified_grok_oneshot_session_probed_efforts(self):
        script = f"""
import json, sys
args = sys.argv[1:]
if "--help" in args:
    sys.stdout.write({GROK_UNIFIED_HELP!r})
else:
    print(json.dumps({{"text": json.dumps(args), "stopReason": "end_turn", "sessionId": "grok-py-1"}}))
"""
        with tempfile.TemporaryDirectory() as tmp:
            root = str(Path(tmp).resolve())
            session = create_oneshot_session("cursor", {
                "profile": {"command": sys.executable, "commandArgs": ["-c", script]},
                "cwd": root,
                "options": {"executionMode": "oneshot", "trustProfile": "host-workspace"},
            })
            try:
                self.assertFalse(session.capabilities["outputSchema"])
                self.assertEqual(session.capabilities["supportedEfforts"], ["low", "medium", "high", "xhigh"])
                with self.assertRaises(UnsupportedCapabilityError):
                    await session.send_turn({"turnId": "bad-s", "prompt": "hi", "outputSchema": {"type": "object"}})
                with self.assertRaises(UnsupportedCapabilityError):
                    await session.send_turn({"turnId": "bad-e", "prompt": "hi", "effort": "max"})
                await session.send_turn({"turnId": "ok", "prompt": "hi", "effort": "low"})
                events = [event async for event in session]
                done = events[-1]
                self.assertEqual(done["type"], "turn_completed")
                self.assertEqual(json.loads(done["output"]), [
                    "-p", "--output-format", "stream-json", "--cwd", root, "--reasoning-effort", "low",
                    "--permission-mode", "auto", "--sandbox", "enabled", "--include-partial-messages", "--", "hi",
                ])
                self.assertEqual(session.identity, {
                    "agent": "cursor", "transport": "oneshot", "nativeSessionId": "grok-py-1",
                })
            finally:
                await session.close()

            # Under spawnTransport, host CLI probing is skipped so capabilities stay conservative.
            sandboxed = create_oneshot_session("cursor", {
                "profile": {"command": sys.executable, "commandArgs": ["-c", script]},
                "cwd": root,
                "spawnTransport": lambda spec, launch: launch(spec),
                "options": {"executionMode": "oneshot", "trustProfile": "external-sandbox"},
            })
            try:
                self.assertEqual(sandboxed.capabilities["supportedEfforts"], [])
                with self.assertRaises(UnsupportedCapabilityError):
                    await sandboxed.send_turn({"turnId": "no-probe", "prompt": "hi", "effort": "low"})
            finally:
                await sandboxed.close()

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
