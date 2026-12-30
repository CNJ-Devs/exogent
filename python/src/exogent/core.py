import json
import re

from .contracts import ERROR_CODES, EXECUTION_MODES, ErrorCode, ErrorPayload

_MESSAGES = {
    "needs_auth": "Authentication required.",
    "quota_exhausted": "Usage limit reached.",
    "session_gone": "Session unavailable.",
    "permission_denied": "Permission denied.",
    "model_unsupported": "Model unavailable.",
    "context_overflow": "Context limit exceeded.",
    "transient_network": "Temporary network failure.",
    "unsupported_capability": "Requested capability unavailable.",
    "process_failed": "Executor process failed.",
    "protocol_error": "Invalid executor response.",
    "cancelled": "Turn cancelled.",
}


def failure(code: ErrorCode, retryable=None) -> ErrorPayload:
    return {"code": code, "message": _MESSAGES[code],
            "retryable": retryable if isinstance(retryable, bool) else code == "transient_network"}


def untrusted_workspace():
    return {**failure("permission_denied"), "message": "Run from a trusted Git repository or worktree."}


class ExogentError(Exception):
    def __init__(self, code: ErrorCode, retryable=None):
        self.code = code
        self.retryable = failure(code, retryable)["retryable"]
        super().__init__(_MESSAGES[code])

    def as_dict(self) -> ErrorPayload:
        return {"code": self.code, "message": str(self), "retryable": self.retryable}


class UnsupportedCapabilityError(ExogentError):
    def __init__(self, capability):
        super().__init__("unsupported_capability")
        self.capability = capability
        self.args = (f"Unsupported capability: {capability}",)


class HandshakeCapabilityError(UnsupportedCapabilityError):
    """Only a well-formed handshake can prove that a fallback is eligible."""


def assert_capabilities(capabilities, request):
    mode = request.get("executionMode", "auto")
    if mode not in EXECUTION_MODES or not (
        capabilities["oneshot"] or capabilities["session"] if mode == "auto" else capabilities[mode]
    ):
        raise UnsupportedCapabilityError(mode)
    for key in ("midTurnSteer", "interactivePermission", "nativeCancel", "outputSchema", "ephemeral"):
        value = request.get(key)
        if (value or isinstance(value, dict)) and not capabilities[key]:
            raise UnsupportedCapabilityError(key)
    if request.get("effort") is not None and request["effort"] not in capabilities["supportedEfforts"]:
        raise UnsupportedCapabilityError(f"effort={request['effort']}")


def first_string(*values):
    return next((v for v in values if isinstance(v, str) and v), None)


def first_non_null(*values):
    return next((value for value in values if value is not None), None)


def _structured(value, depth=0):
    if depth > 4:
        return None
    if isinstance(value, ExogentError):
        return failure(value.code, value.retryable)
    if isinstance(value, dict):
        if value.get("code") in ERROR_CODES:
            return failure(value["code"], value.get("retryable"))
        return _structured(value.get("error"), depth + 1) or _structured(value.get("data"), depth + 1)
    if value in ERROR_CODES:
        return failure(value)


_HTTP_STATUS = re.compile(r"[45][0-9]{2}")


def _scalar_text(value):
    # Integral JSON numbers have the same wire semantics with and without a decimal point.
    if type(value) is float and value.is_integer():
        return str(int(value))
    return str(value) if type(value) in (str, int, float) or isinstance(value, Exception) else ""


def _diagnostic(value, depth=0):
    if not isinstance(value, dict):
        return _scalar_text(value)
    if depth > 3:
        return ""
    parts = []
    for key in ("code", "status", "statusCode", "status_code", "subtype", "message", "detail", "error", "data"):
        text = _diagnostic(value.get(key), depth + 1)
        if key.startswith(("code", "status")) and _HTTP_STATUS.fullmatch(text):
            text = "HTTP " + text
        if text:
            parts.append(text)
    return " ".join(parts)


def recognize_cli_error(value):
    structured = _structured(value)
    if structured:
        return structured
    # Diagnostics can contain credentials and prompts. Only public messages leave this boundary.
    text = re.sub(r"[_-]+", " ", re.sub(r"\x1b\[[0-9;]*m", "", _diagnostic(value))).strip().lower()
    if re.search(r"\b(?:not inside a trusted (?:directory|workspace)|(?:directory|workspace) is not trusted|"
                 r"skip git repo check was not specified)\b", text):
        return untrusted_workspace()
    match = re.search(r"(?:^|\b(?:http(?:/\d(?:\.\d)?)?|status(?: ?code)?|code|error)\s*[:=]?\s*)"
                      r"([45]\d\d)\b|\(\s*([45]\d\d)\s*\)", text)
    http = (match[1] or match[2]) if match else None
    if http == "401" or re.search(
        r"\b(?:unauthenticated|unauthorized|not (?:logged in|authenticated)|invalid api key|"
        r"authentication (?:failed|required)|(?:log ?in|sign in) required|please (?:run /?login|log ?in|sign in)|"
        r"expired (?:token|credentials)|token (?:has )?expired)\b", text
    ):
        return failure("needs_auth")
    if http == "403" or re.search(r"\b(?:forbidden|access denied|permission denied|not authorized|eacces|eperm)\b", text):
        return failure("permission_denied")
    if re.search(r"\b(?:quota|usage limit|insufficient credits)\b", text):
        return failure("quota_exhausted")
    if http == "429" or re.search(r"\b(?:rate limit(?:ed)?|too many requests)\b", text):
        return failure("quota_exhausted", True)
    if re.search(r"\b(?:(?:session|thread)\b.{0,100}\b(?:deleted|gone|not found|archived|does not exist|expired)|"
                 r"no rollout found|missing rollout)\b", text):
        return failure("session_gone")
    if re.search(r"\b(?:context (?:length|window|limit|overflow)|too many tokens|prompt (?:is )?too long)\b", text):
        return failure("context_overflow")
    if re.search(r"\b(?:unsupported model|unknown model|model\b.{0,100}\b(?:not (?:supported|available|found)|"
                 r"unsupported|does not (?:exist|support)))\b", text):
        return failure("model_unsupported")
    if re.search(r"\b(?:unsupported (?:capability|option|flag)|unknown (?:option|flag)|unrecognized arguments?)\b", text):
        return failure("unsupported_capability")
    if http in ("502", "503", "504") or re.search(
        r"\b(?:network|econnrefused|econnreset|enotfound|eai again|etimedout|timed out|connection reset|no such host)\b", text
    ):
        return failure("transient_network")
    if re.search(r"\b(?:protocol error|(?:invalid|malformed) (?:json|envelope)|unexpected end of json)\b", text):
        return failure("protocol_error")


def classify_cli_error(value) -> ErrorPayload:
    return recognize_cli_error(value) or failure("process_failed")


def resolve_flag(per_call, profile, default):
    return per_call if per_call is not None else profile if profile is not None else default


def flag_value(name, value):
    if not value.startswith("-"):
        return [name, value]
    return [name + ("" if re.fullmatch(r"-[^-]", name) else "=") + value]


def split_args(args=None):
    args = list(args or ())
    index = args.index("--") if "--" in args else len(args)
    return args[:index], args[index:]


def _merge_flags(extra, managed, flags, bind):
    by_name = {}
    for group, flag in enumerate(flags):
        for name in flag["names"]:
            if name in by_name:
                raise TypeError(f"Ambiguous option {name}")
            by_name[name] = group

    def lookup(token):
        group = by_name.get(token.partition("=")[0])
        if group is None and bind and re.match(r"^-[^-]-", token):
            short = by_name.get(token[:2])
            if short is not None and flags[short]["takesValue"]:
                return short
        return group

    chunks, last = [], {}
    # Each source must supply its own operands, even for options that will be replaced.
    for args, override in ((extra, False), (managed, True)):
        tokens = iter(args)
        for token in tokens:
            group = lookup(token)
            chunk = [token]
            if group is not None:
                if flags[group]["takesValue"] and token in flags[group]["names"]:
                    value = next(tokens, None)
                    if value is None or lookup(value) is not None:
                        raise TypeError(f"Missing value for {token}")
                    chunk = flag_value(token, value) if bind else [token, value]
                if override:
                    last[group] = chunk
            chunks.append((group, chunk))
    return [s for group, chunk in chunks if last.get(group, chunk) is chunk for s in chunk]


def deduplicate_flags(args, flags):
    before, tail = split_args(args)
    return _merge_flags([], before, flags, False) + tail


def compose_flags(extra, managed, flags, positionals=()):
    if "--" in managed:
        raise TypeError("Unexpected option terminator in managed flags")
    before, tail = split_args(extra)
    if positionals and not tail:
        tail = ["--"]
    return _merge_flags(before, managed, flags, True) + tail + list(positionals)


def _invalid_constant(value):
    raise ValueError(value)


def decode_json(text):
    return json.loads(text, parse_constant=_invalid_constant)


def parse_cli_envelope(value):
    if isinstance(value, dict):
        return value
    if isinstance(value, str) and value.lstrip().startswith("{"):
        try:
            return decode_json(value)
        except (ValueError, RecursionError):
            return None


class CliEnvelopeReader:
    def __init__(self):
        self.lines = []
        self.depth = 0

    @property
    def pending(self):
        return bool(self.lines)

    def line(self, line):
        if not self.pending:
            if not line.lstrip().startswith("{"):
                return "text"
            single = parse_cli_envelope(line)
            if single is not None:
                return single
            if not re.match(r'^\s*\{\s*(?:"|$)', line):
                return "invalid"

        quoted = False
        chars = iter(line)
        for c in chars:
            if quoted and c == "\\":
                next(chars, None)
            elif c == '"':
                quoted = not quoted
            elif not quoted and c in "{}":
                self.depth += 1 if c == "{" else -1
        self.lines.append(line)
        if not quoted and self.depth > 0:
            return None
        result = parse_cli_envelope("\n".join(self.lines))
        self.lines.clear()
        self.depth = 0
        return "invalid" if result is None else result


def parse_cli_envelopes(stdout):
    reader = CliEnvelopeReader()
    lines = re.split(r"\r\n?|\n", stdout)
    start = 0
    records = []
    for i, line in enumerate(lines):
        record = reader.line(line)
        if record is None and i < len(lines) - 1:
            continue
        if isinstance(record, dict):
            records.append(record)
        else:
            # Recover complete NDJSON rows inside an interrupted outer frame only.
            for row in lines[start + 1:i + 1]:
                recovered = parse_cli_envelope(row)
                if recovered is not None:
                    records.append(recovered)
        start = i + 1
    return records


def _nonempty(value):
    if isinstance(value, str):
        return bool(value.strip())
    if isinstance(value, list):
        return bool(value)
    return value is not None and value is not False


def _field(value):
    return value.strip().lower() if isinstance(value, str) else ""


def _inspect(data, depth):
    controls = ("is_error", "isError", "ok", "success", "permission_denied", "denied")
    if depth > 6 or any(key in data and type(data[key]) is not bool for key in controls):
        return failure("protocol_error")
    markers = [_field(data.get(k)) for k in ("status", "type", "subtype")]
    if (any(_nonempty(data.get(k)) for k in ("denied_actions", "permission_denials", "permission_denied", "denied"))
            or any(re.fullmatch(r"(?:error[_-])?(?:denied|permission[_-]denied)", m) for m in markers)):
        return failure("permission_denied")
    for code in (data.get("code"), *markers):
        if code in ERROR_CODES:
            return failure(code, data.get("retryable"))
    # A nested status may describe the caller's task verdict, independent of CLI success.
    terminal = markers if not depth else markers[1:]
    failed = (
        any(_HTTP_STATUS.fullmatch(_scalar_text(data.get(k))) for k in ("code", "status", "statusCode", "status_code"))
        or data.get("is_error") or data.get("isError") or data.get("ok") is False or data.get("success") is False
        or any(re.fullmatch(r"error(?:[_-].*)?|turn[._]failed", m) for m in markers)
        or any(m in ("failed", "failure", "cancelled", "canceled", "timed_out", "timeout", "blocked",
                     "aborted", "incomplete", "partial", "rejected") for m in terminal)
        or _nonempty(data.get("error")) or _nonempty(data.get("errors"))
    )
    if failed:
        errors = data.get("errors")
        reason = recognize_cli_error(data) or recognize_cli_error(errors[0] if isinstance(errors, list) and errors else errors)
        if reason:
            return reason
    for key in ("result", "response", "structured_output"):
        inner = parse_cli_envelope(data.get(key))
        if inner is not None:
            error = _inspect(inner, depth + 1)
            if error:
                return error
    if failed:
        return classify_cli_error(first_non_null(data.get("result"), data.get("response")))


def verify_cli_output(output):
    data = parse_cli_envelope(output.get("envelope"))
    error = _inspect(data, 0) if data is not None else None
    if error:
        return {"ok": False, "error": error}
    if type(output.get("exitCode")) not in (int, float) or output["exitCode"] != 0:
        return {"ok": False, "error": classify_cli_error(output.get("stderr"))}
    if data and (
        data.get("ok") or data.get("success")
        or _field(data.get("status")) in ("completed", "success", "succeeded")
        or _field(data.get("type")) in ("turn.completed", "turn_completed")
        or _field(data.get("subtype")) == "success"
        or any(_nonempty(data.get(k)) for k in ("result", "response", "text", "structured_output"))
    ):
        return {"ok": True}
    return {"ok": False, "error": failure("protocol_error")}
