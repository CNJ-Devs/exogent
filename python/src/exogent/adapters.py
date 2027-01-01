"""Local workspace checks, built-in CLI adapters, read-only probes, and dynamic model discovery."""

import os
import re
import stat
from copy import deepcopy
from dataclasses import dataclass
from pathlib import Path

from ._invocation import (
    BUILDERS, claude_stream_args, codex_mcp_args, codex_profile_args, cursor_supported_efforts, custom_template,
    resolve_cursor_command,
)
from ._output import TurnOutput, extract_usage, read_event, read_usage
from ._probe import (
    clear_cli_help_cache, merge_probe_env, probe_cli_help_async, probe_cli_help_outcome_async,
    probe_cli_help_outcome_sync, probe_cli_help_sync, resolve_executable_path,
    strip_ansi, strip_zero_width,
)
from ._quota import (
    QuotaObservation, QuotaObservationStatus, QuotaWindow, quota_unsupported, validate_quota_options,
)
from ._quota_adapters import PASSIVE_QUOTA_PARSERS, QUOTA_PROBERS
from ._quota_adapters.antigravity import parse_antigravity_quota_json, parse_antigravity_quota_text
from ._quota_adapters.claude import parse_claude_auth_quota, parse_claude_rate_limit_event as _parse_claude_rate_limit_event
from ._quota_adapters.codex import parse_codex_rate_limits
from ._quota_adapters.cursor import (
    parse_cursor_quota_json, parse_cursor_quota_limit_observation as _parse_cursor_quota_limit_observation,
    parse_cursor_quota_text,
)
from ._quota_adapters.opencode import parse_opencode_usage_stats
from .contracts import AdapterCapabilities
from .core import (
    classify_cli_error, failure, first_non_null, parse_cli_envelopes, recognize_cli_error,
    untrusted_workspace, verify_cli_output,
)

_DEFAULT_LIST_MODELS_TIMEOUT_MS = 10_000
_LIST_MODELS_OUTPUT_LIMIT = 512 * 1024
_CURSOR_API_KEY_VARS = ("CURSOR_API_KEY", "GROK_BUILD_API_KEY", "XAI_API_KEY")
_CURSOR_NO_LOGIN = re.compile(
    r"\b(?:not (?:logged in|authenticated)|(?:log ?in|sign in) required|please (?:run /?login|log ?in|sign in))\b",
    re.I,
)
_CURSOR_REJECTED_AUTH = re.compile(
    r"\b(?:http\s*40[13]|401|403|invalid (?:api )?(?:key|token|credentials?)|"
    r"api key (?:is )?(?:invalid|expired|revoked|rejected)|bad (?:api )?key|"
    r"authentication failed|auth(?:entication)? (?:error|rejected|denied)|failed to authenticate|"
    r"unauthorized|unauthenticated|forbidden|access denied|permission denied|not authorized|revoked|expired)\b",
    re.I,
)
_AGY_EMBEDDED_TIER = re.compile(r"-(none|low|medium|high|xhigh|max)$", re.I)
_AGY_STATUS_LINE = re.compile(
    r"^(?:fetching|loading|available models|no models|usage:|error:|warning:|tip:|note:|info:)\b",
    re.I,
)
_AGY_CLEAN_MODEL_ID = re.compile(r"^[a-z0-9][a-z0-9._:/-]*[a-z0-9]$", re.I)
_CURSOR_STATUS_LINE = re.compile(
    r"^(?:available models|default model:|you are logged in|loading\b|fetching\b|tip:|usage:|error:|warning:|[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏])",
    re.I,
)


def parse_antigravity_models(lines):
    models, seen = [], set()
    for raw_line in lines:
        line = strip_ansi(raw_line).strip()
        if not line or _AGY_STATUS_LINE.search(line) or line.endswith("..."):
            continue
        model_id, label = "", ""
        if "\t" in line:
            left, right = line.split("\t", 1)
            model_id, label = left.strip(), right.strip()
            if not _AGY_CLEAN_MODEL_ID.fullmatch(model_id):
                continue
        else:
            match = re.match(r"^(\S+)(?:\s+(.+))?$", line)
            if not match:
                continue
            token, rest = match.group(1), (match.group(2) or "").strip()
            # Whitespace-separated fallback requires a structured model ID (never prose like "Note:" or "1.").
            if (not _AGY_CLEAN_MODEL_ID.fullmatch(token)
                    or not re.search(r"[a-z]", token, re.I)
                    or not re.search(r"[-.:/]", token)):
                continue
            model_id, label = token, rest
        if not model_id or model_id in seen:
            continue
        seen.add(model_id)
        entry = {"id": model_id}
        if label:
            entry["label"] = label
        tier_match = _AGY_EMBEDDED_TIER.search(model_id)
        if tier_match:
            entry["efforts"] = [tier_match.group(1).lower()]
        models.append(entry)
    return models


def parse_cursor_models(lines):
    models, seen = [], set()
    for raw_line in lines:
        line = strip_zero_width(strip_ansi(raw_line)).strip()
        if not line or _CURSOR_STATUS_LINE.search(line):
            continue

        raw_label = ""
        is_default = False
        bullet = re.match(r"^([*-])\s+(\S+)(?:\s+(.*))?$", line)
        if bullet:
            marker, model_id, rest = bullet.group(1), bullet.group(2), (bullet.group(3) or "").strip()
            if model_id.endswith(":"):
                continue
            is_default = marker == "*"
            if rest.startswith("- "):
                raw_label = rest[2:].strip()
            elif rest:
                if not re.fullmatch(r"(?:\((?:default|current)\)\s*)+", rest, re.I):
                    continue
                raw_label = rest
        else:
            sep = line.find(" - ")
            if sep <= 0:
                continue
            model_id = line[:sep].strip()
            raw_label = line[sep + 3:].strip()

        if not model_id or not re.fullmatch(r"[a-z0-9][a-z0-9._:/\[\]=,-]*", model_id, re.I) or model_id in seen:
            continue
        seen.add(model_id)
        if re.search(r"\(default\)", raw_label, re.I) is not None:
            is_default = True
        label = re.sub(r"\s+", " ", re.sub(r"\s*\((?:default|current)\)\s*", " ", raw_label, flags=re.I)).strip()
        entry = {"id": model_id}
        if label:
            entry["label"] = label
        if is_default:
            entry["default"] = True
        models.append(entry)
    return models


def parse_opencode_models(lines):
    models, seen = [], set()
    for raw_line in lines:
        line = strip_ansi(raw_line).strip()
        if not line or re.search(r"\s", line):
            continue
        match = re.fullmatch(r"([a-z0-9][a-z0-9._-]*)/(\S+)", line, re.I)
        if not match or line in seen:
            continue
        seen.add(line)
        models.append({"id": line, "provider": match.group(1)})
    return models


@dataclass(frozen=True)
class Adapter:
    kind: str
    command: str
    efforts: tuple[str, ...] = ()
    output_schema: bool = False
    supports_mcp: bool = False
    accepts_plain_text: bool = False
    auth_args: tuple[str, ...] = ()

    @property
    def capabilities(self) -> AdapterCapabilities:
        return {
            "oneshot": True, "session": False, "midTurnSteer": False, "interactivePermission": False,
            "nativeCancel": False, "outputSchema": self.output_schema, "ephemeral": self.kind in ("claude", "codex"),
            "supportedEfforts": list(self.efforts),
        }

    def resolve_command(self, profile=None, env=None) -> str:
        profile = profile or {}
        if profile.get("command") is not None:
            return profile["command"]
        if self.kind == "cursor":
            return resolve_cursor_command(profile, env)
        return self.command

    def capabilities_for(self, profile, session_id=None, context=None):
        caps = self.capabilities
        if self.kind == "custom":
            _, keys = custom_template(profile, session_id)
            efforts = profile.get("supportedEfforts", self.efforts) if "effort" in keys else []
            caps.update(outputSchema="schema_file" in keys, supportedEfforts=list(dict.fromkeys(efforts)))
        elif self.kind == "cursor":
            # Unified grok 2.0 rejects --json-schema under Cursor-managed login, so outputSchema stays False.
            efforts = cursor_supported_efforts(profile, context)
            if efforts:
                caps["supportedEfforts"] = list(dict.fromkeys(efforts))
        return caps

    def build_invocation(self, context: dict) -> dict:
        return BUILDERS[self.kind](context)

    def is_reconnect_notice(self, record):
        return (self.kind == "codex" and record.get("type") == "error" and set(record) == {"type", "message"}
                and isinstance(record["message"], str)
                and re.fullmatch(r"Reconnecting(?:\.\.\.|…)\s*\d+/\d+\s*", record["message"], re.I) is not None)

    def read_event(self, record, sink):
        return read_event(self.kind, record, sink)

    def parse_quota_observation(self, value, options=None):
        parser = PASSIVE_QUOTA_PARSERS.get(self.kind)
        return parser(value, options) if parser is not None else None

    def preflight(self, config):
        return _codex_preflight(config) if self.kind == "codex" else {"ok": True}

    async def check_health(self, profile=None, options=None):
        return await _check_health(self, profile or {}, options or {})

    async def list_models(self, profile=None, options=None):
        return await _list_models(self, profile or {}, options or {})

    async def probe_quota(self, profile=None, options=None):
        return await _probe_quota(self, profile or {}, options or {})


_BUILTINS = (
    Adapter("codex", "codex", ("low", "medium", "high", "xhigh", "ultra", "persistent"),
            output_schema=True, supports_mcp=True, auth_args=("login", "status")),
    Adapter("claude", "claude", ("low", "medium", "high", "xhigh", "max"),
            output_schema=True, supports_mcp=True, auth_args=("auth", "status")),
    Adapter("antigravity", "agy", ("none", "low", "medium", "high", "xhigh", "max"),
            output_schema=True, auth_args=("usage", "--json")),
    Adapter("opencode", "opencode", ("minimal", "low", "medium", "high", "xhigh", "max"), auth_args=("auth", "list")),
    Adapter("cursor", "cursor-agent", auth_args=("status",)),
    Adapter("custom", "", ("low", "medium", "high", "xhigh", "max", "ultra", "persistent"),
            output_schema=True, accepts_plain_text=True),
)


def create_adapter_registry() -> dict[str, Adapter]:
    return {adapter.kind: adapter for adapter in _BUILTINS}


def get_builtin_adapter(kind: str) -> Adapter:
    for adapter in _BUILTINS:
        if adapter.kind == kind:
            return adapter
    raise ValueError(f"Unknown adapter: {kind}")


async def list_models(adapter_or_kind, profile=None, options=None) -> dict:
    """Query dynamic model availability from an adapter CLI without fabricating static catalogs."""
    adapter = get_builtin_adapter(adapter_or_kind) if isinstance(adapter_or_kind, str) else adapter_or_kind
    fn = getattr(adapter, "list_models", None)
    if not fn:
        return {"supported": False, "models": [], "reason": f"Adapter {adapter.kind} does not support model discovery."}
    return await fn(profile or {}, options or {})


async def _probe_quota(adapter, profile, options) -> dict:
    validate_quota_options(options)
    prober = QUOTA_PROBERS.get(adapter.kind)
    if prober is None:
        return quota_unsupported(adapter.kind, f"Adapter {adapter.kind} does not support quota probing.")
    return await prober(profile, options)


async def probe_quota(adapter_or_kind, profile=None, options=None) -> dict:
    """Probe subscription quota or usage telemetry using official read-only CLI commands or RPCs."""
    opts = options or {}
    validate_quota_options(opts)
    adapter = get_builtin_adapter(adapter_or_kind) if isinstance(adapter_or_kind, str) else adapter_or_kind
    fn = getattr(adapter, "probe_quota", None)
    if not fn:
        return quota_unsupported(adapter.kind, f"Adapter {adapter.kind} does not support quota probing.")
    return await fn(profile or {}, opts)


def parse_claude_rate_limit_event(record, options=None) -> QuotaObservation | None:
    """Parse a passive, non-sensitive quota observation from an official Claude Code rate_limit_event record."""
    return _parse_claude_rate_limit_event(record, options)


def parse_cursor_quota_limit_observation(value, options=None) -> QuotaObservation | None:
    """Parse a passive, non-sensitive third-party (3P) quota-limit observation from Cursor / Grok Build output."""
    return _parse_cursor_quota_limit_observation(value, options)


def parse_passive_quota_observation(adapter_or_kind, value, options=None) -> QuotaObservation | None:
    """Parse a passive, non-sensitive quota observation for an adapter or provider name without spawning a CLI."""
    if isinstance(adapter_or_kind, str):
        adapter = next((candidate for candidate in _BUILTINS if candidate.kind == adapter_or_kind), None)
    else:
        adapter = adapter_or_kind
    if adapter is None:
        return None
    fn = getattr(adapter, "parse_quota_observation", None)
    return fn(value, options) if fn is not None else None


def _rejected(code, message):
    return {"ok": False, "error": {**failure(code), "message": message}}


def _codex_preflight(config):
    try:
        extra, _ = codex_profile_args(config["profile"])
        if "--skip-git-repo-check" in extra:
            return {"ok": True}
    except (AttributeError, TypeError, ValueError):
        return _rejected("unsupported_capability", "Check Codex option values.")
    try:
        cwd = Path(config["cwd"]).resolve(strict=True)
        for directory in (cwd, *cwd.parents):
            try:
                mode = (directory / ".git").lstat().st_mode
            except FileNotFoundError:
                continue
            if stat.S_ISDIR(mode) or stat.S_ISREG(mode):
                return {"ok": True}
    except (OSError, RuntimeError):
        return _rejected("permission_denied", "Check access to the Git workspace.")
    return {"ok": False, "error": untrusted_workspace()}


def preflight(adapter_or_kind, config: dict) -> dict:
    adapter = get_builtin_adapter(adapter_or_kind) if isinstance(adapter_or_kind, str) else adapter_or_kind
    try:
        if not config.get("cwd"):
            raise NotADirectoryError
        cwd = os.path.abspath(config["cwd"])
        if not stat.S_ISDIR(os.stat(cwd).st_mode):
            raise NotADirectoryError
        if not os.access(cwd, os.X_OK):
            raise PermissionError
    except PermissionError:
        return _rejected("permission_denied", "Choose an accessible working directory.")
    except (OSError, ValueError, TypeError):
        return _rejected("process_failed", "Set cwd to an existing directory.")
    check = getattr(adapter, "preflight", None)
    return check({"cwd": cwd, "profile": config.get("profile", {})}) if check else {"ok": True}


def _unavailable(message="CLI unavailable."):
    return {"status": "unavailable", "available": False, "message": message}


def _probe_status(probe, auth=None):
    if probe["stopped"]:
        return _unavailable("CLI probe timed out.")
    payload, text = probe.get("payload", {}), probe["text"]
    affirmative = (any(payload.get(key) is True for key in ("loggedIn", "authenticated", "available"))
                   or payload.get("status") == "ready" or (not auth and isinstance(payload.get("version"), str)))
    if "payload" in probe:
        envelope = {"ok": True, **payload} if affirmative else payload
        diagnostic = first_non_null(payload.get("message"), payload.get("response"), probe["stderr"])
    else:
        envelope, diagnostic = {"result": text}, text
    verdict = verify_cli_output({"exitCode": probe["exitCode"], "envelope": envelope, "stderr": text})
    error = (recognize_cli_error(diagnostic) if verdict["ok"] else verdict["error"]) or {}
    if payload.get("loggedIn") is False or payload.get("authenticated") is False or error.get("code") == "needs_auth":
        return {"status": "needs_auth", "available": False, "message": "Authentication required."}
    if payload.get("status") == "unavailable" or payload.get("available") is False:
        return _unavailable()
    if "payload" not in probe and re.search(r"^\s*\{", text, re.M):
        return _unavailable()
    if auth == "claude":
        logged_in = payload.get("loggedIn") is True if "payload" in probe else re.search(r"\b(logged in|authenticated)\b", text, re.I)
        if not logged_in:
            return _unavailable()
    summary = first_non_null(payload.get("quotaSummary"), payload.get("quota_summary"),
                             payload.get("response") if auth == "agy" else None)
    quota = re.sub(r"\t+", " ", summary.strip().split("\n")[0])[:160] if isinstance(summary, str) else ""
    quota_table = verdict["ok"] and re.search(r"\bremaining\b", quota, re.I) and re.search(r"\d+%", quota)
    if error and not (error["code"] == "quota_exhausted" and quota_table):
        return _unavailable(error["message"])
    result = {"status": "ready", "available": True}
    if quota:
        result["quotaSummary"] = quota
    return result


def _has_cursor_api_key(env):
    return any(isinstance(env.get(key), str) and env[key].strip() for key in _CURSOR_API_KEY_VARS)


def _cursor_unauthenticated_session_only(text, payload):
    if _CURSOR_REJECTED_AUTH.search(text):
        return False
    if isinstance(payload, dict) and (payload.get("loggedIn") is False or payload.get("authenticated") is False):
        return not isinstance(payload.get("error"), str) and not isinstance(payload.get("code"), str)
    return _CURSOR_NO_LOGIN.search(text) is not None


async def _after_auth_cursor(auth, status, probe_env, **_unused):
    if status["status"] == "needs_auth" and _cursor_unauthenticated_session_only(auth["text"], auth.get("payload")):
        if _has_cursor_api_key(probe_env()):
            return {"status": "ready", "available": True}
    return status


async def _after_auth_opencode(command, cwd, profile, options, auth, status, probe, probe_env, **_unused):
    if not status["available"] or not (
        re.search(r"\b0 credentials?\b", auth["text"], re.I)
        or re.search(r"\bno authenticated integrations?\b", auth["text"], re.I)
    ):
        return status
    models_args = ["models"]
    if not options.get("spawnTransport"):
        help_result = probe_cli_help_sync(
            command, ["models", "--help"],
            command_args=profile.get("commandArgs", ()), env=probe_env(), cwd=cwd,
        )
        if help_result and re.search(r"(?:^|[\s,])--standalone\b", help_result["text"]):
            models_args.append("--standalone")
    models = await probe("models", models_args, 10_000 if "--standalone" in models_args else 5000)
    if models["exitCode"] != 0 or models["stopped"]:
        return _probe_status(models)
    if not re.search(r"^(?!opencode/)\S+/\S+", models["text"], re.M):
        return {"status": "needs_auth", "available": False, "message": "No provider configured."}
    return status


_AFTER_AUTH = {"cursor": _after_auth_cursor, "opencode": _after_auth_opencode}


def _resolve_adapter_command(adapter, profile, options, command_env):
    if profile.get("command") is not None:
        return profile["command"]
    # Never probe the host PATH to rewrite the command when a custom spawnTransport owns execution.
    if options.get("spawnTransport") is not None:
        return adapter.command
    return adapter.resolve_command(profile, command_env)


async def _check_health(adapter, profile, options):
    from ._cli import run_cli
    from .isolation import launch_environment

    explicit_command = profile.get("command")
    if explicit_command == "" or (explicit_command is None and not adapter.command and adapter.kind != "cursor"):
        return _unavailable()
    prepare = launch_environment(adapter.kind, profile, options)
    prepared_initial = prepare()
    command_env = merge_probe_env(None, prepared_initial.get("envOverrides"), bool(prepared_initial.get("clearEnv")))
    command = _resolve_adapter_command(adapter, profile, options, command_env)
    if not command:
        return _unavailable()
    cwd = options["isolation"]["profileDir"] if options.get("isolation") else os.getcwd()

    async def probe(phase, args, timeout_ms=5000):
        spec = {"command": command, "args": [*profile.get("commandArgs", []), *args], "cwd": cwd, **prepare()}
        result = await run_cli(spec, transport=options.get("spawnTransport"), timeout_ms=timeout_ms)
        records = parse_cli_envelopes(result["stdout"])
        if records:
            result["payload"] = records[-1]
        # Probe observations may include credentials. Only the opt-in observer receives them.
        if options.get("onProbe"):
            options["onProbe"]({"phase": phase, **deepcopy(result)})
        raw = result["stdout"] + "\n" + result["stderr"]
        result["text"] = strip_ansi(raw).strip()
        return result

    def probe_env():
        prepared = prepare()
        return merge_probe_env(None, prepared.get("envOverrides"), bool(prepared.get("clearEnv")))

    try:
        version_probe = await probe("version", profile.get("healthcheckArgs", ["--version"]))
        status = _probe_status(version_probe)
        if not status["available"]:
            return status
        version = re.search(r"\bv?\d+(?:\.\d+)+(?:[-+][\w.-]+)?\b", version_probe["text"])
        if adapter.auth_args:
            auth = await probe("auth", adapter.auth_args)
            status = _probe_status(auth, adapter.command)
            hook = _AFTER_AUTH.get(adapter.kind)
            if hook is not None:
                status = await hook(
                    command=command, cwd=cwd, profile=profile, options=options,
                    auth=auth, status=status, probe=probe, probe_env=probe_env,
                )
        if version:
            status["version"] = version[0]
        return status
    except Exception:
        return _unavailable()


_UNSUPPORTED_MODEL_REASONS = {
    "claude": "Claude Code CLI does not provide a model listing command.",
    "codex": "Codex CLI does not provide a model listing command.",
    "custom": "Custom adapters do not define a standard model listing command.",
}


async def _list_models(adapter, profile, options):
    from ._cli import run_cli
    from .isolation import launch_environment

    if adapter.kind in _UNSUPPORTED_MODEL_REASONS:
        return {"supported": False, "models": [], "reason": _UNSUPPORTED_MODEL_REASONS[adapter.kind]}

    timeout_ms = options.get("timeoutMs", _DEFAULT_LIST_MODELS_TIMEOUT_MS)
    if type(timeout_ms) is not int or not 0 <= timeout_ms <= 0x7fffffff:
        raise ValueError("Invalid timeoutMs")

    prepare = launch_environment(adapter.kind, profile, options)
    cwd = options["isolation"]["profileDir"] if options.get("isolation") else os.getcwd()
    prepared = prepare()
    command_env = merge_probe_env(None, prepared.get("envOverrides"), bool(prepared.get("clearEnv")))
    command = _resolve_adapter_command(adapter, profile, options, command_env)
    if not command:
        return {"supported": True, "models": [], "reason": "CLI unavailable."}

    if adapter.kind == "antigravity":
        args, parser = ["models"], parse_antigravity_models
    elif adapter.kind == "cursor":
        args, parser = ["models"], parse_cursor_models
    elif adapter.kind == "opencode":
        args = ["models"]
        if not options.get("spawnTransport"):
            help_result = probe_cli_help_sync(
                command, ["models", "--help"],
                command_args=profile.get("commandArgs", ()), env=command_env, cwd=cwd,
            )
            if help_result and re.search(r"(?:^|[\s,])--standalone\b", help_result["text"]):
                args.append("--standalone")
        parser = parse_opencode_models
    else:
        return {"supported": False, "models": [], "reason": f"Adapter {adapter.kind} does not support model discovery."}

    lines = []
    collected_bytes = 0

    def collect(text):
        nonlocal collected_bytes
        if collected_bytes >= _LIST_MODELS_OUTPUT_LIMIT:
            return
        collected_bytes += len(text) + 1
        lines.append(text)

    try:
        spec = {"command": command, "args": [*profile.get("commandArgs", []), *args], "cwd": cwd, **prepared}
        exit_info = await run_cli(
            spec, transport=options.get("spawnTransport"), timeout_ms=timeout_ms, line=collect,
        )
        if exit_info["stopped"]:
            return {"supported": True, "models": [], "reason": "Model listing timed out."}
        combined = strip_ansi("\n".join(lines) + "\n" + exit_info["stderr"]).strip()
        if exit_info["exitCode"] != 0:
            error = recognize_cli_error(combined)
            return {"supported": True, "models": [], "reason": error["message"] if error else "Model listing failed."}
        models = parser(lines)
        if not models:
            error = recognize_cli_error(combined)
            if error:
                return {"supported": True, "models": [], "reason": error["message"]}
        return {"supported": True, "models": models}
    except Exception as exc:
        return {"supported": True, "models": [], "reason": classify_cli_error(exc)["message"]}
