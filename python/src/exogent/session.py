"""Async event streams, submission deadlines and ownership of the child process."""

import asyncio
import inspect
import json
import uuid
from copy import deepcopy
from dataclasses import dataclass
from typing import AsyncIterator, Callable

from . import process
from ._cli import InvocationFiles, run_cli
from ._probe import merge_probe_env
from .adapters import TurnOutput
from .claude_stream import ClaudeStream
from .contracts import AgentEvent, SessionDescriptor, TurnInput
from .core import (
    ExogentError, HandshakeCapabilityError, UnsupportedCapabilityError, assert_capabilities,
    classify_cli_error, decode_json, failure, split_args,
)


@dataclass
class Candidate:
    route: dict
    scope: str
    capabilities: dict
    command: str
    args: list
    prepare: Callable
    protocol: type | None


class Session:
    def __init__(self, config, candidate):
        self.config = config
        self._candidate = candidate
        self._events = asyncio.Queue()
        self._signal = config.get("signal")
        self._watcher = None
        self._closed = False
        self._binding = self._process = self._handle = None
        self._ephemeral = None

    @property
    def route(self):
        return self._candidate.route.copy()

    @property
    def capabilities(self):
        return deepcopy(self._candidate.capabilities)

    @property
    def binding(self):
        return self._binding.copy() if self._binding else None

    @property
    def identity(self):
        if self._binding and not self._ephemeral:
            return {"agent": self._binding["agentId"], "transport": self._binding["transport"],
                    "nativeSessionId": self._binding["sessionId"]}

    @property
    def process(self):
        return self._process.copy() if self._process else None

    @property
    def handle(self):
        return self._handle.copy() if self._handle else None

    @property
    def descriptor(self) -> SessionDescriptor:
        return {key: value for key in ("capabilities", "identity", "process", "handle")
                if (value := getattr(self, key)) is not None}

    def _observe(self, pid):
        fingerprint = process.capture_process_start_time(pid)
        if fingerprint:
            self._process = {"pid": pid, "startedAt": fingerprint}

    def _set_handle(self, sid, mode):
        if self._process:
            self._handle = {**self._process, "sessionId": sid, "adapter": self.route["agentId"],
                            "mode": mode, "cwd": self.config["cwd"]}

    def _bind(self, sid):
        self._binding = {**self.route, "scope": self._candidate.scope, "sessionId": sid}

    async def _watch_signal(self):
        await self._signal.wait()
        await self.close()

    def _watch(self):
        if self._signal is not None and not self._closed and self._watcher is None:
            self._watcher = asyncio.create_task(self._watch_signal())

    def _end(self):
        if self._watcher and self._watcher is not asyncio.current_task():
            self._watcher.cancel()
        self._events.put_nowait(None)

    def _validate(self, turn):
        if self._closed or (self._signal is not None and self._signal.is_set()):
            raise RuntimeError("Session is closed")
        if not isinstance(turn.get("turnId"), str) or not turn["turnId"]:
            raise TypeError("Missing turn ID")
        if not isinstance(turn.get("prompt"), str):
            raise TypeError("Expected a prompt")
        profile = self.config["profile"]
        effort = turn.get("effort", profile.get("effort", self.config.get("effort")))
        default = profile.get("ephemeral", False) if self._ephemeral is None else self._ephemeral
        temporary = turn.get("ephemeral", default)
        if self._ephemeral is not None and temporary != self._ephemeral:
            raise UnsupportedCapabilityError("ephemeral")
        assert_capabilities(self.capabilities, {**turn, "effort": effort, "ephemeral": temporary})
        self._watch()
        return effort, temporary

    async def __aiter__(self) -> AsyncIterator[AgentEvent]:
        self._watch()
        try:
            while (event := await self._events.get()) is not None:
                yield event
        finally:
            await self.close()

    async def __aenter__(self):
        return self

    async def __aexit__(self, *exc):
        await self.close()


class OneshotSession(Session):
    steer = None

    def __init__(self, config, candidate, adapter):
        super().__init__(config, candidate)
        self._adapter = adapter
        self._runner = self._closing = None
        self._running = asyncio.Event()
        self._started = asyncio.Event()

    async def send_turn(self, turn: TurnInput):
        if self._runner:
            raise RuntimeError("A oneshot session accepts a single turn")
        effort, temporary = self._validate(turn)
        config = self.config
        profile = config["profile"]
        env = self._candidate.prepare()
        probe_env = merge_probe_env(None, env.get("envOverrides"), bool(env.get("clearEnv")))
        files = InvocationFiles(config)
        try:
            invocation = self._adapter.build_invocation({
                "profile": profile, "turn": deepcopy(turn), "cwd": config["cwd"], "sessionId": config.get("sessionId"),
                "model": profile.get("model", config.get("model")), "effort": effort, "ephemeral": temporary,
                "sandbox": profile.get("sandbox", config.get("sandbox", "workspace-write")),
                "isolated": "isolation" in config, "mcpServers": config["options"].get("attachMcpServers", []),
                "writeJson": files.write_json,
                "probeEnv": probe_env,
                "skipCliProbe": config.get("spawnTransport") is not None,
            })
        except Exception:
            files.dispose()
            raise
        args = [*profile.get("commandArgs", []), *invocation["args"]]
        switch = {"claude": "--no-session-persistence", "codex": "--ephemeral"}.get(self._adapter.kind)
        self._ephemeral = temporary or switch in split_args(args)[0]
        spec = {"command": self._candidate.command, "args": args, "cwd": config["cwd"], **env}
        self._events.put_nowait({"type": "turn_started", "turnId": turn["turnId"]})
        self._runner = asyncio.create_task(self._run(spec, turn["turnId"], invocation.get("stdin"), files))
        try:
            await self._started.wait()
        except asyncio.CancelledError:
            await self.close()
            raise

    async def _run(self, spec, turn_id, stdin, files):
        self._running.set()
        saved = self.config.get("sessionId")

        def started(pid):
            self._observe(pid)
            self._set_handle(saved or "pending:" + str(uuid.uuid4()), "oneshot")
            self._started.set()

        def identify(sid):
            self._set_handle(sid, "oneshot")
            if not self._ephemeral and sid.strip() and not sid.startswith("pending:"):
                self._bind(sid)

        output = TurnOutput(
            self._adapter, turn_id, self._events.put_nowait, identify, self.config.get("onQuotaObservation"),
        )
        try:
            try:
                result = await run_cli(spec, self.config.get("spawnTransport"), self.config.get("timeoutMs"),
                                       stdin, started, output.line)
                if result["stopped"]:
                    raise ExogentError("process_failed")
                event = output.finish(result["exitCode"], result["stderr"])
                if event["type"] == "turn_completed" and saved and not self._binding:
                    identify(saved)
            finally:
                files.dispose()
        except (Exception, asyncio.CancelledError) as exc:
            event = {"type": "error", "turnId": turn_id, "error": classify_cli_error(exc)}
        self._events.put_nowait(event)
        self._started.set()
        self._closed = True
        self._end()

    async def _teardown(self):
        if self._runner:
            # Let the runner install its cleanup before cancelling a stalled launch.
            await self._running.wait()
            self._runner.cancel()
            await self._runner
        else:
            self._end()

    async def close(self):
        if not self._closed:
            self._closed = True
            self._closing = asyncio.create_task(self._teardown())
        if self._closing:
            await asyncio.shield(self._closing)

    cancel = close


class Turn:
    def __init__(self, session, submission):
        self.session = session
        self.input = submission
        self.output = self.session_id = self.native_id = ""
        self.tools, self.usage = {}, {}
        self.submitted = False
        self.ready = asyncio.Event()
        self.revoked = asyncio.get_running_loop().create_future()
        self.cancelling = None
        self.deadlines = []

    def emit(self, event):
        if self.session.active is not self:
            return
        if event["type"] in ("turn_completed", "error"):
            self.session.active = None
            self.revoke()
            for timer in self.deadlines:
                timer.cancel()
        self.session._events.put_nowait(event)
        if event["type"] == "error" and event["error"]["code"] == "protocol_error":
            self.session.failed(event["error"])

    def _event(self, kind, **data):
        self.emit({"type": kind, "turnId": self.input["turnId"], **data})

    def revoke(self):
        if not self.revoked.done():
            self.revoked.set_result(None)

    def deadline(self, ms, code):
        self.deadlines.append(asyncio.get_running_loop().call_later(ms / 1000, self.session.failed, failure(code)))

    def delta(self, text):
        if text:
            self.output += text
            self._event("output_delta", delta=text)

    def progress(self, message):
        self._event("progress", message=message)

    def tool(self, identifier, name, phase):
        name = name or self.tools.get(identifier) or "tool"
        if phase == "started":
            self.tools[identifier] = name
        else:
            self.tools.pop(identifier, None)
        self._event("tool_event", toolCallId=identifier, toolName=name, phase=phase)

    def complete(self):
        data = {}
        if self.output:
            data["output"] = self.output
        if self.usage:
            data["usage"] = self.usage
        self._event("turn_completed", **data)

    def fail(self, reason):
        self._event("error", error=classify_cli_error(reason))

    async def permission(self, message, name, description):
        request_id = str(message["id"])
        if not request_id:
            return "deny"
        request = {"requestId": request_id, "toolName": name, "description": description}
        self._event("permission_request", **request)
        handler = self.session.config.get("onPermissionRequest")
        request.update(turnId=self.input["turnId"], adapter=self.session.route["agentId"],
                       sessionId=self.session_id, method=message["method"], params=deepcopy(message["params"]))
        try:
            try:
                answer = handler(request) if handler and not self.revoked.done() else "deny"
            except asyncio.CancelledError:
                # A synchronous handler can inspect a cancelled future. Cancellation
                # of this responder while awaiting a decision must still propagate.
                answer = "deny"
            if inspect.isawaitable(answer):
                # A caller-owned future can resolve after withdrawal. Never cancel or reuse it.
                owned = not asyncio.isfuture(answer)
                future = asyncio.ensure_future(answer)
                try:
                    await asyncio.wait((future, self.revoked), return_when=asyncio.FIRST_COMPLETED)
                    if self.revoked.done() or future.cancelled():
                        return "deny"
                    answer = future.result()
                finally:
                    if owned and not future.done():
                        future.cancel()
        except Exception:
            answer = "deny"
        # A withdrawal or terminal frame in this same read wins even over an
        # immediate host grant. The reader never waits for the host's decision.
        await self.session.dispatched.wait()
        if not self.revoked.done() and answer in ("allow_once", "allow_session"):
            return answer
        return "deny"


async def _batches(stream):
    """Keep complete NDJSON frames from one pipe read together, including a partial final line."""
    partial = bytearray()
    while chunk := await stream.read(65536):
        lines = chunk.split(b"\n")
        partial.extend(lines[0])
        if len(partial) > 16 * 1024 * 1024:
            raise ExogentError("protocol_error")
        if len(lines) > 1:
            lines[0] = partial
            partial = bytearray(lines.pop())
            yield lines
    if partial:
        yield [partial]


class NativeSession(Session):
    def __init__(self, config, candidate, candidates):
        super().__init__(config, candidate)
        self._candidates = candidates
        self.active = self._client = self._child = None
        self._opening = self._spawning = self._closing = None
        self._tasks = set()
        self.dispatched = asyncio.Event()
        self.dispatched.set()
        self._received = 0
        self._files = InvocationFiles(config)
        self.stderr = ""

    def background(self, coroutine):
        task = asyncio.create_task(coroutine)
        self._tasks.add(task)

        def finished(done):
            self._tasks.discard(done)
            if not done.cancelled() and (error := done.exception()):
                self.failed(error)

        task.add_done_callback(finished)
        return task

    def identify(self, sid):
        saved = self.config.get("sessionId")
        if (not isinstance(sid, str) or not sid.strip() or (saved and saved != sid)
                or (self._binding and self._binding["sessionId"] != sid)):
            raise ExogentError("protocol_error")
        if self._closed:
            return
        if self.active:
            self.active.session_id = sid
        self._bind(sid)
        self._set_handle(sid, "session")

    def write(self, frame):
        if self._closed or not self._child:
            raise ExogentError("process_failed")
        wire = json.dumps(frame, ensure_ascii=False, allow_nan=False, separators=(",", ":"))
        self._child.stdin.write((wire + "\n").encode())

    async def _read(self, child, client):
        try:
            async for batch in _batches(child.stdout):
                self.dispatched.clear()
                for raw in batch:
                    self._received += 1
                    if not raw.strip():
                        continue
                    frame = decode_json(raw.decode("utf-8"))
                    client.receive(frame)
                    # Dispatch requests in wire order and let RPC replies advance setup.
                    if "id" in frame or frame.get("type") == "control_request":
                        await asyncio.sleep(0)
                self.dispatched.set()
                if self._child is child:
                    await asyncio.sleep(0)
        except (ValueError, RecursionError, TypeError, KeyError):
            raise ExogentError("protocol_error") from None
        if self._child is child and not getattr(client, "interrupt_id", None):
            self.failed(self.stderr)

    async def _diagnostics(self, child):
        while chunk := await child.stderr.read(65536):
            self.stderr = (self.stderr + chunk.decode(errors="replace"))[-65536:]

    async def _monitor(self, child, client, reader):
        code = await process.wait_for_exit(child)
        await process.stop_process_group(child)
        # Limit idle time for an inherited pipe, never the total time to drain buffered frames.
        while self._child is child and not reader.done():
            before = self._received
            await asyncio.wait((reader,), timeout=0.25)
            if before == self._received:
                break
        if self._child is child:
            interrupted = code == 1 and getattr(client, "interrupt_id", None)
            self.failed(failure("cancelled") if interrupted else self.stderr)

    async def _spawn(self, spec):
        self._spawning = asyncio.create_task(process.spawn_process_group(spec, self.config.get("spawnTransport")))
        try:
            return await self._spawning
        except asyncio.CancelledError:
            if not self._closed:
                raise
        finally:
            self._spawning = None

    async def _open(self):
        while not self._closed:
            candidate = self._candidate
            spec = {"command": candidate.command, "args": list(candidate.args),
                    "cwd": self.config["cwd"], **candidate.prepare()}
            client = self._client = candidate.protocol(self)
            if isinstance(client, ClaudeStream):
                spec["args"] = client.arguments(spec["args"], self._files)
            try:
                child = self._child = await self._spawn(spec)
                if self._closed:
                    return
                self._observe(child.pid)
                self.background(self._diagnostics(child))
                reader = self.background(self._read(child, client))
                self.background(self._monitor(child, client, reader))
                await client.initialize()
            except (FileNotFoundError, HandshakeCapabilityError) as exc:
                missing = isinstance(exc, FileNotFoundError)
                if missing and (self._child or exc.filename != candidate.command
                                or not getattr(exc, "exogent_missing_executable", False)):
                    raise
                await self._disconnect()
                if self._closed or not self.active:
                    raise
                fallback = next(self._candidates, None)
                if not fallback:
                    if missing and self.route["agentId"] == "claude":
                        raise UnsupportedCapabilityError(self.route["transport"]) from None
                    raise
                assert_capabilities(fallback.capabilities, self.active.input)
                self._candidate = fallback
                self._process = None
                self.stderr = ""
                continue
            # Opening or loading a conversation commits the route, even if its reply is lost.
            if not self._closed and not isinstance(client, ClaudeStream):
                self.identify(await client.open(self._ephemeral))
            return

    async def send_turn(self, turn: TurnInput):
        if self.active:
            raise RuntimeError("A turn is already active")
        effort, temporary = self._validate(turn)
        self._ephemeral = temporary
        submission = {**deepcopy(turn), "ephemeral": temporary}
        if effort is not None:
            submission["effort"] = effort
        current = self.active = Turn(self, submission)
        current._event("turn_started")
        if "timeoutMs" in self.config:
            current.deadline(self.config["timeoutMs"], "process_failed")
        try:
            if not self._opening:
                self._opening = asyncio.create_task(self._open())
            # Setup belongs to the session. A cancelled submission need not wait for a
            # stalled transport, and a replacement turn can still reuse this handshake.
            await asyncio.wait((self._opening, current.revoked), return_when=asyncio.FIRST_COMPLETED)
            if current is not self.active:
                return
            self._opening.result()
            assert_capabilities(self.capabilities, submission)
            current.session_id = self._binding["sessionId"] if self._binding else ""
            current.submitted = True
            await self._client.submit(current)
        except asyncio.CancelledError:
            await self.close()
            raise
        except Exception as exc:
            self.failed(exc)
        finally:
            current.ready.set()

    async def _interrupt(self, turn):
        await turn.ready.wait()
        if self.active is turn:
            turn.deadline(self.config.get("requestTimeoutMs", 30000), "protocol_error")
            try:
                await self._client.cancel(turn)
            except Exception as exc:
                if self.active is turn:
                    self.failed(exc)

    async def cancel(self):
        turn = self.active
        if not turn:
            return
        turn.revoke()
        if not turn.submitted:
            turn.fail(failure("cancelled" if self._candidate.protocol is ClaudeStream else "process_failed"))
            return
        if not turn.cancelling:
            turn.cancelling = asyncio.create_task(self._interrupt(turn))
        await asyncio.shield(turn.cancelling)

    @property
    def steer(self):
        return self._steer if self.capabilities["midTurnSteer"] else None

    async def _steer(self, text):
        turn = self.active
        if not turn or not turn.submitted:
            raise RuntimeError("No active turn")
        await turn.ready.wait()
        if self.active is not turn or turn.revoked.done():
            raise ExogentError("session_gone")
        try:
            await self._client.steer(turn, text)
        except ExogentError:
            raise
        except Exception as exc:
            error = classify_cli_error(exc)
            raise ExogentError(error["code"], error["retryable"]) from None

    async def _disconnect(self):
        child, self._child = self._child, None
        if self._client:
            self._client.shutdown()
        try:
            if child:
                child.stdin.close()
                if isinstance(self._client, ClaudeStream):
                    try:
                        await asyncio.wait_for(process.wait_for_exit(child), 0.25)
                    except asyncio.TimeoutError:
                        pass
                await process.stop_process_group(child)
        finally:
            tasks = list(self._tasks)
            for task in tasks:
                task.cancel()
            await asyncio.gather(*tasks, return_exceptions=True)
            self._files.dispose()

    async def _teardown(self):
        if self._spawning:
            self._spawning.cancel()
        if self._opening:
            await asyncio.gather(self._opening, return_exceptions=True)
        await self._disconnect()

    def failed(self, reason=None):
        if self._closed:
            return
        self._closed = True
        if self.active:
            if reason is None and self.active.cancelling and isinstance(self._client, ClaudeStream):
                reason = failure("cancelled")
            self.active.fail(reason)
        if self._client:
            self._client.shutdown()
        self._closing = asyncio.create_task(self._teardown())
        self._end()

    async def close(self):
        self.failed()
        await asyncio.shield(self._closing)
