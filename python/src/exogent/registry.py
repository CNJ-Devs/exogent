"""Offline validation and stable distribution selection for ACP Registry v1."""

import re
from urllib.parse import urlsplit


def _require(condition, field):
    if not condition:
        raise TypeError("Invalid ACP Registry " + field)


def _text(value):
    return isinstance(value, str) and "\0" not in value


def launch_spec(command, args, env):
    if not _text(command) or not command.strip():
        raise TypeError("Invalid launch command")
    if not isinstance(args, list) or not all(map(_text, args)):
        raise TypeError("Invalid launch arguments")
    if not isinstance(env, dict) or any(
        not _text(k) or not k or "=" in k or not _text(v) for k, v in env.items()
    ):
        raise TypeError("Invalid launch environment")
    return {"command": command, "args": list(args), "env": dict(env)}


def _record(value, fields):
    _require(isinstance(value, dict) and value and value.keys() <= fields, "record")
    return value


def _match(value, pattern, name):
    _require(isinstance(value, str) and re.fullmatch(pattern, value, re.ASCII), name)
    return value


def _uri(value, name):
    _require(_text(value) and not re.search(r"\s", value), name)
    try:
        uri = urlsplit(value)
        if uri.scheme in ("http", "https", "ftp", "ws", "wss"):
            _require(uri.hostname, name)
        # urlsplit defers validation of a malformed or out-of-range port until access.
        _ = uri.port
        _require(uri.scheme, name)
    except ValueError:
        raise TypeError("Invalid ACP Registry " + name) from None


_TARGETS = {f"{platform}-{cpu}{suffix}" for platform in ("darwin", "linux", "windows")
            for cpu in ("aarch64", "x86_64") for suffix in (("", "-musl") if platform == "linux" else ("",))}


def _target(options):
    platform, arch = options.get("platform"), options.get("arch")
    if platform == "win32":
        platform = "windows"
    if arch in ("x64", "arm64"):
        arch = "x86_64" if arch == "x64" else "aarch64"
    if "libc" in options:
        _require(platform == "linux" and options["libc"] in ("musl", "glibc"), "libc")
    _require(arch in ("aarch64", "x86_64"), "architecture")
    target = f"{platform}-{arch}" + ("-musl" if options.get("libc") == "musl" else "")
    _require(target in _TARGETS, "binary target")
    return target


def _distributions(value):
    distributions = _record(value, {"binary", "npx", "uvx"})
    launches = {}
    if "binary" in distributions:
        for target, raw in _record(distributions["binary"], _TARGETS).items():
            spec = _record(raw, {"archive", "sha256", "cmd", "args", "env"})
            _uri(spec.get("archive"), "archive")
            if "sha256" in spec:
                _match(spec["sha256"], r"[0-9a-fA-F]{64}", "sha256")
            launch = launch_spec(spec.get("cmd"), spec.get("args", []), spec.get("env", {}))
            # A package runner must be explicitly selected, even on a missing binary target.
            _require(not re.search(r"(?:^|[\\/])(?:npx|uvx)(?:\.(?:exe|cmd|bat|ps1))?$",
                                   launch["command"].strip(), re.I), "binary command")
            launches[target] = launch
    for runner in ("npx", "uvx"):
        if runner in distributions:
            spec = _record(distributions[runner], {"package", "args", "env"})
            package = spec.get("package")
            _require(_text(package) and re.fullmatch(r"(?!-)\S+", package), "package")
            launch = launch_spec(runner, spec.get("args", []), spec.get("env", {}))
            launch["args"].insert(0, package)
            launches[runner] = launch
    return launches


def parse_acp_registry_entry(entry, options=None):
    options = {} if options is None else options
    _require(isinstance(entry, dict) and isinstance(options, dict), "entry")
    for source, key in ((options, "registryVersion"), (entry, "registryVersion"), (entry, "schemaVersion")):
        if key in source:
            _match(source[key], r"1\.\d+\.\d+", "version")
    if "$schema" in entry:
        schema = entry["$schema"]
        _require(isinstance(schema, str) and schema.strip(), "schema")
        match = re.search(r"(?:^|/)registry/v([^/]+)/", schema)
        _require(not match or match[1] == "1", "version")
    _match(entry.get("id"), r"[a-z][a-z\d-]*", "agent ID")
    _match(entry.get("version"), r"\d+\.\d+\.\d+", "agent version")
    for field in ("name", "description"):
        _require(isinstance(entry.get(field), str) and entry[field].strip(), field)
    if entry["id"] != "dimcode" or "license_url" in entry:
        _uri(entry.get("license_url"), "license_url")
    for field in ("repository", "website"):
        if field in entry:
            _uri(entry[field], field)
    for field in ("license", "icon"):
        _require(field not in entry or isinstance(entry[field], str), field)
    authors = entry.get("authors", [])
    _require(isinstance(authors, list) and all(isinstance(a, str) for a in authors), "authors")
    if "preview" in entry:
        preview = _record(entry["preview"], {"version", "distribution"})
        _match(preview.get("version"), r"\d+\.\d+\.\d+(-preview\.\d+)?", "preview version")
        _distributions(preview.get("distribution"))
    launches = _distributions(entry.get("distribution"))
    choice = options.get("distribution", "binary")
    _require(choice in ("binary", "npx", "uvx"), "distribution choice")
    target = _target(options) if choice == "binary" else choice
    if target not in launches:
        raise ValueError("Requested ACP Registry distribution unavailable")
    return launches[target]
