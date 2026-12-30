"""Build argv without letting caller-supplied literals change managed options."""

import json
import re

from .core import UnsupportedCapabilityError, compose_flags, deduplicate_flags, flag_value, split_args


def _option(*names):
    return {"names": names, "takesValue": True}


def _switch(*names):
    return {"names": names, "takesValue": False}


def _toggles(args, enabled, *names):
    if enabled is None:
        return deduplicate_flags(args, [_switch(name) for name in names])
    if enabled:
        return args
    before, tail = split_args(args)
    return [arg for arg in before if arg.partition("=")[0] not in names] + tail


def _optional(*pairs):
    return [arg for name, value in pairs if value for arg in flag_value(name, value)]


def _format(profile):
    value = profile.get("outputFormat", "stream-json")
    if value not in ("stream-json", "json"):
        raise TypeError("Invalid output format")
    return value


def _toml(value):
    if isinstance(value, str):
        return json.dumps(value, ensure_ascii=False).replace("\x7f", "\\u007F")
    if isinstance(value, (list, tuple)):
        return "[" + ", ".join(map(_toml, value)) + "]"
    return "{ " + ", ".join(f"{_toml(key)} = {_toml(v)}" for key, v in value.items()) + " }"


def codex_mcp_args(servers):
    args = []
    for server in servers:
        name = server["name"]
        # Codex splits overrides on dots before parsing TOML.
        if not re.fullmatch(r"[a-zA-Z0-9_-]+", name):
            raise UnsupportedCapabilityError("MCP server name")
        if server["type"] == "stdio":
            fields = {"command": server["command"], "args": server.get("args"), "env": server.get("env")}
        else:
            fields = {"url": server["url"], "http_headers": server.get("headers")}
        data = ", ".join(f"{k} = {_toml(v)}" for k, v in fields.items() if v is not None)
        args += ["-c", f"mcp_servers.{name}={{ {data} }}"]
    return args


_CODEX_FLAGS = [
    _option("-m", "--model"), _option("-s", "--sandbox"), _switch("--json"),
    _switch("--ephemeral"), _option("--output-schema"), _switch("--ignore-user-config"),
]


def codex_profile_args(profile):
    before, tail = split_args(profile.get("extraArgs", []))
    return compose_flags(before, [], [*_CODEX_FLAGS, _option("-c", "--config")]), tail


def _without_effort(args):
    result = []
    tokens = iter(args)
    for token in tokens:
        pair = token in ("-c", "--config")
        value = next(tokens) if pair else re.sub(r"^(?:--config=|-c=?)", "", token)
        if (pair or token != value) and re.match(
            r"""^\s*(?:"model_reasoning_effort"|'model_reasoning_effort'|model_reasoning_effort)\s*=""", value
        ):
            continue
        result.append(token)
        if pair:
            result.append(value)
    return result


def _codex(ctx):
    profile, turn = ctx["profile"], ctx["turn"]
    args, tail = codex_profile_args(profile)
    managed = ["--json"]
    if ctx.get("isolated"):
        managed += ["--ignore-user-config", "-c", 'cli_auth_credentials_store="file"',
                    "-c", 'mcp_oauth_credentials_store="file"']
    managed += _optional(("-m", ctx.get("model")))
    if ctx.get("effort"):
        args = _without_effort(args)
        managed += ["-c", "model_reasoning_effort=" + _toml(ctx["effort"])]
    if "outputSchema" in turn:
        managed += flag_value("--output-schema", ctx["writeJson"]("schema", turn["outputSchema"]))
    if ctx.get("ephemeral"):
        managed.append("--ephemeral")
    managed += codex_mcp_args(ctx.get("mcpServers", []))
    args = compose_flags(args, [*managed, "-s", ctx["sandbox"]], _CODEX_FLAGS)
    args = _toggles(args, turn.get("ephemeral", profile.get("ephemeral")), "--ephemeral")
    session_id = ctx.get("sessionId")
    if session_id:
        if not tail and session_id.startswith("-"):
            tail.append("--")
        # The sandbox option belongs on exec, before the resume subcommand.
        args = [*args[-2:], "resume", *args[:-2], *tail, session_id]
    else:
        args += tail
    return {"args": ["exec", *args, "-"], "stdin": turn["prompt"]}


_PERMISSION = {"read-only": "plan", "workspace-write": "acceptEdits", "danger-full-access": "bypassPermissions"}
_STREAM = ("--verbose", "--include-partial-messages", "--include-hook-events",
           "--forward-subagent-text", "--replay-user-messages")
_PRINT = [_switch("-p", "--print"), _option("--output-format")]


def claude_stream_args(config, args, mcp_path=None):
    conflict = r"^(?:--|-[cr]|--(?:continue|resume|fork-session|session-id|no-session-persistence|json-schema|permission-prompts))(?:=|$)"
    if any(re.match(conflict, arg) for arg in args):
        raise TypeError("Conflicting Claude session arguments")
    profile = config["profile"]
    sandbox = profile.get("sandbox", config.get("sandbox"))
    managed = ["-p", "--input-format", "stream-json", "--output-format", "stream-json",
               "--verbose", "--permission-prompt-tool", "stdio"]
    if sandbox:
        managed += ["--permission-mode", _PERMISSION[sandbox]]
    managed += _optional(("--model", profile.get("model", config.get("model"))), ("--resume", config.get("sessionId")))
    if config.get("isolation") is not None:
        managed += ["--strict-mcp-config", "--setting-sources", ""]
    managed += _optional(("--mcp-config", mcp_path))
    return compose_flags(args, managed, [
        *_PRINT, _option("--input-format"), _switch("--verbose"), _option("--permission-prompt-tool"),
        _option("--permission-mode"), _option("--model"),
    ])


def _claude(ctx):
    profile, turn = ctx["profile"], ctx["turn"]
    fmt = _format(profile)
    managed = ["-p", "--output-format", fmt]
    if fmt == "stream-json":
        managed.append("--verbose")
    managed += ["--permission-mode", _PERMISSION[ctx["sandbox"]]]
    if ctx.get("isolated"):
        managed += ["--strict-mcp-config", "--setting-sources", ""]
    managed += _optional(("--resume", ctx.get("sessionId")), ("--model", ctx.get("model")), ("--effort", ctx.get("effort")))
    if "outputSchema" in turn:
        managed += ["--json-schema", json.dumps(turn["outputSchema"], separators=(",", ":"), ensure_ascii=False)]
    if ctx.get("ephemeral"):
        managed.append("--no-session-persistence")
    if ctx.get("mcpServers"):
        servers = {s["name"]: {k: v for k, v in s.items() if k != "name"} for s in ctx["mcpServers"]}
        managed += flag_value("--mcp-config", ctx["writeJson"]("mcp", {"mcpServers": servers}))
    args = compose_flags(profile.get("extraArgs", []), managed, [
        *_PRINT, *map(_switch, _STREAM), _option("--permission-mode"), _option("-r", "--resume"),
        _option("--model"), _option("--effort"), _option("--json-schema"), _switch("--no-session-persistence"),
        _switch("--strict-mcp-config"), _option("--setting-sources"),
    ])
    args = _toggles(args, turn.get("ephemeral", profile.get("ephemeral")), "--no-session-persistence")
    return {"args": _toggles(args, fmt == "stream-json", *_STREAM), "stdin": turn["prompt"]}


def _antigravity(ctx):
    profile, turn = ctx["profile"], ctx["turn"]
    mode = {"read-only": "plan", "workspace-write": "accept-edits", "danger-full-access": "auto"}
    managed = ["--mode", mode[ctx["sandbox"]], "--output-format", _format(profile)]
    if ctx.get("isolated"):
        managed += ["--no-server", "--disable-slash-commands"]
    managed += _optional(("--resume", ctx.get("sessionId")), ("--model", ctx.get("model")), ("--effort", ctx.get("effort")))
    if "outputSchema" in turn:
        managed += flag_value("--json-schema", ctx["writeJson"]("schema", turn["outputSchema"]))
    managed.append("--print=" + turn["prompt"])
    args = compose_flags(profile.get("extraArgs", []), managed, [
        _option("--mode"), _option("--output-format"), _option("-r", "--resume", "--conversation"),
        _option("--model"), _option("--effort"), _option("--json-schema"), _option("-p", "--print", "--prompt"),
        _switch("--no-server"), _switch("--disable-slash-commands"),
    ])
    return {"args": args if profile.get("antigravityCommand") == "print" else ["chat", *args]}


def _opencode(ctx):
    managed = ["--format", "json", "--agent", "plan" if ctx["sandbox"] == "read-only" else "build"]
    managed += _optional(("--session", ctx.get("sessionId")), ("--model", ctx.get("model")), ("--variant", ctx.get("effort")))
    args = compose_flags(ctx["profile"].get("extraArgs", []), managed, [
        _option("--format"), _option("--agent"), _option("-s", "--session"), _option("-m", "--model"),
        _option("--variant"),
    ], [ctx["turn"]["prompt"]])
    return {"args": ["run", *args]}


def _cursor(ctx):
    profile, sandbox = ctx["profile"], ctx["sandbox"]
    fmt = _format(profile)
    managed = ["-p", "--output-format", fmt, *flag_value("--workspace", ctx["cwd"])]
    managed += _optional(("--resume", ctx.get("sessionId")), ("--model", ctx.get("model")))
    if sandbox == "read-only":
        managed += ["--mode", "plan"]
    managed += ["--sandbox", "disabled" if sandbox == "danger-full-access" else "enabled"]
    args = compose_flags(profile.get("extraArgs", []), managed, [
        *_PRINT, _option("--workspace"), _option("--resume"), _option("--model"), _option("--mode"),
        _option("--sandbox"), _switch("--stream-partial-output"),
    ], [ctx["turn"]["prompt"]])
    return {"args": _toggles(args, fmt == "stream-json", "--stream-partial-output")}


_PLACEHOLDER = re.compile(r"\{\{\s*(prompt|session_id|model|effort|cwd|schema_file)\s*\}\}")


def custom_template(profile, session_id):
    args = profile.get("runArgs", [])
    if session_id:
        args = profile.get("resumeArgs", args)
    flags = profile.get("singletonFlags", [])
    base = deduplicate_flags(args, flags)
    template = deduplicate_flags([*base, *profile.get("extraArgs", [])], flags)
    return template, {key for arg in template for key in _PLACEHOLDER.findall(arg)}


def _custom(ctx):
    profile, turn = ctx["profile"], ctx["turn"]
    template, keys = custom_template(profile, ctx.get("sessionId"))
    if ctx.get("sessionId") and "session_id" not in keys:
        raise UnsupportedCapabilityError("session_id")
    values = {"cwd": ctx["cwd"], "model": ctx.get("model"), "effort": ctx.get("effort"),
              "session_id": ctx.get("sessionId"), "prompt": turn["prompt"]}
    if "outputSchema" in turn:
        values["schema_file"] = ctx["writeJson"]("schema", turn["outputSchema"])

    def expand(arg):
        return _PLACEHOLDER.sub(lambda m: values.get(m[1]) or "", arg)

    options = {name for flag in profile.get("singletonFlags", []) if flag["takesValue"] for name in flag["names"]}
    before, tail = split_args(template)
    tokens = iter(before)
    args = []
    for token in tokens:
        if token in options:
            args += flag_value(token, expand(next(tokens)))
        else:
            args.append(expand(token))
    result = {"args": [*args, *map(expand, tail)]}
    if "prompt" not in keys:
        result["stdin"] = turn["prompt"]
    return result


BUILDERS = {"codex": _codex, "claude": _claude, "opencode": _opencode, "cursor": _cursor,
            "antigravity": _antigravity, "custom": _custom}
