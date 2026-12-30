from ._jsonrpc import JsonRpc
from .adapters import get_builtin_adapter, read_usage
from .contracts import CLIENT_INFO
from .core import ExogentError, failure, first_string


def _usage(turn, record):
    values = record["usage"] if isinstance(record.get("usage"), dict) else record
    reasoning = values.get("reasoningTokens")
    if reasoning is None:
        reasoning = values.get("reasoningOutputTokens")
    turn.usage.update(read_usage({**record, "usage": {**values, "reasoningTokens": reasoning}}))


def _item(turn, item, completed):
    kind, identifier, text = item.get("type"), item.get("id"), item.get("text")
    if kind in ("agentMessage", "plan"):
        if not completed:
            if kind == "plan":
                turn.progress("Preparing a plan")
            else:
                turn.output = ""
        elif isinstance(text, str) and text:
            # A completed item includes the prefix already sent as deltas.
            if not text.startswith(turn.output):
                turn.output = ""
            turn.delta(text[len(turn.output):])
    elif kind == "reasoning":
        if not completed:
            turn.progress("Reasoning")
    elif isinstance(identifier, str) and identifier and kind in (
        "commandExecution", "fileChange", "mcpToolCall", "dynamicToolCall",
        "collabAgentToolCall", "webSearch", "imageGeneration", "imageView",
    ):
        code = item.get("exitCode")
        failed = (item.get("status") in ("failed", "declined", "interrupted")
                  or (type(code) in (int, float) and code != 0))
        phase = "started" if not completed else "failed" if failed else "completed"
        turn.tool(identifier, first_string(item.get("tool"), item.get("name"), kind), phase)


def _error(reason):
    info = reason.get("codexErrorInfo") if isinstance(reason, dict) else None
    if info == "rateLimitExceeded":
        return failure("quota_exhausted", True)
    codes = {
        "contextWindowExceeded": "context_overflow", "usageLimitExceeded": "quota_exhausted",
        "unauthorized": "needs_auth", "modelNotFound": "model_unsupported",
    }
    return failure(codes[info]) if isinstance(info, str) and info in codes else reason


async def _elicitation(turn, frame):
    params = frame["params"]
    meta, schema = params.get("_meta"), params.get("requestedSchema")
    # Only an empty approval form is representable by a yes/no permission decision.
    if (turn and params.get("mode") == "form" and isinstance(meta, dict)
            and meta.get("codex_approval_kind") == "mcp_tool_call" and isinstance(schema, dict)
            and schema.get("type") == "object" and schema.get("properties") == {}
            and schema.get("required", []) == []):
        name = first_string(meta.get("tool_name"), params.get("serverName")) or "mcpToolCall"
        decision = await turn.permission(frame, name, first_string(params.get("message")) or name)
        if decision != "deny":
            return {"action": "accept", "content": {}}
    return {"action": "decline"}


class CodexAppServer(JsonRpc):
    transport = "codex-app-server"
    capabilities = {
        **get_builtin_adapter("codex").capabilities, "session": True,
        "interactivePermission": True, "nativeCancel": True, "midTurnSteer": True,
    }

    def __init__(self, session):
        super().__init__(session)
        self._early = None

    async def initialize(self):
        await self.request("initialize", {
            "clientInfo": CLIENT_INFO, "capabilities": self.config.get("clientCapabilities", {}),
        })
        self.notify("initialized", {})

    async def open(self, ephemeral: bool) -> str:
        config = self.config
        profile, saved = config["profile"], config.get("sessionId")
        model = profile.get("model", config.get("model"))
        params = {
            "cwd": config["cwd"], "sandbox": profile.get("sandbox", config.get("sandbox", "workspace-write")),
            "approvalPolicy": "on-request", "approvalsReviewer": "user",
        }
        if model is not None:
            params["model"] = model
        params.update({"threadId": saved} if saved else {"ephemeral": ephemeral})
        info = await self.request("thread/resume" if saved else "thread/start", params)
        thread = info.get("thread")
        if not isinstance(thread, dict) or not isinstance(thread.get("id"), str):
            raise ExogentError("protocol_error")
        status, turns = thread.get("status"), thread.get("turns")
        # A new prompt on an active thread could steer another caller's turn.
        if saved and (
            (isinstance(status, dict) and status.get("type") == "active") or
            (isinstance(turns, list) and any(isinstance(t, dict) and t.get("status") == "inProgress" for t in turns))
        ):
            raise ExogentError("session_gone", True)
        return thread["id"]

    async def submit(self, turn):
        params = {"threadId": turn.session_id, "input": [{"type": "text", "text": turn.input["prompt"]}]}
        for key in ("effort", "outputSchema"):
            if key in turn.input:
                params[key] = turn.input[key]
        self._early = []
        try:
            result = await self.request("turn/start", params)
            native = result.get("turn")
            if not isinstance(native, dict) or not isinstance(native.get("id"), str) or not native["id"].strip():
                raise ExogentError("protocol_error")
            turn.native_id = native["id"]
            for frame in self._early:
                super().dispatch(turn, frame)
        finally:
            self._early = None

    def dispatch(self, turn, frame):
        # Live items can precede the turn/start reply that identifies their owner.
        if turn is not None and self._early is not None:
            self._early.append(frame)
        else:
            super().dispatch(turn, frame)

    def notification(self, turn, method, params):
        native = params.get("turn")
        if (params.get("threadId", turn.session_id) != turn.session_id
                or params.get("turnId", turn.native_id) != turn.native_id
                or (isinstance(native, dict) and native.get("id", turn.native_id) != turn.native_id)):
            return
        if method == "item/agentMessage/delta" and isinstance(params.get("delta"), str):
            turn.delta(params["delta"])
        elif method in ("item/started", "item/completed") and isinstance(params.get("item"), dict):
            _item(turn, params["item"], method == "item/completed")
        elif method == "turn/plan/updated":
            turn.progress(first_string(params.get("explanation")) or "Plan updated")
        elif method == "item/mcpToolCall/progress":
            turn.progress(first_string(params.get("message")) or "Tool running")
        elif method == "thread/tokenUsage/updated":
            usage = params.get("tokenUsage")
            if isinstance(usage, dict) and isinstance(usage.get("last"), dict):
                _usage(turn, usage["last"])
        elif method == "error":
            if params.get("willRetry") is True:
                turn.progress("Retrying")
            else:
                turn.fail(_error(params.get("error", params)))
        elif method == "turn/completed":
            if not isinstance(native, dict) or not native.get("id") or not isinstance(native.get("status"), str):
                turn.fail(failure("protocol_error"))
            elif native["status"] != "completed" or native.get("error") is not None:
                turn.fail(_error(native.get("error")))
            else:
                if not turn.output and isinstance(native.get("items"), list):
                    for item in reversed(native["items"]):
                        if isinstance(item, dict) and item.get("type") == "agentMessage":
                            _item(turn, item, True)
                            break
                _usage(turn, params)
                _usage(turn, native)
                turn.complete()

    async def approval(self, turn, frame):
        method, params = frame["method"], frame["params"]
        current = turn and params.get("threadId") == turn.session_id and params.get("turnId") == turn.native_id
        if method == "mcpServer/elicitation/request":
            return await _elicitation(turn if current else None, frame)
        legacy = method in ("execCommandApproval", "applyPatchApproval")
        if method in ("item/commandExecution/requestApproval", "execCommandApproval"):
            tool = "commandExecution"
        elif method in ("item/fileChange/requestApproval", "applyPatchApproval"):
            tool = "fileChange"
        elif method == "item/permissions/requestApproval":
            tool = "permissions"
        else:
            return None
        decision = "deny"
        if turn and (params.get("conversationId") == turn.session_id if legacy else current):
            description = first_string(params.get("command"), params.get("reason"), params.get("grantRoot"))
            decision = await turn.permission(frame, tool, description or tool)
        remember = decision == "allow_session"
        if tool == "permissions":
            grants = params.get("permissions")
            return {"permissions": grants if decision != "deny" and isinstance(grants, dict) else {},
                    "scope": "session" if remember else "turn"}
        if legacy:
            return {"decision": "abort" if decision == "deny" else "approved_for_session" if remember else "approved"}
        choice = "decline" if decision == "deny" else "accept"
        if remember and params.get("kind") != "humanCommand":
            choice = "acceptForSession"
        available = params.get("availableDecisions")
        if isinstance(available, list) and choice not in available:
            choice = "decline" if "decline" in available else "cancel"
        return {"decision": choice}

    async def cancel(self, turn):
        await self.request("turn/interrupt", {"threadId": turn.session_id, "turnId": turn.native_id})

    async def steer(self, turn, text):
        result = await self.request("turn/steer", {
            "threadId": turn.session_id, "expectedTurnId": turn.native_id, "input": [{"type": "text", "text": text}],
        })
        if result.get("turnId") != turn.native_id:
            raise ExogentError("protocol_error")
