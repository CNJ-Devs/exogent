"""Build argv without letting caller-supplied literals change managed options."""

import json
import re

from ._probe import merge_probe_env, probe_cli_help_sync, resolve_executable_path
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


def _probe_help(ctx, command, help_args):
    if ctx.get("cliHelp") is not None:
        return ctx["cliHelp"]
    if ctx.get("skipCliProbe"):
        return None
    profile = ctx["profile"]
    env = ctx.get("probeEnv")
    if env is None:
        env = merge_probe_env(None, profile.get("env"))
    result = probe_cli_help_sync(
        command, help_args,
        command_args=profile.get("commandArgs", ()), env=env, cwd=ctx.get("cwd"),
    )
    return result["text"] if result is not None else None


# ---------------------------------------------------------------------------
# Codex
# ---------------------------------------------------------------------------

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


# ---------------------------------------------------------------------------
# Claude Code
# ---------------------------------------------------------------------------

# Interactive stream-json sessions delegate non-edit approvals over --permission-prompt-tool stdio.
_CLAUDE_STREAM_PERMISSION = {
    "read-only": "plan", "workspace-write": "acceptEdits", "danger-full-access": "bypassPermissions",
}
_STREAM = ("--verbose", "--include-partial-messages", "--include-hook-events",
           "--forward-subagent-text", "--replay-user-messages")
_PRINT = [_switch("-p", "--print"), _option("--output-format")]


def _parse_claude_permission_choices(help_text):
    block = re.search(
        r"(?:^|\n)\s*--permission-mode\b[\s\S]*?(?=\n\s*(?:-\w|--[a-zA-Z0-9])|\n\s*\n|\Z)",
        help_text,
    )
    if not block:
        return None
    choices_match = re.search(r"\(choices:\s*([^)]+)\)", block.group(0), re.I)
    if not choices_match:
        return None
    choices = [
        m.group(1) or m.group(2) or m.group(3)
        for m in re.finditer(r'"([^"]+)"|\'([^\']+)\'|([a-zA-Z0-9_-]+)', choices_match.group(1))
    ]
    return choices or None


def _explicit_command(profile, default):
    if profile and profile.get("command") is not None:
        return profile["command"]
    return default


def _claude_headless_permission_mode(ctx):
    sandbox = ctx["sandbox"]
    if sandbox == "read-only":
        return "plan"
    if sandbox == "danger-full-access":
        return "bypassPermissions"
    command = _explicit_command(ctx["profile"], "claude")
    help_text = _probe_help(ctx, command, ["--help"])
    choices = _parse_claude_permission_choices(help_text) if help_text is not None else None
    if choices is not None and "auto" not in choices:
        raise UnsupportedCapabilityError(
            "Claude CLI does not support --permission-mode auto for headless workspace-write; "
            "upgrade Claude Code CLI or explicitly choose read-only or danger-full-access."
        )
    return "auto"


def claude_stream_args(config, args, mcp_path=None):
    conflict = r"^(?:--|-[cr]|--(?:continue|resume|fork-session|session-id|no-session-persistence|json-schema|permission-prompts))(?:=|$)"
    if any(re.match(conflict, arg) for arg in args):
        raise TypeError("Conflicting Claude session arguments")
    profile = config["profile"]
    sandbox = profile.get("sandbox", config.get("sandbox"))
    managed = ["-p", "--input-format", "stream-json", "--output-format", "stream-json",
               "--verbose", "--permission-prompt-tool", "stdio"]
    if sandbox:
        managed += ["--permission-mode", _CLAUDE_STREAM_PERMISSION[sandbox]]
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
    managed += ["--permission-mode", _claude_headless_permission_mode(ctx)]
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


# ---------------------------------------------------------------------------
# Antigravity
# ---------------------------------------------------------------------------

_AGY_MODE = {"read-only": "plan", "workspace-write": "auto", "danger-full-access": "auto"}
_AGY_EMBEDDED_TIER = re.compile(r"-(none|low|medium|high|xhigh|max)$", re.I)


def _assert_antigravity_sandbox(ctx):
    command = _explicit_command(ctx["profile"], "agy")
    help_text = _probe_help(ctx, command, ["--help"])
    if help_text is None or not re.search(r"(?:^|[\s,])--mode\b", help_text):
        return
    if re.search(r"(?:^|[\s,])--sandbox\b", help_text) is None:
        raise UnsupportedCapabilityError(
            "Antigravity CLI does not support --sandbox for headless workspace-write; "
            "upgrade agy CLI or explicitly choose read-only or danger-full-access."
        )


def _strip_effort_extra(extra_args):
    if not extra_args:
        return extra_args
    before, tail = split_args(extra_args)
    validated = compose_flags(before, [], [_option("--effort")])
    cleaned = []
    i = 0
    while i < len(validated):
        token = validated[i]
        if token == "--effort":
            i += 2
            continue
        if token.startswith("--effort="):
            i += 1
            continue
        cleaned.append(token)
        i += 1
    return cleaned + tail


def _antigravity(ctx):
    profile, turn = ctx["profile"], ctx["turn"]
    sandbox = ctx["sandbox"]
    managed = ["--mode", _AGY_MODE[sandbox], "--output-format", _format(profile)]
    if sandbox == "workspace-write":
        _assert_antigravity_sandbox(ctx)
        managed.append("--sandbox")
    if ctx.get("isolated"):
        managed += ["--no-server", "--disable-slash-commands"]
    model = ctx.get("model")
    effort = ctx.get("effort")
    managed += _optional(("--resume", ctx.get("sessionId")), ("--model", model))

    # Live agy fails if --effort is passed alongside a model ID that embeds a reasoning tier suffix.
    tier_match = _AGY_EMBEDDED_TIER.search(model) if model else None
    embedded_tier = tier_match.group(1).lower() if tier_match else None
    extra_args = profile.get("extraArgs", [])
    if effort:
        if embedded_tier:
            if embedded_tier != effort.lower():
                raise UnsupportedCapabilityError(
                    f"effort={effort} conflicts with Antigravity model {model} (embedded tier {embedded_tier})"
                )
            extra_args = _strip_effort_extra(extra_args)
        else:
            managed += flag_value("--effort", effort)

    if "outputSchema" in turn:
        managed += flag_value("--json-schema", ctx["writeJson"]("schema", turn["outputSchema"]))
    managed.append("--print=" + turn["prompt"])
    args = compose_flags(extra_args, managed, [
        _option("--mode"), _switch("--sandbox"), _option("--output-format"),
        _option("-r", "--resume", "--conversation"), _option("--model"), _option("--effort"),
        _option("--json-schema"), _option("-p", "--print", "--prompt"),
        _switch("--no-server"), _switch("--disable-slash-commands"),
    ])
    return {"args": args if profile.get("antigravityCommand") == "print" else ["chat", *args]}


# ---------------------------------------------------------------------------
# OpenCode
# ---------------------------------------------------------------------------

def _opencode_run_capabilities(ctx):
    command = _explicit_command(ctx["profile"], "opencode")
    help_text = _probe_help(ctx, command, ["run", "--help"])
    has_help = (
        help_text is not None
        and re.search(r"(?:^|[\s,])--(?:format|agent|model|variant|auto|standalone|server|attach)\b", help_text) is not None
    )
    if not has_help:
        return {"is_v1": False, "supports_auto": True, "supports_standalone": True}
    if re.search(r"(?:^|[\s,])--variant\b", help_text):
        return {"is_v1": True, "supports_auto": False, "supports_standalone": False}
    return {
        "is_v1": False,
        "supports_auto": re.search(r"(?:^|[\s,])--auto\b", help_text) is not None,
        "supports_standalone": re.search(r"(?:^|[\s,])--standalone\b", help_text) is not None,
    }


def _opencode(ctx):
    profile, sandbox = ctx["profile"], ctx["sandbox"]
    model, effort = ctx.get("model"), ctx.get("effort")
    caps = _opencode_run_capabilities(ctx)
    if caps["is_v1"]:
        managed = ["--format", "json", "--agent", "plan" if sandbox == "read-only" else "build"]
        managed += _optional(("--session", ctx.get("sessionId")), ("--model", model), ("--variant", effort))
        args = compose_flags(profile.get("extraArgs", []), managed, [
            _option("--format"), _option("--agent"), _option("-s", "--session"), _option("-m", "--model"),
            _option("--variant"),
        ], [ctx["turn"]["prompt"]])
        return {"args": ["run", *args]}

    if effort and (not model or not model.split("#", 1)[0].strip()):
        raise UnsupportedCapabilityError(
            "OpenCode v2 requires --model provider/model#variant when effort is requested (no standalone --variant flag)."
        )
    managed = ["--format", "json", "--agent", "plan" if sandbox == "read-only" else "build"]
    if sandbox != "read-only" and caps["supports_auto"]:
        managed.append("--auto")
    if ctx.get("isolated") and caps["supports_standalone"]:
        managed.append("--standalone")
    managed += _optional(("--session", ctx.get("sessionId")))
    if model:
        if effort:
            base_model = model.split("#", 1)[0]
            managed += flag_value("--model", f"{base_model}#{effort}")
        else:
            managed += flag_value("--model", model)
    args = compose_flags(profile.get("extraArgs", []), managed, [
        _option("--format"), _option("--agent"), _switch("--auto"), _switch("--standalone"),
        _option("-s", "--session"), _option("-m", "--model"),
    ], [ctx["turn"]["prompt"]])
    args = _toggles(args, False if sandbox == "read-only" else None, "--auto")
    return {"args": ["run", *args]}


# ---------------------------------------------------------------------------
# Cursor / Grok Build
# ---------------------------------------------------------------------------

_CURSOR_COMMAND_FALLBACKS = ("cursor-agent", "agent", "grok")
_DEFAULT_UNIFIED_CURSOR_EFFORTS = ("low", "medium", "high", "xhigh")


def resolve_cursor_command(profile, env=None):
    if profile and profile.get("command") is not None:
        return profile["command"]
    merged = merge_probe_env(env, profile.get("env") if profile else None)
    for candidate in _CURSOR_COMMAND_FALLBACKS:
        if resolve_executable_path(candidate, merged):
            return candidate
    return "cursor-agent"


def _parse_cursor_option_choices(help_text, option_name):
    escaped = re.escape(option_name)
    block = re.search(
        rf"(?:^|\n)\s*(?:-\w,\s*)?{escaped}\b[\s\S]*?(?=\n\s*(?:-\w|--[a-zA-Z0-9])|\n\s*\n|\Z)",
        help_text,
    )
    if not block:
        return None
    choices_match = re.search(r"(?:\[possible values:\s*([^\]]+)\]|\(choices:\s*([^)]+)\))", block.group(0), re.I)
    if not choices_match:
        return None
    raw_choices = choices_match.group(1) if choices_match.group(1) is not None else choices_match.group(2)
    choices = [
        m.group(1) or m.group(2) or m.group(3)
        for m in re.finditer(r'"([^"]+)"|\'([^\']+)\'|([a-zA-Z0-9_-]+)', raw_choices)
    ]
    return choices or None


def _parse_cursor_help(help_text):
    has_help = (
        help_text is not None
        and re.search(r"(?:^|[\s,])--(?:output-format|sandbox|workspace|permission-mode|cwd)\b", help_text) is not None
    )
    if not has_help:
        return {
            "has_help": False,
            "is_unified": False,
            "permission_mode_choices": None,
            "supports_cwd": False,
            "supports_force": True,
            "supports_trust": True,
            "supports_include_partial_messages": False,
            "supports_stream_partial_output": True,
            "effort_flag": None,
            "supported_efforts": (),
        }
    is_unified = re.search(r"(?:^|[\s,])--permission-mode\b", help_text) is not None
    supports_reasoning_effort = re.search(r"(?:^|[\s,])--reasoning-effort\b", help_text) is not None
    supports_effort = re.search(r"(?:^|[\s,])--effort\b", help_text) is not None
    effort_flag = "--reasoning-effort" if supports_reasoning_effort else ("--effort" if supports_effort else None)
    parsed_efforts = _parse_cursor_option_choices(help_text, effort_flag) if effort_flag else None
    return {
        "has_help": True,
        "is_unified": is_unified,
        "permission_mode_choices": _parse_cursor_option_choices(help_text, "--permission-mode") if is_unified else None,
        "supports_cwd": re.search(r"(?:^|[\s,])--cwd\b", help_text) is not None,
        "supports_force": re.search(r"(?:^|[\s,])(?:-f|--force)\b", help_text) is not None,
        "supports_trust": re.search(r"(?:^|[\s,])--trust\b", help_text) is not None,
        "supports_include_partial_messages": re.search(r"(?:^|[\s,])--include-partial-messages\b", help_text) is not None,
        "supports_stream_partial_output": re.search(r"(?:^|[\s,])--stream-partial-output\b", help_text) is not None,
        "effort_flag": effort_flag,
        "supported_efforts": tuple(parsed_efforts) if parsed_efforts else (_DEFAULT_UNIFIED_CURSOR_EFFORTS if effort_flag else ()),
    }


def _probe_cursor_capabilities(profile, context=None):
    ctx = context or {}
    help_text = ctx.get("cliHelp")
    if help_text is None and not ctx.get("skipCliProbe"):
        env = ctx.get("probeEnv")
        if env is None:
            env = merge_probe_env(None, profile.get("env") if profile else None)
        command = resolve_cursor_command(profile, env)
        result = probe_cli_help_sync(
            command, ["--help"],
            command_args=(profile.get("commandArgs", ()) if profile else ()), env=env, cwd=ctx.get("cwd"),
        )
        help_text = result["text"] if result is not None else None
    return _parse_cursor_help(help_text)


def cursor_supported_efforts(profile, context=None):
    return _probe_cursor_capabilities(profile, context)["supported_efforts"]


def _cursor_capabilities(ctx):
    return _probe_cursor_capabilities(ctx["profile"], {
        "cwd": ctx.get("cwd"),
        "probeEnv": ctx.get("probeEnv"),
        "skipCliProbe": ctx.get("skipCliProbe"),
        "cliHelp": ctx.get("cliHelp"),
    })


def _cursor(ctx):
    profile, sandbox = ctx["profile"], ctx["sandbox"]
    fmt = _format(profile)
    caps = _cursor_capabilities(ctx)
    dir_flag = "--cwd" if caps["supports_cwd"] else "--workspace"
    managed = ["-p", "--output-format", fmt, *flag_value(dir_flag, ctx["cwd"])]
    managed += _optional(("--resume", ctx.get("sessionId")), ("--model", ctx.get("model")))
    if ctx.get("effort") and caps["effort_flag"]:
        managed += flag_value(caps["effort_flag"], ctx["effort"])

    if caps["is_unified"]:
        if sandbox == "read-only":
            managed += ["--permission-mode", "plan", "--sandbox", "enabled"]
        elif sandbox == "danger-full-access":
            managed += ["--permission-mode", "bypassPermissions", "--sandbox", "disabled"]
        else:
            choices = caps["permission_mode_choices"]
            if choices is not None and "auto" not in choices:
                raise UnsupportedCapabilityError(
                    "Cursor CLI does not support --permission-mode auto for headless workspace-write; "
                    "upgrade Cursor/Grok CLI or explicitly choose read-only or danger-full-access."
                )
            managed += ["--permission-mode", "auto", "--sandbox", "enabled"]
        if fmt == "stream-json" and caps["supports_include_partial_messages"]:
            managed.append("--include-partial-messages")
    else:
        if sandbox == "read-only":
            managed += ["--mode", "plan"]
        managed += ["--sandbox", "disabled" if sandbox == "danger-full-access" else "enabled"]
        if sandbox != "read-only" and caps["supports_force"]:
            managed.append("--force")
        if caps["supports_trust"]:
            managed.append("--trust")

    args = compose_flags(profile.get("extraArgs", []), managed, [
        _switch("-p", "--print", "--single"),
        _option("--output-format"),
        _option("--cwd", "--workspace"),
        _option("-r", "--resume"),
        _option("-m", "--model"),
        _option("--reasoning-effort", "--effort"),
        _option("--permission-mode", "--mode"),
        _option("--sandbox"),
        _switch("-f", "--force", "--yolo"),
        _switch("--always-approve"),
        _switch("--trust"),
        _switch("--include-partial-messages"),
        _switch("--stream-partial-output"),
    ], [ctx["turn"]["prompt"]])

    args = _toggles(args, False if sandbox == "read-only" else None, "-f", "--force", "--yolo", "--always-approve")
    args = _toggles(args, None, "--trust")
    if caps["is_unified"]:
        args = _toggles(
            args,
            None if (fmt == "stream-json" and caps["supports_include_partial_messages"]) else False,
            "--include-partial-messages",
        )
        args = _toggles(
            args,
            None if (fmt == "stream-json" and caps["supports_stream_partial_output"]) else False,
            "--stream-partial-output",
        )
    else:
        args = _toggles(args, None if fmt == "stream-json" else False, "--stream-partial-output")
        args = _toggles(
            args,
            None if (fmt == "stream-json" and (not caps["has_help"] or caps["supports_include_partial_messages"])) else False,
            "--include-partial-messages",
        )
    return {"args": args}


# ---------------------------------------------------------------------------
# Custom
# ---------------------------------------------------------------------------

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
