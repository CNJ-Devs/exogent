"""Local workspace checks, built-in CLI adapters and read-only probes."""

import os
import re
import stat
from copy import deepcopy
from dataclasses import dataclass
from pathlib import Path

from ._invocation import BUILDERS, claude_stream_args, codex_mcp_args, codex_profile_args, custom_template
from ._output import TurnOutput, extract_usage, read_event, read_usage
from .contracts import AdapterCapabilities
from .core import failure, first_non_null, parse_cli_envelopes, recognize_cli_error, untrusted_workspace, verify_cli_output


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

    def capabilities_for(self, profile, session_id=None):
        caps = self.capabilities
        if self.kind == "custom":
            _, keys = custom_template(profile, session_id)
            efforts = profile.get("supportedEfforts", self.efforts) if "effort" in keys else []
            caps.update(outputSchema="schema_file" in keys, supportedEfforts=list(dict.fromkeys(efforts)))
        return caps

    def build_invocation(self, context: dict) -> dict:
        return BUILDERS[self.kind](context)

    def is_reconnect_notice(self, record):
        return (self.kind == "codex" and record.get("type") == "error" and set(record) == {"type", "message"}
                and isinstance(record["message"], str)
                and re.fullmatch(r"Reconnecting(?:\.\.\.|…)\s*\d+/\d+\s*", record["message"], re.I) is not None)

    def read_event(self, record, sink):
        return read_event(self.kind, record, sink)

    def preflight(self, config):
        return _codex_preflight(config) if self.kind == "codex" else {"ok": True}

    async def check_health(self, profile=None, options=None):
        return await _check_health(self, profile or {}, options or {})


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


async def _check_health(adapter, profile, options):
    from ._cli import run_cli
    from .isolation import launch_environment

    command = profile.get("command", adapter.command)
    if not command:
        return _unavailable()
    prepare = launch_environment(adapter.kind, profile, options)
    cwd = options["isolation"]["profileDir"] if options.get("isolation") else os.getcwd()

    async def probe(phase, args):
        spec = {"command": command, "args": [*profile.get("commandArgs", []), *args], "cwd": cwd, **prepare()}
        result = await run_cli(spec, transport=options.get("spawnTransport"), timeout_ms=5000)
        records = parse_cli_envelopes(result["stdout"])
        if records:
            result["payload"] = records[-1]
        # Probe observations may include credentials. Only the opt-in observer receives them.
        if options.get("onProbe"):
            options["onProbe"]({"phase": phase, **deepcopy(result)})
        raw = result["stdout"] + "\n" + result["stderr"]
        result["text"] = re.sub(r"\x1b\[[0-9;?]*[ -/]*[@-~]", "", raw).strip()
        return result

    try:
        version_probe = await probe("version", profile.get("healthcheckArgs", ["--version"]))
        status = _probe_status(version_probe)
        if not status["available"]:
            return status
        version = re.search(r"\bv?\d+(?:\.\d+)+(?:[-+][\w.-]+)?\b", version_probe["text"])
        if adapter.auth_args:
            auth = await probe("auth", adapter.auth_args)
            status = _probe_status(auth, adapter.command)
            if adapter.kind == "opencode" and status["available"] and re.search(r"\b0 credentials?\b", auth["text"], re.I):
                models = await probe("models", ["models"])
                if models["exitCode"] != 0 or models["stopped"]:
                    status = _probe_status(models)
                elif not re.search(r"^(?!opencode/)\S+/\S+", models["text"], re.M):
                    status = {"status": "needs_auth", "available": False, "message": "No provider configured."}
        if version:
            status["version"] = version[0]
        return status
    except Exception:
        return _unavailable()
