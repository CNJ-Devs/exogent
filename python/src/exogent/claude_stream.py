import asyncio
import uuid

from .adapters import TurnOutput, claude_stream_args, get_builtin_adapter, parse_claude_rate_limit_event
from .core import ExogentError, UnsupportedCapabilityError, first_string


def _user_frame(text):
    return {"type": "user", "session_id": "", "parent_tool_use_id": None,
            "message": {"role": "user", "content": [{"type": "text", "text": text}]}}


class ClaudeStream:
    transport = "claude-stream-json"
    capabilities = {
        "oneshot": True, "session": True, "interactivePermission": True, "nativeCancel": True,
        "midTurnSteer": True, "outputSchema": False, "ephemeral": False, "supportedEfforts": [],
    }

    def __init__(self, session):
        self.session = session
        self.pending = {}
        self.interrupt_id = None
        self.output = None

    def arguments(self, args, files):
        config = self.session.config
        servers = config["options"].get("attachMcpServers", [])
        path = None
        if servers:
            mounts = {s["name"]: {k: v for k, v in s.items() if k != "name"} for s in servers}
            path = files.write_json("mcp", {"mcpServers": mounts})
        return claude_stream_args(config, args, path)

    async def initialize(self):
        # Claude identifies the session only after the first user frame.
        pass

    async def submit(self, turn):
        def emit(event):
            if event["type"] == "tool_event":
                turn.tool(event["toolCallId"], event["toolName"], event["phase"])
            else:
                turn.emit(event)

        self.interrupt_id = None
        self.output = TurnOutput(
            get_builtin_adapter("claude"), turn.input["turnId"], emit, self.session.identify,
            self.session.config.get("onQuotaObservation"),
        )
        self.session.write(_user_frame(turn.input["prompt"]))

    async def steer(self, turn, text):
        if not turn.tools:
            raise UnsupportedCapabilityError("midTurnSteer")
        self.session.write(_user_frame(text))

    async def cancel(self, turn):
        self.interrupt_id = str(uuid.uuid4())
        self._revoke(deny=True)
        try:
            self.session.write({"type": "control_request", "request_id": self.interrupt_id,
                                "request": {"subtype": "interrupt"}})
        except (BrokenPipeError, ConnectionResetError):
            # EOF can race an interrupt. The leader's exit status determines the outcome.
            pass

    def _answer(self, key, approved=None):
        decision = ({"behavior": "allow", "updatedInput": approved} if approved is not None
                    else {"behavior": "deny", "message": "Permission denied."})
        self.session.write({"type": "control_response", "response": {
            "subtype": "success", "request_id": key, "response": decision,
        }})

    def _revoke(self, deny):
        # A withdrawal revokes the request itself. A host interrupt still owes a denial.
        for key, task in list(self.pending.items()):
            del self.pending[key]
            task.cancel()
            if deny:
                self._answer(key)

    async def _permission(self, turn, key, request):
        name = request["tool_name"]
        message = {"id": key, "method": "can_use_tool", "params": request}
        decision = await turn.permission(message, name, first_string(request.get("description"), request.get("title")) or name)
        if self.pending.get(key) is not asyncio.current_task():
            return
        del self.pending[key]
        allow = decision != "deny" and self.session.active is turn and not turn.revoked.done()
        self._answer(key, request["input"] if allow else None)

    def _request(self, frame, turn):
        key, request = frame.get("request_id"), frame.get("request")
        if not isinstance(key, str) or not key.strip() or not isinstance(request, dict) or key in self.pending:
            raise ExogentError("protocol_error")
        name = request.get("tool_name")
        if (not turn or not turn.session_id or turn.revoked.done()
                or any(obj.get("session_id", turn.session_id) != turn.session_id for obj in (frame, request))
                or request.get("subtype") != "can_use_tool" or not isinstance(name, str)
                or not name.strip() or not isinstance(request.get("input"), dict)):
            self._answer(key)
            return
        self.pending[key] = self.session.background(self._permission(turn, key, request))

    def receive(self, frame):
        if not isinstance(frame, dict) or not isinstance(frame.get("type"), str):
            raise ExogentError("protocol_error")
        turn = self.session.active if self.output else None
        kind = frame["type"]
        if kind == "control_cancel_request":
            key = frame.get("request_id")
            if not isinstance(key, str):
                raise ExogentError("protocol_error")
            task = self.pending.pop(key, None)
            if task:
                task.cancel()
        elif kind == "control_request":
            self._request(frame, turn)
        elif kind == "control_response":
            response = frame.get("response")
            if (turn and self.interrupt_id and isinstance(response, dict)
                    and response.get("request_id") == self.interrupt_id and response.get("subtype") != "success"):
                raise ExogentError("protocol_error")
        elif kind == "rate_limit_event":
            # Route passive rate-limit telemetry before turn verification, identity, or usage mutation.
            callback = self.session.config.get("onQuotaObservation")
            if callback is not None:
                try:
                    observation = parse_claude_rate_limit_event(frame)
                except Exception:
                    observation = None
                if observation is not None:
                    try:
                        callback(observation)
                    except (Exception, asyncio.CancelledError):
                        # Isolate synchronous callback failures/cancellations without aborting the reader.
                        pass
        elif turn:
            if kind == "system" and frame.get("subtype") == "init":
                sid = frame.get("session_id")
                if not isinstance(sid, str) or not sid.strip():
                    raise ExogentError("protocol_error")
            if kind in ("result", "error"):
                self._revoke(deny=True)
                output, self.output = self.output, None
                interrupted, self.interrupt_id = self.interrupt_id, None
                if kind == "error":
                    turn.fail(frame)
                elif interrupted or frame.get("terminal_reason") == "aborted_tools":
                    if isinstance(frame.get("session_id"), str):
                        self.session.identify(frame["session_id"])
                    turn.fail(ExogentError("cancelled"))
                else:
                    output.record(frame)
                    turn.emit(output.finish(0, self.session.stderr))
            elif kind == "tool_progress":
                turn.progress(first_string(frame.get("tool_name")) or "Tool running")
            elif kind in ("system", "assistant", "user", "stream_event", "progress"):
                self.output.record(frame)

    def shutdown(self):
        self._revoke(deny=False)
