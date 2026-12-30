from ._jsonrpc import JsonRpc
from .adapters import read_usage
from .contracts import CLIENT_INFO
from .core import ExogentError, HandshakeCapabilityError, failure, first_string


def _mcp_server(server):
    def entries(key):
        return [{"name": k, "value": v} for k, v in server.get(key, {}).items()]

    if server["type"] == "stdio":
        return {"name": server["name"], "command": server["command"],
                "args": server.get("args", []), "env": entries("env")}
    return {"name": server["name"], "type": "http", "url": server["url"],
            "headers": entries("headers")}


def _outcome(options, decision):
    cancelled = {"outcome": {"outcome": "cancelled"}}
    if decision not in ("allow_once", "allow_session") or not isinstance(options, list):
        return cancelled
    choices = {}
    ids = set()
    for option in options:
        if not isinstance(option, dict):
            return cancelled
        kind, identifier = option.get("kind"), option.get("optionId")
        if (not isinstance(kind, str) or not isinstance(identifier, str)
                or not identifier.strip() or identifier in ids):
            return cancelled
        ids.add(identifier)
        choices[kind] = None if kind in choices else identifier
    # ACP allow_always can outlive the session. Narrow a session grant to one use.
    selected = choices.get(decision, choices.get("allow_once"))
    return {"outcome": {"outcome": "selected", "optionId": selected}} if selected else cancelled


class Acp(JsonRpc):
    transport = "acp-v1"
    versioned = True
    capabilities = {
        "oneshot": True, "session": True, "midTurnSteer": False, "interactivePermission": True,
        "nativeCancel": True, "outputSchema": False, "ephemeral": False, "supportedEfforts": [],
    }

    def request_error(self, reason):
        if isinstance(reason, dict):
            if reason.get("code") == -32000:
                return ExogentError("needs_auth")
            if reason.get("code") == -32002:
                return ExogentError("session_gone")
        return super().request_error(reason)

    async def initialize(self):
        hello = await self.request("initialize", {
            "protocolVersion": 1, "clientCapabilities": self.config.get("clientCapabilities", {}),
            "clientInfo": CLIENT_INFO,
        })
        version = hello.get("protocolVersion")
        capabilities = hello.get("agentCapabilities", {})
        if type(version) not in (int, float) or version != 1 or not isinstance(capabilities, dict):
            raise ExogentError("protocol_error")
        mcp = capabilities.get("mcpCapabilities", {})
        load = capabilities.get("loadSession", False)
        if not isinstance(mcp, dict) or type(load) is not bool or type(mcp.get("http", False)) is not bool:
            raise ExogentError("protocol_error")
        if self.config.get("sessionId") and not load:
            raise HandshakeCapabilityError("loadSession")
        servers = self.config["options"].get("attachMcpServers", [])
        if any(server["type"] == "http" for server in servers) and not mcp.get("http"):
            raise HandshakeCapabilityError("MCP HTTP")

    async def open(self, ephemeral: bool) -> str:
        saved = self.config.get("sessionId")
        servers = self.config["options"].get("attachMcpServers", [])
        params = {"cwd": self.config["cwd"], "mcpServers": [_mcp_server(s) for s in servers]}
        if saved:
            params["sessionId"] = saved
        info = await self.request("session/load" if saved else "session/new", params)
        session_id = info.get("sessionId")
        if session_id is None:
            session_id = saved
        if not isinstance(session_id, str) or not session_id.strip() or (saved and saved != session_id):
            raise ExogentError("protocol_error")
        model = self.config["profile"].get("model", self.config.get("model"))
        if model:
            options = info.get("configOptions")
            if not isinstance(options, list):
                options = []
            selector = next((o for o in options if isinstance(o, dict)
                             and (o.get("category") == "model" or o.get("id") == "model")), {})
            if isinstance(selector.get("id"), str):
                await self.request("session/set_config_option", {
                    "sessionId": session_id, "configId": selector["id"], "value": model,
                })
            else:
                await self.request("session/set_model", {"sessionId": session_id, "modelId": model})
        return session_id

    async def submit(self, turn):
        # The reply ends the turn. Settle it before dispatching any later frames in the same read.
        self.start_request("session/prompt", {
            "sessionId": turn.session_id, "prompt": [{"type": "text", "text": turn.input["prompt"]}],
        }, lambda result: self._finish(turn, result), self.config.get("timeoutMs", 1_800_000))

    def _finish(self, turn, result):
        if turn is not self.session.active:
            return
        if isinstance(result, ExogentError):
            turn.fail(result)
            return
        turn.usage.update(read_usage(result))
        reason = result.get("stopReason")
        if reason == "end_turn":
            turn.complete()
        elif reason == "refusal":
            turn.fail(failure("permission_denied"))
        elif reason in ("max_tokens", "max_turn_requests", "cancelled"):
            turn.fail(failure("process_failed"))
        else:
            turn.fail(failure("protocol_error"))

    def notification(self, turn, method, params):
        update = params.get("update")
        if (method != "session/update" or params.get("sessionId") != turn.session_id
                or not isinstance(update, dict)):
            return
        kind = update.get("sessionUpdate")
        if kind == "agent_message_chunk":
            content = update.get("content")
            if isinstance(content, dict) and content.get("type") == "text" and isinstance(content.get("text"), str):
                turn.delta(content["text"])
        elif kind in ("tool_call", "tool_call_update"):
            tool_id = first_string(update.get("toolCallId"))
            status = update.get("status")
            phase = status if status in ("completed", "failed") else "started"
            if tool_id and (phase != "started" or tool_id not in turn.tools):
                name = first_string(update.get("name"), update.get("title"), update.get("kind"))
                turn.tool(tool_id, name, phase)
        elif kind == "agent_thought_chunk":
            turn.progress("Reasoning")
        elif kind in ("plan", "plan_update"):
            turn.progress("Plan updated")
        elif kind == "progress":
            turn.progress(first_string(update.get("message"), update.get("title")) or "Working")
        elif kind == "usage_update":
            turn.usage.update(read_usage(update))
        elif kind == "error":
            raise self.request_error(update.get("error", update))

    async def approval(self, turn, frame):
        if frame["method"] != "session/request_permission":
            return None
        params = frame["params"]
        tool = params.get("toolCall")
        decision = "deny"
        if turn and params.get("sessionId") == turn.session_id and isinstance(tool, dict):
            name = first_string(tool.get("name"), tool.get("title"), tool.get("kind")) or "tool"
            description = first_string(tool.get("title"), tool.get("description")) or name
            decision = await turn.permission(frame, name, description)
        return _outcome(params.get("options"), decision)

    async def cancel(self, turn):
        self.notify("session/cancel", {"sessionId": turn.session_id})
