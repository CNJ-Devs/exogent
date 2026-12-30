import unittest
from unittest.mock import patch

from support import ROOT
from exogent import parse_acp_registry_entry as parse

LINUX = {"platform": "linux", "arch": "x64"}
ARCHIVE = {"archive": "https://example.invalid/agent.tar.gz", "cmd": "./agent"}
BINARY = {"linux-x86_64": ARCHIVE}
ENTRY = {
    "id": "sample-agent", "name": "Sample", "description": "Test agent", "version": "3.12.7",
    "license_url": "https://example.invalid/license",
    "distribution": {
        "binary": BINARY,
        "npx": {"package": "@example/agent@3.12.7", "args": ["--acp"], "env": {"EXAMPLE": "1"}},
        "uvx": {"package": "agent==3.12.7", "args": ["serve", "two words"]},
    },
}


class RegistryTests(unittest.TestCase):
    def test_registry_and_agent_versions_are_independent(self):
        schema = "https://cdn.agentclientprotocol.com/registry/v1/latest/agent.schema.json"
        entry = {**ENTRY, "$schema": schema}
        self.assertEqual(parse(entry, {**LINUX, "registryVersion": "1.0.0"}),
                         {"command": "./agent", "args": [], "env": {}})
        with self.assertRaises(TypeError):
            parse({**entry, "$schema": schema.replace("v1/", "v2/")}, LINUX)
        for value in ("2.0.0", "1.", "0.9.0", "1.0.0-preview.1", ""):
            with self.assertRaises(TypeError):
                parse(entry, {**LINUX, "registryVersion": value})
            for key in ("registryVersion", "schemaVersion"):
                with self.assertRaises(TypeError):
                    parse({**entry, key: value}, LINUX)

    def test_all_binary_targets_snapshot_argv_and_environment(self):
        for platform, arch, target in (
            ("darwin", "arm64", "darwin-aarch64"), ("darwin", "x64", "darwin-x86_64"),
            ("linux", "aarch64", "linux-aarch64"), ("linux", "x86_64", "linux-x86_64"),
            ("linux", "arm64", "linux-aarch64-musl"), ("linux", "x64", "linux-x86_64-musl"),
            ("windows", "arm64", "windows-aarch64"), ("win32", "x64", "windows-x86_64"),
        ):
            spec = {**ARCHIVE, "cmd": "./" + target, "sha256": "aB" * 32, "args": ["stdio"], "env": {"K": "a b"}}
            settings = {"platform": platform, "arch": arch}
            if target.endswith("-musl"):
                settings["libc"] = "musl"
            result = parse({**ENTRY, "distribution": {"binary": {target: spec}}}, settings)
            spec["args"].append("later")
            spec["env"].clear()
            self.assertEqual(result, {"command": "./" + target, "args": ["stdio"], "env": {"K": "a b"}})

    def test_architecture_cannot_override_the_libc_selection(self):
        for cpu in ("aarch64", "x86_64"):
            entry = {**ENTRY, "distribution": {"binary": {f"linux-{cpu}-musl": ARCHIVE}}}
            with self.assertRaisesRegex(TypeError, "architecture"):
                parse(entry, {"platform": "linux", "arch": cpu + "-musl", "libc": "glibc"})

    def test_stable_only_offline_without_executing_or_substituting_runners(self):
        preview = {"version": "4.0.0-preview.1", "distribution": {"npx": {"package": "different"}}}
        with patch("socket.socket") as connect, patch("subprocess.Popen") as spawn:
            for runner in ("npx", "uvx"):
                package = ENTRY["distribution"][runner]
                result = parse({**ENTRY, "preview": preview}, {"distribution": runner})
                self.assertEqual(result, {"command": runner, "args": [package["package"], *package["args"]],
                                          "env": package.get("env", {})})
            for options in ({"platform": "win32", "arch": "x64"}, {**LINUX, "libc": "musl"}):
                with self.assertRaises(ValueError):
                    parse(ENTRY, options)
            for options in ({}, {**LINUX, "arch": "x86"}, {**LINUX, "libc": "unknown"}, {"distribution": "pip"}):
                with self.assertRaises(TypeError):
                    parse(ENTRY, options)
            connect.assert_not_called()
            spawn.assert_not_called()

    def test_validate_all_distributions_including_unselected_and_preview(self):
        for update in (
            {"id": "Bad Agent"}, {"name": " "}, {"description": 1}, {"version": "1.0.0-rc.1"},
            {"website": "bad"}, {"authors": [True]}, {"license_url": "https://host:99999"},
            {"preview": {"version": "1.2.3"}}, {"preview": {"version": "1.2.3", "distribution": {"npx": {}}}},
        ):
            with self.subTest(update=update), self.assertRaises(TypeError):
                parse({**ENTRY, **update}, LINUX)
        for bad in (None, {}, {"zip": {}}, {"binary": {}}, {"binary": {"linux": ARCHIVE}},
                    {"binary": BINARY, "npx": {"package": "-y"}}, {"binary": BINARY, "uvx": {"package": ""}},
                    {"binary": BINARY, "npx": {"package": "agent", "command": "other"}}):
            with self.subTest(distribution=bad), self.assertRaises(TypeError):
                parse({**ENTRY, "distribution": bad}, LINUX)
        for update in (
            {"archive": None}, {"archive": "invalid"}, {"cmd": ""}, {"cmd": "a\0b"}, {"cmd": ["x"]},
            {"cmd": "npx"}, {"cmd": "./uvx"}, {"cmd": r"C:\bin\NPX.CMD"}, {"sha256": "xyz"},
            {"args": "--acp"}, {"args": [1]}, {"args": ["\0"]}, {"env": []}, {"env": {"a": 1}},
            {"env": {"a=b": "b"}}, {"env": {"a": "b\0c"}}, {"unexpected": "value"},
        ):
            distribution = {**ENTRY["distribution"], "binary": {"linux-x86_64": {**ARCHIVE, **update}}}
            with self.subTest(update=update), self.assertRaises(TypeError):
                parse({**ENTRY, "distribution": distribution}, {"distribution": "uvx"})

    def test_license_url_exemption_is_narrow(self):
        entry = {k: v for k, v in ENTRY.items() if k != "license_url"}
        with self.assertRaises(TypeError):
            parse(entry, LINUX)
        self.assertEqual(parse({**entry, "id": "dimcode"}, LINUX)["command"], "./agent")
        with self.assertRaises(TypeError):
            parse({**entry, "id": "dimcode", "license_url": False}, LINUX)
