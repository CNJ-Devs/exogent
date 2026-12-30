"""Async subprocess ownership and portable observations of process identity."""

from __future__ import annotations

import asyncio
import inspect
import os
import re
import select
import signal
import subprocess
import sys
from contextlib import ExitStack, contextmanager
from copy import deepcopy
from dataclasses import dataclass
from datetime import datetime
from pathlib import Path
from weakref import WeakKeyDictionary


def _valid_pid(pid):
    return type(pid) is int and 1 < pid <= 0x7FFFFFFF


def _milliseconds(value):
    if type(value) is not int or not 0 <= value <= 0x7FFFFFFF:
        raise ValueError("Invalid timeout")
    return value / 1000


def parse_process_start_fingerprint(value: str) -> dict | None:
    if not isinstance(value, str):
        return None
    match = re.fullmatch(r"(?:linux:(?:([^:\s]+):)?)?([0-9]+)", value)
    if match:
        boot, ticks = match.groups()
        result = {"platform": "linux", "ticks": ticks.lstrip("0") or "0"}
        if boot:
            result["bootId"] = boot
        return result

    match = re.fullmatch(
        r"darwin-utc:(\w{3}) (\w{3}) ( [1-9]|[12]\d|3[01]) (\d\d):(\d\d):(\d\d) (\d{4})",
        value, re.ASCII,
    )
    if match:
        weekday, month, day, hour, minute, second, year = match.groups()
        # Python's strptime uses the host locale. BSD ps runs explicitly in the C locale.
        months = "Jan Feb Mar Apr May Jun Jul Aug Sep Oct Nov Dec".split()
        try:
            date = datetime(int(year), months.index(month) + 1, int(day), int(hour), int(minute), int(second))
        except ValueError:
            return None
        if "Mon Tue Wed Thu Fri Sat Sun".split()[date.weekday()] == weekday:
            return {"platform": "darwin", "utc": value.removeprefix("darwin-utc:")}
    return None


def compare_process_start_fingerprints(saved: str, observed: str) -> bool | None:
    a = parse_process_start_fingerprint(saved)
    b = parse_process_start_fingerprint(observed)
    if not a or not b or a["platform"] != b["platform"]:
        return None
    if a["platform"] == "darwin":
        return a["utc"] == b["utc"]
    if a["ticks"] != b["ticks"]:
        return False
    # Equal legacy ticks can recur after a reboot.
    if "bootId" in a and "bootId" in b:
        return a["bootId"] == b["bootId"]
    return None


def _signal_zero(pid):
    # On Windows os.kill accepts an exit code even for signal zero.
    if os.name == "nt":
        return "unknown"
    try:
        os.kill(pid, 0)
        return "present"
    except ProcessLookupError:
        return "exited"
    except PermissionError:
        return "permission_denied"
    except OSError:
        return "unknown"


def _observe(pid):
    if not _valid_pid(pid):
        return {"status": "unknown"}
    initial = _signal_zero(pid)
    if initial == "exited":
        return {"status": initial}
    unavailable = {"status": "permission_denied" if initial == "permission_denied" else "unknown"}
    try:
        if sys.platform == "linux":
            # comm may contain both spaces and closing parentheses. starttime is field 22.
            stat = Path(f"/proc/{pid}/stat").read_text(encoding="utf-8", errors="replace")
            fields = stat.rpartition(")")[2].split()
            if ")" not in stat or not fields:
                return unavailable
            if fields[0] in ("Z", "X"):
                return {"status": "zombie" if fields[0] == "Z" else "exited"}
            if len(fields) < 20 or not re.fullmatch("[0-9]+", fields[19]):
                return unavailable
            boot = Path("/proc/sys/kernel/random/boot_id").read_text(encoding="ascii").strip()
            fingerprint = f"linux:{boot}:{fields[19]}"
        elif sys.platform == "darwin":
            data = subprocess.check_output(
                ["/bin/ps", "-p", str(pid), "-o", "stat=,lstart="],
                env={"LC_ALL": "C", "TZ": "UTC"}, timeout=1,
                stderr=subprocess.DEVNULL, stdin=subprocess.DEVNULL, encoding="ascii",
            ).split(maxsplit=1)
            if len(data) != 2:
                return unavailable
            if data[0].startswith("Z"):
                return {"status": "zombie"}
            fingerprint = "darwin-utc:" + data[1].strip()
        else:
            return unavailable
        if parse_process_start_fingerprint(fingerprint):
            return {"status": "alive", "observedStartedAt": fingerprint}
    except (OSError, subprocess.SubprocessError, UnicodeError) as error:
        # Missing metadata can also mean restricted access to /proc or ps.
        after = _signal_zero(pid)
        if after == "exited":
            return {"status": "exited"}
        if after == "permission_denied" or isinstance(error, PermissionError):
            return {"status": "permission_denied"}
    return unavailable


def capture_process_start_time(pid: int) -> str | None:
    return _observe(pid).get("observedStartedAt")


def inspect_process_liveness(pid: int, started_at: str) -> dict:
    if not started_at:
        return {"status": "unknown"}
    observation = _observe(pid)
    if observation["status"] == "alive":
        match = compare_process_start_fingerprints(started_at, observation["observedStartedAt"])
        observation["status"] = "unknown" if match is None else "alive" if match else "reused_pid"
    return observation


def probe_process_alive(pid: int, started_at: str) -> bool | None:
    if not started_at:
        return None
    observation = _observe(pid)
    if observation["status"] == "alive":
        return started_at == observation["observedStartedAt"]
    if observation["status"] in ("exited", "zombie"):
        return False
    return None


@dataclass
class _Group:
    pid: int
    stopping: asyncio.Task | None = None


_owned = WeakKeyDictionary()
_cleanups = set()


def _track_cleanup(coro):
    # Keep cleanup alive if a second cancellation interrupts the original waiter.
    task = asyncio.create_task(coro)
    _cleanups.add(task)

    def finished(done):
        _cleanups.discard(done)
        if not done.cancelled():
            done.exception()

    task.add_done_callback(finished)
    return task


async def spawn_process_group(spec: dict, transport=None) -> asyncio.subprocess.Process:
    """A custom transport must return its own group leader with three open pipes."""
    spec = deepcopy(spec)
    command = spec["command"]
    clear = spec.get("clearEnv", False)
    launches = []
    accepting = True
    wrapper = None

    async def launch(wrapped):
        if not accepting:
            raise RuntimeError("Spawn transport has already returned")
        # A wrapper reconstructing the spec must not accidentally restore host credentials.
        env = {} if clear or wrapped.get("clearEnv") else dict(os.environ)
        for name, value in wrapped.get("envOverrides", {}).items():
            key = name.upper() if os.name == "nt" else name
            if value is None:
                env.pop(key, None)
            else:
                env[key] = value
        # Cancellation can arrive after fork but before asyncio hands us the pipes.
        # Finish only that OS operation so teardown always has a group leader to reap.
        start = asyncio.create_task(asyncio.create_subprocess_exec(
            wrapped["command"], *wrapped.get("args", ()), cwd=wrapped["cwd"], env=env,
            stdin=asyncio.subprocess.PIPE, stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.PIPE,
            start_new_session=os.name != "nt", limit=16 * 1024 * 1024,
        ))
        launches.append((start, wrapped["command"], wrapped["cwd"]))
        child = await asyncio.shield(start)
        _owned.setdefault(child, _Group(child.pid))
        return child

    async def invoke_transport():
        result = transport(spec, launch)
        return await result if inspect.isawaitable(result) else result

    async def collect_returned_child(children):
        try:
            returned = await wrapper
        except (Exception, asyncio.CancelledError):
            return
        if isinstance(returned, asyncio.subprocess.Process) and returned not in children:
            await _discard_launch(returned)

    async def rollback(reason):
        results = await asyncio.gather(*(start for start, _, _ in launches), return_exceptions=True)
        children = [child for child in results if not isinstance(child, BaseException)]
        if children:
            await asyncio.gather(*(_discard_launch(child) for child in children))
        elif isinstance(reason, FileNotFoundError):
            # A missing wrapper file or working directory is terminal for the router.
            for result, (_, executable, cwd) in zip(results, launches):
                if result is reason and reason.filename == executable == command and os.path.isdir(cwd):
                    reason.exogent_missing_executable = True
        if wrapper is not None:
            # A transport may suppress cancellation and return its own child much later.
            collector = _track_cleanup(collect_returned_child(children))
            done, _ = await asyncio.wait((collector,), timeout=0.1)
            if done:
                await collector

    try:
        if transport is None:
            child = await launch(spec)
        else:
            wrapper = asyncio.create_task(invoke_transport())
            child = await asyncio.shield(wrapper)
        _owned.setdefault(child, _Group(child.pid))
        return child
    except BaseException as reason:
        accepting = False
        # The transport's finally block may itself wait for a launched child to exit.
        if wrapper is not None:
            wrapper.cancel()
        if launches or wrapper is not None:
            await asyncio.shield(_track_cleanup(rollback(reason)))
        raise
    finally:
        accepting = False


async def _discard_launch(child):
    _owned.setdefault(child, _Group(child.pid))
    child.stdin.close()
    await stop_process_group(child, grace_ms=0)
    await child.communicate()


async def wait_for_exit(child: asyncio.subprocess.Process) -> int:
    # Process.wait() can remain pending after exit while a descendant holds a pipe open.
    while child.returncode is None:
        await asyncio.sleep(0.01)
    return child.returncode


def _signal_group(child, pid, sig):
    try:
        if os.name == "nt":
            if child.returncode is not None:
                return False
            if sig == signal.SIGTERM:
                child.terminate()
            elif sig:
                child.kill()
            return True
        if child.returncode is not None:
            # An orphan group can outlive its leader. Never signal a reused leader PID.
            state = _signal_zero(pid)
            if state == "present":
                return False
            if state != "exited":
                raise RuntimeError("Cannot verify vacated leader PID")
        os.killpg(pid, sig)
        return True
    except ProcessLookupError:
        return False
    except PermissionError:
        if not sig:
            return True
        raise


async def _terminate(child, pid, grace):
    async def send(sig):
        try:
            return _signal_group(child, pid, sig)
        except PermissionError:
            if sys.platform != "darwin":
                raise
            # Darwin can report EPERM while the last group member is being reaped.
            await asyncio.sleep(0.025)
            return _signal_group(child, pid, sig)

    if not await send(signal.SIGTERM):
        return
    loop = asyncio.get_running_loop()
    deadline = loop.time() + grace
    while loop.time() < deadline:
        if child.returncode is not None and not _signal_group(child, pid, 0):
            return
        await asyncio.sleep(min(0.01, deadline - loop.time()))
    if await send(getattr(signal, "SIGKILL", 9)):
        await asyncio.wait_for(wait_for_exit(child), 1)


async def stop_process_group(child: asyncio.subprocess.Process, grace_ms: int = 1500) -> None:
    grace = _milliseconds(grace_ms)
    group = _owned.get(child)
    if not group:
        raise TypeError("Expected a child from spawn_process_group")
    if not _valid_pid(group.pid) or group.pid == os.getpid():
        raise ValueError("Unsafe process group")
    if group.stopping is None:
        group.stopping = asyncio.create_task(_terminate(child, group.pid, grace))
    stopping = group.stopping
    try:
        await asyncio.shield(stopping)
    except Exception:
        if group.stopping is stopping:
            group.stopping = None
        raise


@contextmanager
def _state_changes(path, changed):
    # Re-arm before each read. Atomic replacement can invalidate an inode watch.
    with ExitStack() as stack:
        loop = asyncio.get_running_loop()
        try:
            if sys.platform == "linux":
                import ctypes
                libc = ctypes.CDLL(None)
                fd = libc.inotify_init1(os.O_NONBLOCK | os.O_CLOEXEC)
                if fd >= 0:
                    stack.callback(os.close, fd)
                    # IN_MODIFY | IN_ATTRIB | IN_CLOSE_WRITE | IN_MOVED_FROM | IN_MOVED_TO | IN_CREATE | IN_DELETE
                    if libc.inotify_add_watch(fd, os.fsencode(path.parent), 0x3CE) >= 0:
                        loop.add_reader(fd, changed.set)
                        stack.callback(loop.remove_reader, fd)
            elif hasattr(select, "kqueue"):
                queue = select.kqueue()
                stack.callback(queue.close)
                flags = select.KQ_NOTE_WRITE | select.KQ_NOTE_DELETE | select.KQ_NOTE_RENAME | select.KQ_NOTE_ATTRIB
                for candidate in (path.parent, path):
                    try:
                        descriptor = os.open(candidate, getattr(os, "O_EVTONLY", os.O_RDONLY) | os.O_NONBLOCK)
                    except OSError:
                        continue
                    stack.callback(os.close, descriptor)
                    queue.control([select.kevent(
                        descriptor, filter=select.KQ_FILTER_VNODE, flags=select.KQ_EV_ADD | select.KQ_EV_ONESHOT,
                        fflags=flags,
                    )], 0, 0)
                loop.add_reader(queue.fileno(), changed.set)
                stack.callback(loop.remove_reader, queue.fileno())
        except (AttributeError, OSError, NotImplementedError):
            # A final read at the deadline covers missing or unavailable watchers.
            pass
        yield


async def watch_state_file(path, matches, timeout_ms: int = 30_000, signal: asyncio.Event | None = None) -> bool:
    loop = asyncio.get_running_loop()
    deadline = loop.time() + _milliseconds(timeout_ms)
    path = Path(path).absolute()
    changed = asyncio.Event()

    def snapshot():
        try:
            contents = path.read_text(encoding="utf-8")
        except FileNotFoundError:
            contents = None
        return bool(matches(contents))

    while True:
        if signal and signal.is_set():
            raise asyncio.CancelledError
        changed.clear()
        with _state_changes(path, changed):
            if snapshot():
                return True
            waits = [asyncio.create_task(changed.wait())]
            if signal:
                waits.append(asyncio.create_task(signal.wait()))
            try:
                remaining = max(0, deadline - loop.time())
                done, _ = await asyncio.wait(waits, timeout=remaining, return_when=asyncio.FIRST_COMPLETED)
            finally:
                for task in waits:
                    task.cancel()
                await asyncio.gather(*waits, return_exceptions=True)
        if signal and signal.is_set():
            raise asyncio.CancelledError
        # Watcher setup can consume the whole budget. Always take a final snapshot.
        if not done or loop.time() >= deadline:
            return snapshot()
