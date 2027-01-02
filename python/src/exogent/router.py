import hashlib
import inspect
import json
import os
from copy import deepcopy

from ._probe import merge_probe_env
from .acp import Acp
from .adapters import codex_mcp_args, create_adapter_registry
from .claude_stream import ClaudeStream
from .codex_app_server import CodexAppServer
from .contracts import EXECUTION_MODES
from .core import UnsupportedCapabilityError, assert_capabilities
from .isolation import session_environment
from .registry import launch_spec
from .session import Candidate, NativeSession, OneshotSession

_INTERACTIVE = ("interactivePermission", "midTurnSteer", "nativeCancel")
_TRANSPORTS = ("oneshot", Acp.transport, CodexAppServer.transport, ClaudeStream.transport)


def _snapshot(agent, settings):
    hooks = ("signal", "spawnTransport", "onPermissionRequest", "onQuotaObservation", "isTransportAvailable")
    config = {k: v if k in hooks else deepcopy(v) for k, v in settings.items()}
    config["cwd"] = os.path.abspath(config["cwd"])
    config.setdefault("profile", {})
    for key in ("launch", "acpBridge"):
        if key in config and not isinstance(config[key], dict):
            raise TypeError("Invalid session launch")
    if "transport" in config and config["transport"] not in _TRANSPORTS:
        raise UnsupportedCapabilityError("transport")
    if "resume" in config:
        saved = config["resume"]
        if (not isinstance(saved, dict) or saved.get("agentId") != agent
                or not isinstance(saved.get("sessionId"), str) or saved.get("transport") not in _TRANSPORTS
                or config.get("transport", saved["transport"]) != saved["transport"]
                or config.get("sessionId", saved["sessionId"]) != saved["sessionId"]):
            raise UnsupportedCapabilityError("resume")
        config["sessionId"] = saved["sessionId"]
    if "sessionId" in config and (not isinstance(config["sessionId"], str) or not config["sessionId"].strip()):
        raise TypeError("Missing session ID")
    for key in ("timeoutMs", "requestTimeoutMs"):
        if key in config and (type(config[key]) is not int or not 0 <= config[key] <= 0x7fffffff):
            raise ValueError("Invalid timeout")
    return config


def _scope(config, route, launch):
    profile, options = config["profile"], config["options"]
    sandbox = profile.get("sandbox", config.get("sandbox"))
    settings = ([sandbox, profile.get("model", config.get("model"))]
                if route["transport"] == ClaudeStream.transport else sandbox or "workspace-write")
    # Match the TS binding hash across JSON round trips, including explicit environment deletions.
    data = [route, config.get("profileId"), config["cwd"], options["trustProfile"], config.get("isolation"),
            profile, settings, config.get("envOverrides"), options.get("attachMcpServers", []), launch]
    payload = json.dumps(data, sort_keys=True, ensure_ascii=False, separators=(",", ":"), allow_nan=False)
    return hashlib.sha256(payload.encode()).hexdigest()


def _choices(agent, config, selected):
    resume = config.get("resume", {})
    launch = "launch" in config
    if agent == "claude":
        override = launch and (config.get("transport") == ClaudeStream.transport or resume.get("source") == "launch")
        yield ClaudeStream, "launch" if override else "profile", []
    app_launch = launch and (config.get("transport") == CodexAppServer.transport
                             or (resume.get("transport") == CodexAppServer.transport and resume.get("source") == "launch"))
    if agent == "codex" or (app_launch and agent != "claude"):
        yield CodexAppServer, "launch" if app_launch else "profile", ["app-server", "--stdio"]
    if launch and (agent != "claude" or selected == Acp.transport):
        yield Acp, "launch", []
    elif agent in ("antigravity", "opencode", "cursor"):
        yield Acp, "profile", ["acp"]
    elif selected == Acp.transport and config["profile"].get("command") and "acpBridge" not in config and agent != "claude":
        yield Acp, "profile", []
    if "acpBridge" in config:
        yield Acp, "acpBridge", []


def _adapter_capabilities(adapter, profile, session_id=None, context=None):
    fn = getattr(adapter, "capabilities_for", None)
    if not callable(fn):
        return adapter.capabilities
    if context is not None:
        try:
            params = inspect.signature(fn).parameters
        except (TypeError, ValueError):
            params = {}
        context_param = params.get("context")
        if context_param is not None and context_param.kind != inspect.Parameter.POSITIONAL_ONLY:
            return fn(profile, session_id, context=context)
        if any(p.kind == inspect.Parameter.VAR_KEYWORD for p in params.values()):
            return fn(profile, session_id, context=context)
        positional = [
            p for p in params.values()
            if p.kind in (inspect.Parameter.POSITIONAL_ONLY, inspect.Parameter.POSITIONAL_OR_KEYWORD)
        ]
        if len(positional) >= 3 or any(p.kind == inspect.Parameter.VAR_POSITIONAL for p in params.values()):
            return fn(profile, session_id, context)
    return fn(profile, session_id)


def _candidates(agent, adapter, config):
    options, profile = config["options"], config["profile"]
    mode = options["executionMode"]
    if mode not in EXECUTION_MODES:
        raise UnsupportedCapabilityError(mode)
    saved = config.get("resume")
    selected = config.get("transport", (saved or {}).get("transport"))
    pinned = bool(selected or config.get("sessionId"))
    required = dict(config.get("requiredCapabilities", {}))
    for key, value in required.items():
        if key not in (*_INTERACTIVE, "outputSchema", "ephemeral") or type(value) is not bool:
            raise UnsupportedCapabilityError(key)
    if "onPermissionRequest" in config:
        required["interactivePermission"] = True
    interactive = next((k for k in _INTERACTIVE if required.get(k)), None)
    only_once = mode == "oneshot" or selected == "oneshot"
    if interactive and only_once:
        raise UnsupportedCapabilityError(interactive)
    servers = options.get("attachMcpServers", [])
    if len({s["name"] for s in servers}) != len(servers):
        raise TypeError("Duplicate MCP server name")
    if profile.get("command") is not None:
        command = profile["command"]
    elif adapter is not None:
        resolve_cmd = getattr(adapter, "resolve_command", None)
        # Never probe the host PATH to rewrite the command when a custom spawnTransport owns execution.
        if config.get("spawnTransport") is None and callable(resolve_cmd):
            isolation = config.get("isolation")
            has_path_key = lambda keys: isinstance(keys, list) and any(
                isinstance(k, str) and k.upper() == "PATH" for k in keys
            )
            inherits_host_path = (
                not isinstance(isolation, dict)
                or "baseEnvKeys" not in isolation
                or has_path_key(isolation.get("baseEnvKeys"))
                or has_path_key(isolation.get("envAllowlist"))
            )
            env_overrides = {
                **(isolation.get("envOverrides", {}) if isinstance(isolation, dict) else {}),
                **profile.get("env", {}),
                **config.get("envOverrides", {}),
            }
            command = resolve_cmd(profile, merge_probe_env(None, env_overrides, not inherits_host_path))
        else:
            command = getattr(adapter, "command", None)
    else:
        command = None
    unavailable = None

    def eligible(route, caps, launch):
        nonlocal unavailable
        scope = _scope(config, route, launch)
        if saved and (saved.get("source") != route["source"] or saved.get("scope") != scope):
            raise UnsupportedCapabilityError("resume")
        try:
            check = "oneshot" if route["transport"] == "oneshot" else "session"
            assert_capabilities(caps, {**required, "executionMode": check})
        except UnsupportedCapabilityError as exc:
            unavailable = exc
            return None
        if "isTransportAvailable" in config:
            available = config["isTransportAvailable"](dict(route))
            if type(available) is not bool:
                raise TypeError("Expected a preflight availability decision")
            if not available:
                unavailable = UnsupportedCapabilityError(route["transport"])
                return None
        unavailable = None
        return scope

    can_attach = not servers or getattr(adapter, "supports_mcp", False)
    if (mode != "session" and selected in (None, "oneshot") and not interactive
            and adapter and can_attach and command):
        route = {"agentId": agent, "source": "profile", "transport": "oneshot"}
        caps = _adapter_capabilities(adapter, profile, config.get("sessionId"), {"skipCliProbe": True})
        scope = eligible(route, caps, {"command": command})
        if scope:
            prepare = session_environment(agent, config)
            if config.get("spawnTransport") is None:
                prepared_env = prepare()
                probe_env = merge_probe_env(None, prepared_env.get("envOverrides"), bool(prepared_env.get("clearEnv")))
                caps = _adapter_capabilities(adapter, profile, config.get("sessionId"), {
                    "cwd": config["cwd"], "probeEnv": probe_env, "skipCliProbe": False,
                })
                assert_capabilities(caps, {**required, "executionMode": "oneshot"})
            yield Candidate(route, scope, caps, command, [], prepare, None)
            return
        if pinned:
            raise unavailable
    if only_once:
        raise unavailable or UnsupportedCapabilityError("oneshot" if can_attach else "attachMcpServers")

    if servers and not config.get("isolation"):
        raise UnsupportedCapabilityError("attachMcpServers")
    for protocol, source, defaults in _choices(agent, config, selected):
        if (selected and selected != protocol.transport) or (saved and saved.get("source") != source):
            continue
        route = {"agentId": agent, "source": source, "transport": protocol.transport}
        if source == "profile":
            launch = launch_spec(command, [*profile.get("commandArgs", []), *defaults], {})
        else:
            spec = config[source]
            launch = launch_spec(spec.get("command"), spec.get("args", []), spec.get("env", {}))
        args = list(launch["args"])
        if protocol is CodexAppServer:
            args.extend(codex_mcp_args(servers))
        if source == "profile":
            if agent == "antigravity" and config.get("isolation"):
                args.extend(["--app-data-dir", os.path.join(config["isolation"]["profileDir"], "antigravity")])
            args.extend(profile.get("extraArgs", []))
        caps = deepcopy(protocol.capabilities)
        if protocol is CodexAppServer and config.get("sessionId"):
            caps["ephemeral"] = False
        scope = eligible(route, caps, {**launch, "args": args})
        if scope:
            # The isolation guard sees caller arguments only, before managed MCP settings.
            checked = {**profile, "env": {**launch["env"], **profile.get("env", {})},
                       "extraArgs": [*launch["args"], *profile.get("extraArgs", [])]}
            prepare = session_environment(agent, {**config, "profile": checked})
            caps["oneshot"] = bool(adapter and adapter.capabilities["oneshot"] and command)
            yield Candidate(route, scope, caps, launch["command"], args, prepare, protocol)
        if pinned:
            break
    if unavailable:
        raise unavailable


def create_session(adapter_or_kind, config):
    agent = adapter_or_kind if isinstance(adapter_or_kind, str) else adapter_or_kind.kind
    if not agent.strip():
        raise TypeError("Missing agent ID")
    adapter = create_adapter_registry().get(agent) if isinstance(adapter_or_kind, str) else adapter_or_kind
    config = _snapshot(agent, config)
    candidates = _candidates(agent, adapter, config)
    first = next(candidates, None)
    if not first:
        raise UnsupportedCapabilityError(config.get("transport", "session"))
    if first.protocol is None:
        return OneshotSession(config, first, adapter)
    return NativeSession(config, first, candidates)


def _direct(agent, config, transport):
    if config.get("transport", transport) != transport:
        raise UnsupportedCapabilityError(config["transport"])
    return create_session(agent, {**config, "transport": transport})


def create_acp_session(config):
    default = "custom" if "launch" in config else "antigravity"
    agent = config.get("agentId", (config.get("resume") or {}).get("agentId", default))
    return _direct(agent, config, Acp.transport)


def create_codex_app_server_session(config):
    return _direct("codex", config, CodexAppServer.transport)


def create_claude_stream_session(config):
    return _direct("claude", config, ClaudeStream.transport)


def create_oneshot_session(adapter_or_kind, config):
    return _direct(adapter_or_kind, config, "oneshot")
