"""Translate CLI stream records and verify the final outcome."""

import asyncio
import json
import math

from ._quota_adapters.claude import parse_claude_rate_limit_event
from ._quota_adapters.cursor import parse_cursor_quota_limit_observation
from .core import (
    CliEnvelopeReader, classify_cli_error, failure, first_non_null, first_string, recognize_cli_error, verify_cli_output,
)


def _obj(value):
    return value if isinstance(value, dict) else {}


def _metric(*values, integer=False):
    for value in values:
        if type(value) not in (int, float) or not 0 <= value < math.inf:
            continue
        if not integer:
            return value
        if value < 2**53 and int(value) == value:
            return int(value)


def read_usage(record: dict) -> dict:
    usage = record["usage"] if isinstance(record.get("usage"), dict) else record
    v = usage.get
    metrics = {
        "inputTokens": _metric(v("inputTokens"), v("input_tokens"), v("prompt_tokens"), integer=True),
        "cachedInputTokens": _metric(v("cachedInputTokens"), v("cached_input_tokens"), v("cacheReadInputTokens"),
                                     v("cache_read_input_tokens"), v("cacheReadTokens"),
                                     _obj(v("input_tokens_details")).get("cached_tokens"), integer=True),
        "outputTokens": _metric(v("outputTokens"), v("output_tokens"), v("completion_tokens"), integer=True),
        "reasoningTokens": _metric(v("reasoningTokens"), v("reasoning_tokens"), v("reasoning_output_tokens"),
                                   _obj(v("output_tokens_details")).get("reasoning_tokens"), integer=True),
        "durationMs": _metric(record.get("durationMs"), record.get("duration_ms"), v("durationMs"), v("duration_ms")),
        "ttftMs": _metric(record.get("ttftMs"), record.get("ttft_ms"), v("ttftMs"), v("ttft_ms"),
                          v("time_to_first_token_ms")),
    }
    return {k: n for k, n in metrics.items() if n is not None}


def extract_usage(record: dict) -> dict:
    if record.get("type") == "step_finish":
        tokens = _obj(record.get("part")).get("tokens")
        if not isinstance(tokens, dict):
            tokens = record.get("tokens")
        if isinstance(tokens, dict):
            metrics = read_usage({"inputTokens": tokens.get("input"), "outputTokens": tokens.get("output"),
                                  "reasoningTokens": tokens.get("reasoning"),
                                  "cachedInputTokens": _obj(tokens.get("cache")).get("read")})
            return {"kind": "step", "raw": tokens, "metrics": metrics}
    raw = record["usage"] if isinstance(record.get("usage"), dict) else record
    return {"kind": "snapshot", "raw": raw, "metrics": read_usage(record)}


def _tool_denial(record):
    # The operation's own diagnostic can describe a recoverable failure.
    keys = ("permission_denials", "denied_actions", "denied", "permission_denied")
    controls = {k: record[k] for k in keys if k in record}
    check = verify_cli_output({"exitCode": 0, "envelope": {"ok": True, **controls}})
    if not check["ok"]:
        return check["error"]
    for key in ("status", "subtype", "code"):
        if isinstance(record.get(key), str):
            marker = verify_cli_output({"exitCode": 0, "envelope": {"type": record[key]}})
            if not marker["ok"] and marker["error"]["code"] == "permission_denied":
                return marker["error"]


def _read_message(record, sink):
    kind = record.get("type")
    if kind == "stream_event" and isinstance(record.get("event"), dict):
        event = record["event"]
        text = _obj(event.get("delta")).get("text")
        if event.get("type") == "content_block_delta" and isinstance(text, str):
            sink.delta(text)
        return True
    if kind not in ("assistant", "user") or not isinstance(record.get("message"), dict):
        return False
    message = record["message"]
    content, item_id = message.get("content"), first_string(message.get("id"))
    if kind == "assistant" and isinstance(content, str):
        sink.message(content, item_id)
    if isinstance(content, list):
        parts = []
        for block in content:
            if not isinstance(block, dict):
                continue
            if kind == "assistant" and block.get("type") == "text" and isinstance(block.get("text"), str):
                parts.append(block["text"])
            if kind == "assistant" and block.get("type") == "tool_use":
                sink.tool(block.get("id"), block.get("name"), "started")
            if block.get("type") == "tool_result":
                sink.tool(block.get("tool_use_id"), block.get("name"), "failed" if block.get("is_error") else "completed")
        if parts:
            sink.message("\n".join(parts), item_id)
    return True


def _read_codex(record, sink):
    if not isinstance(record.get("item"), dict) or not (first_string(record.get("type")) or "").startswith("item."):
        return False
    item = record["item"]
    item_id, kind = first_string(item.get("id"), item.get("call_id")), item.get("type")
    if kind in ("agent_message", "message"):
        if isinstance(item.get("delta"), str):
            sink.delta(item["delta"])
        elif first_string(item.get("text")):
            sink.message(item["text"], item_id)
    elif kind in ("reasoning", "todo_list"):
        sink.progress("Reasoning" if kind == "reasoning" else "Plan updated")
    elif item_id and record["type"] != "item.updated":
        failed = item.get("status") in ("failed", "error") or (
            type(item.get("exit_code")) in (int, float) and item["exit_code"] != 0
        )
        phase = "started" if record["type"] == "item.started" else "failed" if failed else "completed"
        sink.tool(item_id, first_string(item.get("tool"), item.get("name"), kind), phase)
    return True


def _read_opencode(record, sink):
    kind, part = record.get("type"), _obj(record.get("part"))
    if kind == "text" and isinstance(part.get("text"), str):
        sink.result_part(part["text"])
    elif kind == "tool_use":
        status = _obj(part.get("state")).get("status")
        phase = "failed" if status == "error" else "completed" if status == "completed" else "started"
        sink.tool(first_string(part.get("callID"), part.get("id")), part.get("tool"), phase)
    elif kind == "step_finish":
        if part.get("reason") == "error":
            sink.fail(first_non_null(part.get("error"), part.get("message")))
        usage = extract_usage(record)
        if usage["kind"] == "step":
            sink.add_usage(usage["metrics"])
    else:
        return False
    return True


def read_event(kind, record, sink):
    if kind == "codex":
        return _read_codex(record, sink)
    if kind == "opencode":
        return _read_opencode(record, sink)
    if kind == "claude":
        if record.get("type") == "rate_limit_event":
            notify = getattr(sink, "quota_observation", None)
            if notify is not None:
                observation = parse_claude_rate_limit_event(record)
                if observation is not None:
                    notify(observation)
            return True
        return _read_message(record, sink)
    if kind == "cursor":
        if record.get("type") == "thinking":
            return True
        if record.get("type") == "tool_call":
            name = first_string(record.get("name"), next(iter(_obj(record.get("tool_call"))), None))
            failed = record.get("subtype") == "failed" or record.get("is_error") or record.get("error")
            phase = "started" if record.get("subtype") == "started" else "failed" if failed else "completed"
            sink.tool(first_string(record.get("call_id"), record.get("id")), name, phase)
            return True
        # Unified grok 2.0 --include-partial-messages streams assistant text deltas with timestamp_ms
        # before emitting the assembled assistant message without timestamp_ms.
        if (record.get("type") == "assistant" and type(record.get("timestamp_ms")) in (int, float)
                and isinstance(record.get("message"), dict)):
            content = record["message"].get("content")
            if isinstance(content, str):
                sink.delta(content)
                return True
            if isinstance(content, list):
                for block in content:
                    if not isinstance(block, dict):
                        continue
                    if block.get("type") == "text" and isinstance(block.get("text"), str):
                        sink.delta(block["text"])
                    if block.get("type") == "tool_use":
                        sink.tool(block.get("id"), block.get("name"), "started")
                    if block.get("type") == "tool_result":
                        sink.tool(
                            block.get("tool_use_id"), block.get("name"),
                            "failed" if block.get("is_error") else "completed",
                        )
                return True
        if _read_message(record, sink):
            return True
        notify = getattr(sink, "quota_observation", None)
        if notify is not None:
            observation = parse_cursor_quota_limit_observation(record)
            if observation is not None:
                notify(observation)
        return False
    return _read_message(record, sink)


class TurnOutput:
    def __init__(self, adapter, turn_id, emit, identify, on_quota_observation=None):
        self.turn_id = turn_id
        self.emit = emit
        self.identify = identify
        self.on_quota_observation = on_quota_observation
        self.adapter_kind = getattr(adapter, "kind", None)
        self.read_event = getattr(adapter, "read_event", None)
        self.parse_quota_observation = getattr(adapter, "parse_quota_observation", None)
        self.plain = getattr(adapter, "accepts_plain_text", False)
        self.reconnect_notice = getattr(adapter, "is_reconnect_notice", None)
        self.reader = CliEnvelopeReader()
        self.tools = {}
        self.usage = {}
        self.output = ""
        self.item_id = self.envelope = self.error = None
        self.streaming = self.has_parts = self.saw_record = self.reconnecting = self.failed_step = False
        self.observed_error_quota = False

    def _emit(self, kind, **fields):
        self.emit({"type": kind, "turnId": self.turn_id, **fields})

    def _text(self, text):
        if text:
            self._emit("output_delta", delta=text)

    def delta(self, text):
        self.output = (self.output if self.streaming else "") + text
        self.streaming = True
        self._text(text)

    def result_part(self, text):
        self.has_parts = True
        self.delta(text)

    def message(self, text, item_id=None):
        same = self.streaming or (item_id is not None and item_id == self.item_id)
        self._text(text.removeprefix(self.output) if same else text)
        self.output, self.item_id, self.streaming = text, item_id, False

    def progress(self, message):
        self._emit("progress", message=message)

    def fail(self, diagnostic):
        self.failed_step = True
        self.error = self.error or recognize_cli_error(diagnostic)

    def tool(self, call_id, name, phase):
        if not first_string(call_id):
            return
        name = first_string(name, self.tools.get(call_id)) or "tool"
        if phase == "started":
            self.tools[call_id] = name
        else:
            self.tools.pop(call_id, None)
        self._emit("tool_event", toolCallId=call_id, toolName=name, phase=phase)

    def add_usage(self, usage):
        for key, value in usage.items():
            self.usage[key] = self.usage.get(key, 0) + value

    def quota_observation(self, observation):
        if self.on_quota_observation is None:
            return
        try:
            self.on_quota_observation(observation)
        except (Exception, asyncio.CancelledError):
            # Passive telemetry hooks must never corrupt, cancel, or abort the turn event stream.
            pass

    def _observe_quota(self, value, *, error_scoped=False):
        if self.on_quota_observation is None or self.parse_quota_observation is None:
            return
        if error_scoped and self.observed_error_quota:
            return
        try:
            observation = self.parse_quota_observation(value)
        except Exception:
            return
        if observation is None:
            return
        if error_scoped:
            self.observed_error_quota = True
        self.quota_observation(observation)

    def line(self, line: str):
        if not line.strip() and not self.reader.pending and not self.streaming:
            return
        record = self.reader.line(line)
        if record == "text":
            if self.plain and not self.saw_record:
                self.delta(("\n" if self.streaming else "") + line)
        elif record == "invalid":
            self.error = self.error or failure("protocol_error")
        elif record is not None:
            self.record(record)

    def record(self, record: dict):
        # Route passive Claude rate-limit telemetry before terminal verification, identity, or usage mutation.
        if self.adapter_kind == "claude" and record.get("type") == "rate_limit_event":
            self._observe_quota(record)
            return
        if not self.saw_record and self.plain:
            self.output, self.streaming = "", False
        self.saw_record = True
        part = _obj(record.get("part"))
        session_id = first_string(
            record.get("thread_id"), record.get("session_id"), record.get("sessionId"),
            record.get("sessionID"), record.get("conversation_id"), record.get("chat_id"),
            _obj(record.get("thread")).get("id"), part.get("sessionID"), part.get("session_id"),
        )
        if session_id:
            self.identify(session_id)
        self.usage.update(read_usage(record))
        kind = record.get("type")
        if kind in ("tool_call", "tool_use", "tool_result", "tool_event"):
            self.error = self.error or _tool_denial(record)
            if kind == "tool_event":
                if record.get("phase") in ("started", "completed", "failed"):
                    self.tool(record.get("toolCallId"), record.get("toolName"), record["phase"])
            elif self.read_event:
                self.read_event(record, self)
            return
        verdict = verify_cli_output({"exitCode": 0, "envelope": record})
        if not verdict["ok"]:
            if self.reconnect_notice and self.reconnect_notice(record):
                self.reconnecting = True
                return self.progress("Reconnecting")
            # Incomplete metadata lacks a success marker. Invalid controls still veto completion.
            if (verdict["error"]["code"] != "protocol_error" or kind == "result"
                    or not verify_cli_output({"exitCode": 0, "envelope": {"ok": True, **record}})["ok"]):
                self._observe_quota(record, error_scoped=True)
                self.error = self.error or verdict["error"]
                return
        if self.read_event and self.read_event(record, self):
            return
        if kind in ("turn.started", "turn_started"):
            self.envelope, self.has_parts, self.streaming, self.output = None, False, False, ""
        elif kind in ("thread.started", "system", "user", "step_start"):
            return
        elif kind == "progress":
            if isinstance(record.get("message"), str):
                self.progress(record["message"])
        elif kind in ("output_delta", "text_delta"):
            if isinstance(record.get("delta"), str):
                self.delta(record["delta"])
        elif verdict["ok"]:
            self.envelope, self.reconnecting = record, False
            for key in ("structured_output", "result", "response", "output", "text"):
                value = record.get(key)
                if value is not None:
                    text = value if isinstance(value, str) else json.dumps(value, ensure_ascii=False, separators=(",", ":"))
                    if not self.output:
                        self._text(text)
                    self.output = text
                    break

    def finish(self, exit_code, stderr=""):
        def failed(error):
            if not self.observed_error_quota and isinstance(stderr, str) and stderr.strip():
                self._observe_quota(stderr, error_scoped=True)
            return {"type": "error", "turnId": self.turn_id, "error": error}

        if self.error:
            return failed(self.error)
        if self.failed_step:
            return failed(classify_cli_error(stderr))
        if self.reader.pending:
            return failed(failure("protocol_error"))
        if self.reconnecting and (exit_code == 0 or not stderr.strip()):
            return failed(failure("transient_network"))
        envelope = self.envelope
        if envelope is None and (self.has_parts or (self.plain and not self.saw_record)):
            envelope = {"result": self.output}
        verdict = verify_cli_output({"exitCode": exit_code, "stderr": stderr, "envelope": envelope})
        if verdict["ok"] and self.output.lstrip().startswith("{"):
            verdict = verify_cli_output({"exitCode": exit_code, "envelope": {"result": self.output}})
        if not verdict["ok"]:
            return failed(verdict["error"])
        event = {"type": "turn_completed", "turnId": self.turn_id}
        if self.output:
            event["output"] = self.output
        if self.usage:
            event["usage"] = self.usage
        return event
