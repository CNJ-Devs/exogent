import os
import stat
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from support import ROOT
from exogent.core import UnsupportedCapabilityError
from exogent.isolation import (
    create_isolated_sign_in_spec, launch_environment, prepare_isolated_profile, session_environment,
)


class IsolatedProfiles(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.base = Path(temp.name).resolve()
        self.root = self.base / "profiles" / "account"
        self.config = {"profileDir": str(self.root), "isolatedKeychain": True}
        self.workspace = self.base / "workspace"
        self.workspace.mkdir()
        self.session = {
            "profile": {}, "cwd": str(self.workspace), "isolation": self.config,
            "options": {"trustProfile": "isolated-app", "executionMode": "auto"},
        }

    def test_private_paths_reused_and_permissions_repaired(self):
        first = prepare_isolated_profile(self.config, "codex")
        state = Path(first["env"]["CODEX_HOME"]) / "auth.json"
        state.write_text("app state")
        (self.root / "home").chmod(0o755)
        self.assertEqual(prepare_isolated_profile(self.config, "codex"), first)
        self.assertEqual(state.read_text(), "app state")
        for name in ("", "home", "xdg", "xdg/config", "xdg/data", "xdg/cache", "tmp",
                     "codex", "claude", "opencode", "antigravity", "cursor"):
            path = self.root / name
            self.assertTrue(path.is_dir())
            if os.name == "posix":
                self.assertEqual(stat.S_IMODE(path.stat().st_mode), 0o700)
        self.assertEqual((self.root / "codex/config.toml").read_text(),
                         'cli_auth_credentials_store = "file"\nmcp_oauth_credentials_store = "file"\n')

    def test_allowlist_then_overrides_then_pinned_paths(self):
        config = dict(self.config, baseEnvKeys=["LANG"], envAllowlist=["VISIBLE", "DELETE"],
                      envOverrides={"X": "config", "DELETE": None})
        options = {"isolation": config, "envOverrides": {"X": "call", "HOME": "/other", "CODEX_HOME": "/other"}}
        with patch.dict(os.environ, VISIBLE="yes", DELETE="old", OPENAI_API_KEY="secret", LANG="C"):
            prepare = launch_environment("codex", {"env": {"ITEM": "value", "X": "profile"}}, options)
        prepared = prepare()
        self.assertTrue(prepared["clearEnv"])
        env = prepared["envOverrides"]
        self.assertEqual(env["HOME"], str(self.root / "home"))
        self.assertEqual(env["CODEX_HOME"], str(self.root / "codex"))
        self.assertEqual(env["TMPDIR"], str(self.root / "tmp"))
        for key in ("PATH", "DELETE", "OPENAI_API_KEY"):
            self.assertNotIn(key, env)
        for key, value in {"X": "call", "LANG": "C", "VISIBLE": "yes", "ITEM": "value"}.items():
            self.assertEqual(env[key], value)
        env["HOME"] = "/changed"
        self.assertEqual(prepare()["envOverrides"]["HOME"], str(self.root / "home"))

    def test_unsafe_configuration_fails_before_creating_profile(self):
        for bad in ("", "relative", "/", str(ROOT), str(Path.home()), str(Path.home() / ".codex/other"),
                    str(self.root) + "\0x", str(self.root / "../other"), str(self.root) + "\\..\\other"):
            with self.subTest(bad=bad), self.assertRaises(TypeError):
                prepare_isolated_profile({"profileDir": bad})
        for bad in ({"allowHostAuthFallback": True}, {"disableGlobalMcp": False}, {"baseEnvKeys": ["SECRET"]},
                    {"envAllowlist": ["X=Y"]}, {"envOverrides": {"BAD\0NAME": "x"}},
                    {"envOverrides": {"EXAMPLE": "x\0y"}}):
            with self.subTest(bad=bad), self.assertRaises(TypeError):
                prepare_isolated_profile({**self.config, **bad})
        with patch.dict(os.environ, CODEX_HOME=str(self.root.parent)), self.assertRaises(TypeError):
            prepare_isolated_profile(self.config, "codex")
        self.assertFalse(self.root.exists())

    def test_host_auth_and_sandbox_transports_require_explicit_selection(self):
        config = {"cwd": str(self.workspace), "options": {"trustProfile": "external-sandbox"}}
        with self.assertRaises(UnsupportedCapabilityError):
            session_environment("codex", config)
        config["spawnTransport"] = lambda spec, launch: launch(spec)
        self.assertEqual(session_environment("codex", config)(), {"envOverrides": {}})
        config["options"]["trustProfile"] = "isolated-app"
        with self.assertRaises(UnsupportedCapabilityError):
            session_environment("codex", config)
        config["options"]["trustProfile"] = "host-workspace"
        config["envOverrides"] = {"DROP": None}
        self.assertEqual(session_environment("codex", config)(), {"envOverrides": {"DROP": None}})

    def test_links_at_ancestors_and_anywhere_under_profile_fail_closed(self):
        self.root.parent.mkdir()
        self.root.symlink_to(self.workspace, target_is_directory=True)
        with self.assertRaisesRegex(TypeError, "Symlink"):
            prepare_isolated_profile({"profileDir": str(self.root / "unexpected")})
        self.assertFalse((self.workspace / "unexpected").exists())
        with self.assertRaisesRegex(TypeError, "Symlink"):
            create_isolated_sign_in_spec("codex", self.config)
        self.root.unlink()
        prepare = session_environment("codex", self.session)
        for name in ("home/.cursor/mcp.json", "xdg/data/opencode/auth.json", "unknown/nested/missing"):
            link = self.root / name
            link.parent.mkdir(parents=True, exist_ok=True)
            link.symlink_to(self.workspace / "missing")
            for check in (prepare, lambda: create_isolated_sign_in_spec("codex", self.config),
                          lambda: launch_environment("codex", {}, self.session)):
                with self.assertRaisesRegex(TypeError, "Symlink"):
                    check()
            link.unlink()
        outside = self.base / "outside"
        outside.write_text("saved")
        os.link(outside, self.root / "codex/auth.json")
        with self.assertRaisesRegex(TypeError, "Hard link"):
            prepare()
        self.assertEqual(outside.read_text(), "saved")

    def test_codex_aliases_and_unmanaged_settings(self):
        directory = self.root / "codex/tmp/arg0-macos/codex-arg0ABC"
        directory.mkdir(parents=True)
        for name in ("applypatch", "apply_patch", "codex-linux-sandbox"):
            (directory / name).symlink_to(sys.executable)
        prepare_isolated_profile(self.config, "codex")
        link = directory / "config.toml"
        link.symlink_to(self.workspace / "missing")
        with self.assertRaisesRegex(TypeError, "Symlink"):
            prepare_isolated_profile(self.config, "codex")
        link.unlink()
        saved = self.root / "codex/config.toml"
        saved.write_text("[mcp_servers.other]")
        with self.assertRaisesRegex(TypeError, "configuration"):
            prepare_isolated_profile(self.config, "codex")
        self.assertEqual(saved.read_text(), "[mcp_servers.other]")

    def test_mac_cursor_keychain_is_a_caller_guarantee(self):
        unsafe = {"profileDir": str(self.root)}
        with patch.object(sys, "platform", "darwin"):
            for check in (
                lambda: create_isolated_sign_in_spec("cursor", unsafe),
                lambda: session_environment("cursor", dict(self.session, isolation=unsafe)),
                lambda: launch_environment("cursor", {}, {"isolation": unsafe}),
            ):
                with self.assertRaisesRegex(UnsupportedCapabilityError, "Keychain"):
                    check()
            self.assertFalse(self.root.exists())
            self.assertEqual(create_isolated_sign_in_spec("cursor", self.config)["args"], ["login"])

    def test_mcp_discovery_at_worktree_root_and_profile_rechecked_before_launch(self):
        nested = self.workspace / "packages/app"
        nested.mkdir(parents=True)
        (self.workspace / ".git").write_text("gitdir: ../worktrees/app")
        for kind, name in (("cursor", ".cursor/mcp.json"), ("antigravity", ".agents/mcp_config.json")):
            config = dict(self.session, cwd=str(nested))
            prepare = session_environment(kind, config)
            manifest = self.workspace / name
            manifest.parent.mkdir()
            manifest.write_text("{}")
            with self.assertRaisesRegex(TypeError, "MCP configuration"):
                prepare()
            with self.assertRaisesRegex(TypeError, "MCP configuration"):
                session_environment(kind, config)
            manifest.unlink()
        for kind, name in (
            ("cursor", "home/.cursor/mcp.json"), ("antigravity", "home/.gemini/config/plugins/unrelated.json"),
            ("opencode", "xdg/config/opencode/opencode.jsonc"), ("opencode", "opencode/plugins/unrelated.ts"),
        ):
            prepare = session_environment(kind, self.session)
            manifest = self.root / name
            manifest.parent.mkdir(parents=True, exist_ok=True)
            manifest.write_text("{}")
            with self.assertRaisesRegex(TypeError, "Unmanaged"):
                prepare()
            manifest.unlink()

    def test_unmanaged_flags_and_opencode_environment_rejected(self):
        for kind, arg in (("codex", "-c"), ("codex", "--config=other"), ("claude", "--mcp-config=other"),
                          ("claude", "--plugin-dir"), ("antigravity", "--app-data-dir"),
                          ("antigravity", "--ide_mcp_port=1234"), ("opencode", "--attach=http://example.invalid"),
                          ("opencode", "--server=http://example.invalid"), ("opencode", "--server")):
            with self.subTest(kind=kind, arg=arg), self.assertRaisesRegex(TypeError, "configuration"):
                session_environment(kind, dict(self.session, profile={"extraArgs": [arg]}))
        for key in ("OPENCODE_CONFIG", "OPENCODE_CONFIG_CONTENT"):
            with self.assertRaisesRegex(TypeError, "Unmanaged"):
                prepare_isolated_profile(self.config, "opencode", {key: "config"})
        self.assertFalse(self.root.exists())

    def test_sign_in_specs_are_pure_and_match_launch_profiles(self):
        providers = [
            ("codex", "codex", ["login"]), ("claude", "claude", ["auth", "login"]),
            ("opencode", "opencode", ["auth", "login"]), ("cursor", "cursor-agent", ["login"]),
            ("antigravity", "agy", ["login"]),
        ]
        for kind, command, args in providers:
            spec = create_isolated_sign_in_spec(kind, self.config)
            self.assertEqual((spec["command"], spec["args"], spec["cwd"]), (command, args, str(self.root)))
            self.assertFalse(self.root.exists())
        profile = {"command": "custom-agent", "commandArgs": ["script"]}
        with self.assertRaises(UnsupportedCapabilityError):
            create_isolated_sign_in_spec("custom", self.config, profile)
        profile["signInArgs"] = ["signin"]
        self.assertEqual(create_isolated_sign_in_spec("custom", self.config, profile)["args"], ["script", "signin"])
        self.assertFalse(self.root.exists())
        for kind, _, _ in providers:
            env = create_isolated_sign_in_spec(kind, self.config)["env"]
            self.assertEqual(prepare_isolated_profile(self.config, kind)["env"], env)
            if kind == "opencode":
                self.assertEqual(env["OPENCODE_DISABLE_PROJECT_CONFIG"], "1")
                self.assertEqual(env["OPENCODE_DISABLE_DEFAULT_PLUGINS"], "1")
            elif kind == "antigravity":
                self.assertEqual(env["AGY_CLI_FORCE_FILE_TOKEN_STORAGE"], "true")

    def test_cleanup_rejects_a_replaced_temporary_directory(self):
        from exogent._cli import InvocationFiles

        prepare_isolated_profile(self.config, "codex")
        files = InvocationFiles(self.session)
        manifest = Path(files.write_json("mcp", {"mcpServers": {}}))
        self.assertEqual(manifest.parent.parent, self.root / "tmp")
        if os.name == "posix":
            self.assertEqual(stat.S_IMODE(manifest.stat().st_mode), 0o600)
        (self.root / "tmp").rename(self.root / "removed")
        (self.root / "tmp").symlink_to(self.workspace, target_is_directory=True)
        outside = self.workspace / manifest.parent.name
        outside.mkdir()
        (outside / "keep").write_text("outside")
        with self.assertRaisesRegex(TypeError, "Symlink"):
            files.dispose()
        self.assertEqual((outside / "keep").read_text(), "outside")


class IsolatedHealthChecks(unittest.IsolatedAsyncioTestCase):
    async def test_only_explicit_credentials_reach_both_probe_processes(self):
        from exogent.adapters import get_builtin_adapter

        script = """
import json, os, sys
assert os.getenv("OTHER_SECRET") is None
assert os.getcwd() == os.path.dirname(os.environ["HOME"])
assert os.environ["CODEX_HOME"] == os.path.join(os.getcwd(), "codex")
if sys.argv[1] == "--version":
    print("agent 1.0.0")
else:
    print(json.dumps({"authenticated": os.getenv("PROVIDER_KEY") == "explicit"}))
"""
        profile = {"command": sys.executable, "commandArgs": ["-c", script]}
        adapter = get_builtin_adapter("codex")
        with tempfile.TemporaryDirectory() as temp, patch.dict(os.environ, PROVIDER_KEY="explicit", OTHER_SECRET="host"):
            isolation = {"profileDir": str(Path(temp).resolve() / "app")}
            for allowlist, expected in (([], "needs_auth"), (["PROVIDER_KEY"], "ready")):
                phases = []
                result = await adapter.check_health(profile, {
                    "isolation": dict(isolation, envAllowlist=allowlist),
                    "onProbe": lambda event: phases.append(event["phase"]),
                })
                self.assertEqual(phases, ["version", "auth"])
                self.assertEqual(result["status"], expected)

    async def test_revalidate_between_probes(self):
        from exogent.adapters import get_builtin_adapter

        script = """
import os
os.symlink("missing", os.path.join(os.environ["HOME"], "unexpected"))
print("agent 1.0.0")
"""
        with tempfile.TemporaryDirectory() as temp:
            phases = []
            result = await get_builtin_adapter("codex").check_health(
                {"command": sys.executable, "commandArgs": ["-c", script]},
                {"isolation": {"profileDir": str(Path(temp).resolve() / "app")},
                 "onProbe": lambda event: phases.append(event["phase"])},
            )
            self.assertEqual(result["status"], "unavailable")
            self.assertEqual(phases, ["version"])
