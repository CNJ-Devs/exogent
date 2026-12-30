import asyncio
import json
import os
import shutil
import tempfile
from pathlib import Path

from .isolation import directory_path
from .process import spawn_process_group, stop_process_group, wait_for_exit


class InvocationFiles:
    def __init__(self, config):
        self.profile = config.get("isolation", {}).get("profileDir")
        self.directory = None

    def write_json(self, name, value):
        if self.directory is None:
            root = Path(self.profile) / "tmp" if self.profile else None
            self.directory = Path(tempfile.mkdtemp(prefix="exogent-", dir=root))
        path = self.directory / (name + ".json")
        with os.fdopen(os.open(path, os.O_WRONLY | os.O_EXCL | os.O_CREAT, 0o600), "w", encoding="utf-8") as f:
            json.dump(value, f, allow_nan=False)
        return str(path)

    def dispose(self):
        directory, self.directory = self.directory, None
        # The child may have replaced a parent with a link during the invocation.
        if directory and (not self.profile or directory_path(directory)):
            shutil.rmtree(directory)


async def _read_tail(stream, tails, name):
    while chunk := await stream.read(65536):
        tails[name] = (tails[name] + chunk)[-65536:]


async def _read_lines(stream, line):
    async for raw in stream:
        line(raw.decode("utf-8", errors="replace").rstrip("\r\n"))


async def _feed(child, stdin):
    try:
        if stdin is not None:
            child.stdin.write(stdin.encode())
            await child.stdin.drain()
    finally:
        child.stdin.close()


async def _reap(child):
    code = await wait_for_exit(child)
    # A reaped leader may leave descendants holding the pipes open.
    await stop_process_group(child)
    return code


async def _cleanup(child, tasks):
    child.stdin.close()
    for task in tasks:
        task.cancel()
    await asyncio.gather(*tasks, return_exceptions=True)
    await stop_process_group(child)


async def run_cli(spec, transport=None, timeout_ms=None, stdin=None, started=None, line=None):
    tails = {"stdout": b"", "stderr": b""}

    async def run():
        child = await spawn_process_group(spec, transport)
        tasks = []
        try:
            if started:
                started(child.pid)
            output = _read_lines(child.stdout, line) if line else _read_tail(child.stdout, tails, "stdout")
            tasks = [asyncio.create_task(coro) for coro in (
                _reap(child), _feed(child, stdin), output, _read_tail(child.stderr, tails, "stderr"),
            )]
            # A reader error must interrupt the wait even if a writer is blocked on a full pipe.
            code, *_ = await asyncio.gather(*tasks)
            return code
        finally:
            # A caller may cancel just as a reader fails. The reaper owns cleanup
            # from the first await and must outlive cancellation of this waiter.
            cleanup = asyncio.create_task(_cleanup(child, tasks))
            try:
                await asyncio.shield(cleanup)
            except asyncio.CancelledError:
                await asyncio.shield(cleanup)
                raise

    try:
        timeout = None if timeout_ms is None else timeout_ms / 1000
        code = await asyncio.wait_for(run(), timeout)
        stopped = False
    except asyncio.TimeoutError:
        code, stopped = None, True
    return {"exitCode": code, "stopped": stopped,
            **{key: value.decode("utf-8", errors="replace") for key, value in tails.items()}}
