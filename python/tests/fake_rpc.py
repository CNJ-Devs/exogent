"""A local stdio peer for the ACP and App Server transport tests."""

import json
import os
import sys
from collections import deque


acp = sys.argv[1] in ("acp", "--acp")
assert acp or sys.argv[1:3] == ["app-server", "--stdio"]
trace = os.getenv("TRACE")
scenario = os.getenv("SCENARIO", "")
sequence = 0
requests = deque()


def send(flush=True, **frame):
    if acp:
        frame["jsonrpc"] = "2.0"
    print(json.dumps(frame), end="\r\n", flush=flush)


def update(kind, **extra):
    send(method="session/update", params={"sessionId": session_id, "update": {"sessionUpdate": kind, **extra}})


def item(method, **extra):
    send(method=method, params={"threadId": session_id, "turnId": turn_id, **extra})


def delta(text):
    if acp:
        update("agent_message_chunk", content={"type": "text", "text": text})
    else:
        item("item/agentMessage/delta", delta=text)


def complete(interrupted=False):
    if acp:
        send(id=prompt_id, result={"stopReason": "cancelled" if interrupted else "end_turn"})
    else:
        item("turn/completed", turn={"id": turn_id, "status": "interrupted" if interrupted else "completed",
                                     "durationMs": 15})


def approvals():
    if prompt == "unknown":
        requests.append(("unknown", "extension/unknown", {}))
    elif acp:
        choices = [{"optionId": "forever", "kind": "allow_always"}, {"optionId": "single", "kind": "allow_once"}]
        if prompt != "once-only":
            choices.append({"optionId": "local", "kind": "allow_session"})
        if prompt == "ambiguous":
            choices.append({"optionId": "single", "kind": "reject_once"})
        if prompt == "duplicate-kind":
            choices.append({"optionId": "other", "kind": "allow_session"})
        requests.append((prompt_id, "session/request_permission", {
            "sessionId": "foreign" if prompt == "stale" else session_id,
            "toolCall": {"title": "Read files", "rawInput": {"path": "./input"}},
            "options": choices,
        }))
    elif prompt == "legacy":
        requests.extend([("exec", "execCommandApproval", {"conversationId": session_id}),
                         ("patch", "applyPatchApproval", {"conversationId": session_id})])
    elif prompt == "elicitation":
        form = {"threadId": session_id, "turnId": turn_id, "mode": "form",
                "_meta": {"codex_approval_kind": "mcp_tool_call", "tool_name": "read"},
                "requestedSchema": {"type": "object", "properties": {}}}
        requests.extend([
            ("approval", "mcpServer/elicitation/request", form),
            ("url", "mcpServer/elicitation/request", {**form, "mode": "url"}),
            ("input", "mcpServer/elicitation/request",
             {**form, "requestedSchema": {"type": "object", "properties": {"data": {}}}}),
        ])
    else:
        ids = {"threadId": session_id, "turnId": "earlier" if prompt == "stale" else turn_id}
        command = {**ids, "command": "ls -l"}
        if prompt == "limited":
            command["availableDecisions"] = ["decline"]
        if prompt == "human":
            command["kind"] = "humanCommand"
        requests.append((0, "item/commandExecution/requestApproval", command))
        if prompt in ("permissions", "stale"):
            requests.extend([
                ("file", "item/fileChange/requestApproval", {**ids, "reason": "Edit"}),
                ("net", "item/permissions/requestApproval", {**ids, "permissions": {"network": {"enabled": True}}}),
            ])
    ask_next()


def ask_next():
    if requests:
        identifier, name, data = requests[0]
        send(id=identifier, method=name, params=data, flush=prompt != "ended")
        if prompt == "ended":
            complete()
    elif prompt not in ("pending", "ended"):
        complete()


def stream():
    if prompt in ("permissions", "once-only", "ambiguous", "duplicate-kind", "stale",
                  "human", "limited", "pending", "unknown", "legacy", "elicitation", "ended"):
        approvals()
        return
    if acp and prompt.startswith("stop="):
        send(id=prompt_id, result={"stopReason": prompt[5:]})
        return
    if prompt == "hold":
        delta("live")
        return
    if prompt == "crash":
        print("private crash detail", file=sys.stderr, flush=True)
        sys.exit(7)
    if prompt == "invalid":
        print("not JSON", flush=True)
        return
    if prompt == "failed":
        if acp:
            send(id=prompt_id, error={"code": -32000, "message": "private diagnostic"})
        else:
            item("turn/completed", turn={"id": turn_id, "status": "failed",
                                         "error": {"codexErrorInfo": "rateLimitExceeded", "message": "private"}})
        return
    if prompt == "malformed-terminal":
        item("turn/completed", turn={"status": "completed"})
        return
    if prompt == "terminal-only":
        item("turn/completed", turn={"id": turn_id, "status": "completed",
                                     "items": [{"type": "agentMessage", "text": "final"}],
                                     "usage": {"inputTokens": 31, "cachedInputTokens": 0}})
        return
    if acp:
        send(method="session/update", params={"sessionId": "foreign", "update": {
            "sessionUpdate": "agent_message_chunk", "content": {"type": "text", "text": "foreign"}}})
        delta(prompt)
        update("agent_thought_chunk", content={"type": "text", "text": "private thought"})
        update("tool_call", toolCallId="read", title="Read files", status="pending")
        update("tool_call_update", toolCallId="read", status="in_progress")
        update("tool_call_update", toolCallId="read", status="completed")
        update("usage_update", usage={"input_tokens": 12, "output_tokens": 0})
        delta("!")
    elif prompt != "early":
        item("item/agentMessage/delta", threadId="foreign", delta="foreign")
        item("item/agentMessage/delta", turnId="stale", delta="stale")
        item("turn/completed", turn={"id": "stale", "status": "completed"})
        item("error", willRetry=True, error={"message": "private diagnostic"})
        item("item/started", item={"id": "cmd", "type": "commandExecution"})
        item("item/completed", item={"id": "cmd", "type": "commandExecution", "exitCode": 1})
        item("item/started", item={"id": "msg", "type": "agentMessage"})
        delta(prompt)
        item("item/completed", item={"id": "msg", "type": "agentMessage", "text": prompt + "!"})
        item("thread/tokenUsage/updated", tokenUsage={"last": {"inputTokens": 3}})
        item("thread/tokenUsage/updated", tokenUsage={"total": {"inputTokens": 100}, "last": {
            "inputTokens": 43, "outputTokens": 17, "cachedInputTokens": 0, "reasoningOutputTokens": 8}})
    complete()


for line in sys.stdin:
    if trace:
        with open(trace, "a", encoding="utf-8") as log:
            log.write(line)
    frame = json.loads(line)
    assert (frame.get("jsonrpc") == "2.0") if acp else ("jsonrpc" not in frame)
    method, i, params = frame.get("method"), frame.get("id"), frame.get("params", {})
    if method is None:
        expected, _, _ = requests.popleft()
        assert expected == i
        ask_next()
    elif method == "initialize":
        if scenario == "stall":
            continue
        if scenario in ("auth", "quota", "denied"):
            send(id=i, error={"code": -32000 if scenario == "auth" else -32001,
                              "message": "Permission denied" if scenario == "denied" else scenario})
            continue
        capabilities = {
            "loadSession": 1 if scenario == "bad-load" else scenario != "no-load",
            "mcpCapabilities": None if scenario == "bad-mcp" else {
                "http": "true" if scenario == "bad-http" else scenario == "http"},
        }
        send(id=i, result={"protocolVersion": 2 if scenario == "wrong-version" else 1,
                           "agentCapabilities": [] if scenario == "bad-capabilities" else capabilities}
             if acp else {"userAgent": "fake"})
    elif method == "initialized":
        assert not acp and "id" not in frame
    elif method in ("session/new", "session/load"):
        assert acp
        if scenario == "open-failed":
            send(id=i, error={"code": -32601, "message": "Unsupported capability"})
            continue
        session_id = params.get("sessionId", "acp-session")
        if method == "session/load":
            delta("replayed")
        info = {} if method == "session/load" else {"sessionId": session_id}
        if scenario == "selector":
            info["configOptions"] = [{"id": "model-key", "category": "model"}]
        send(id=i, result=info)
    elif method in ("session/set_config_option", "session/set_model"):
        send(id=i, result={})
    elif method in ("thread/start", "thread/resume"):
        assert not acp
        session_id = params.get("threadId", "codex-thread")
        send(id=i, result={"thread": {
            "id": "different" if scenario == "wrong-id" else session_id,
            "status": {"type": "active" if scenario == "busy" else "idle"},
            "turns": [{"status": "inProgress"}] if scenario == "ongoing" else [],
        }})
    elif method in ("session/prompt", "turn/start"):
        assert params["sessionId" if acp else "threadId"] == session_id
        prompt = params["prompt" if acp else "input"][0]["text"]
        prompt_id = i
        sequence += 1
        turn_id = f"native-{sequence}"
        if not acp:
            if prompt == "early":
                delta("early")
            send(id=i, result={"turn": {"id": turn_id}})
        stream()
    elif method == "turn/steer":
        assert params["expectedTurnId"] == turn_id and params["threadId"] == session_id
        if scenario != "stall-steer":
            delta(params["input"][0]["text"])
            send(id=i, result={"turnId": turn_id})
    elif method in ("session/cancel", "turn/interrupt"):
        if acp:
            assert "id" not in frame and params["sessionId"] == session_id
        else:
            assert params == {"threadId": session_id, "turnId": turn_id}
            send(id=i, result={})
        if scenario != "ignore-cancel":
            complete(True)
    else:
        raise AssertionError(method)
