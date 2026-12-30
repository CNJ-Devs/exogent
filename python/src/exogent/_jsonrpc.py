import asyncio

from .core import ExogentError, classify_cli_error


class JsonRpc:
    versioned = False

    def __init__(self, session):
        self.session = session
        self.config = session.config
        self._next_id = 1
        self._pending = {}
        self._closed = False

    def _write(self, frame):
        if self._closed:
            raise ExogentError("process_failed")
        # Codex omits the version header on stdio. ACP requires it in both directions.
        self.session.write({"jsonrpc": "2.0", **frame} if self.versioned else frame)

    def notify(self, method, params):
        self._write({"method": method, "params": params})

    def start_request(self, method, params, callback, timeout_ms):
        request_id = self._next_id
        self._next_id += 1
        self._write({"id": request_id, "method": method, "params": params})
        timer = asyncio.get_running_loop().call_later(
            timeout_ms / 1000, self._settle, request_id, ExogentError("protocol_error")
        )
        self._pending[request_id] = (timer, callback)
        return request_id

    def _settle(self, request_id, result):
        pending = self._pending.pop(request_id, None)
        if pending is not None:
            timer, callback = pending
            timer.cancel()
            callback(result)

    async def request(self, method, params):
        reply = asyncio.get_running_loop().create_future()

        def resolve(result):
            if not reply.done():
                reply.set_result(result)

        request_id = self.start_request(method, params, resolve, self.config.get("requestTimeoutMs", 30_000))
        try:
            value = await reply
        finally:
            if request_id in self._pending:
                timer, _ = self._pending.pop(request_id)
                timer.cancel()
        if isinstance(value, ExogentError):
            raise value
        return value

    def request_error(self, reason):
        error = classify_cli_error(reason)
        return ExogentError(error["code"], error["retryable"])

    def receive(self, frame):
        if not isinstance(frame, dict) or (
            (self.versioned or "jsonrpc" in frame) and frame.get("jsonrpc") != "2.0"
        ):
            raise ExogentError("protocol_error")

        # Server requests can reuse an outstanding client RPC's numeric ID.
        request_id = frame.get("id")
        if "method" in frame:
            params = frame.get("params", {})
            if (not isinstance(frame["method"], str) or not isinstance(params, dict)
                    or "result" in frame or "error" in frame
                    or ("id" in frame and type(request_id) not in (str, float, int))):
                raise ExogentError("protocol_error")
            turn = self.session.active
            self.dispatch(turn if turn and turn.submitted else None, {**frame, "params": params})
            return

        if type(request_id) not in (int, float) or ("result" in frame) == ("error" in frame):
            raise ExogentError("protocol_error")
        if request_id not in self._pending:
            return
        if "error" in frame:
            self._settle(request_id, self.request_error(frame["error"]))
        elif isinstance(frame["result"], dict):
            self._settle(request_id, frame["result"])
        else:
            self._settle(request_id, ExogentError("protocol_error"))

    def dispatch(self, turn, frame):
        if "id" in frame:
            self.session.background(self._respond(turn, frame))
        elif turn is not None and self.session.active is turn:
            self.notification(turn, frame["method"], frame["params"])

    async def _respond(self, turn, frame):
        result = await self.approval(turn if turn is self.session.active else None, frame)
        if self._closed:
            return
        if result is None:
            self._write({"id": frame["id"], "error": {"code": -32601, "message": "Method not found"}})
        else:
            self._write({"id": frame["id"], "result": result})

    def shutdown(self):
        self._closed = True
        for request_id in list(self._pending):
            self._settle(request_id, ExogentError("process_failed"))
