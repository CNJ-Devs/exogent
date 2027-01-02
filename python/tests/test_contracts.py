import itertools
import json
import os
import subprocess
import sys
import unittest
from typing import get_args, get_type_hints

from support import ROOT, fixture, schema, validate, validate_event
import exogent
from exogent import contracts, core


class Contracts(unittest.TestCase):
    def test_repository_inventory_and_wire_types(self):
        self.assertEqual({p.name for p in (ROOT / "schemas").glob("*.json")}, {
            name + ".schema.json" for name in ("agent-event", "session", "session-options", "turn")
        })
        self.assertEqual({p.stem for p in (ROOT / "fixtures").glob("*.json")}, {
            "events", "session", "session-options", "turn", "cli-errors", "cli-outputs", "claude-stream",
            "passive-quota-observations",
        })
        session, options, events = map(schema, ("session", "session-options", "agent-event"))
        self.assertEqual(list(exogent.EXECUTION_MODES), options["$defs"]["ExecutionMode"]["enum"])
        self.assertEqual(list(exogent.TRUST_PROFILES), options["$defs"]["TrustProfile"]["enum"])
        self.assertEqual(list(exogent.ERROR_CODES), events["$defs"]["ExogentErrorCode"]["enum"])

        def check_fields(model, definition, common=()):
            self.assertEqual(model.__required_keys__, set(common).union(definition.get("required", [])))
            self.assertEqual(set(get_type_hints(model)), set(common).union(definition["properties"]))

        check_fields(contracts.SessionDescriptor, session)
        check_fields(contracts.SessionOptions, options)
        check_fields(contracts.TurnInput, schema("turn"))
        for name, spec in session["$defs"].items():
            check_fields(getattr(contracts, name), spec)
        check_fields(contracts.ErrorPayload, events["$defs"]["ExogentError"])
        check_fields(contracts.UsageMetrics, events["$defs"]["UsageMetrics"])
        for server in options["$defs"]["AttachMcpServerSpec"]["oneOf"]:
            kind = server["properties"]["type"]["const"]
            check_fields({"http": contracts.HttpServer, "stdio": contracts.StdioServer}[kind], server)
        models = {get_args(get_type_hints(t)["type"])[0]: t for t in get_args(contracts.AgentEvent)}
        self.assertEqual(set(models), {e["type"] for e in fixture("events")})
        for branch in events["oneOf"]:
            check_fields(models[branch["properties"]["type"]["const"]], branch, events["required"])

    def test_serializable_session_descriptor_and_independent_identities(self):
        definition = schema("session")
        sample = fixture("session")
        validate(json.loads(json.dumps(sample)), definition)
        caps = sample["capabilities"]
        identity = fixture("claude-stream")["identity"]
        process = {k: sample["handle"][k] for k in ("pid", "startedAt")}
        for fields in ({}, {"identity": identity}, {"process": process}, {"identity": identity, "process": process}):
            validate({"capabilities": caps, **fields}, definition)
        for name in caps:
            with self.assertRaises(AssertionError):
                validate({"capabilities": {k: v for k, v in caps.items() if k != name}}, definition)
        for field, valid, invalid in (
            ("capabilities", caps, [{"nativeCancel": None}, {"supportedEfforts": ["x", "x"]}]),
            ("process", process, [{"pid": v} for v in (1, True, 2**31, 2.5)] + [{"startedAt": ""}, {"sessionId": "id"}]),
            ("identity", identity, [{"agent": ""}, {"transport": " "}, {"nativeSessionId": None}, {"pid": 42}]),
            ("handle", sample["handle"], [{"pid": -1}, {"mode": "auto"}, {"sessionId": None}, {"history": []}]),
        ):
            for change in invalid:
                with self.subTest(field=field, change=change), self.assertRaises(AssertionError):
                    validate({"capabilities": caps, field: {**valid, **change}}, definition)

    def test_session_options_and_turn(self):
        options, turn = fixture("session-options"), fixture("turn")
        for mode, trust in itertools.product(exogent.EXECUTION_MODES, exogent.TRUST_PROFILES):
            validate({**options, "executionMode": mode, "trustProfile": trust}, schema("session-options"))
        stdio, http = options["attachMcpServers"]
        for extra in ({"trustProfile": "unrestricted"}, {"executionMode": "other"}, *(
            {"attachMcpServers": [server]} for server in (
                {**stdio, "url": http["url"]}, {**stdio, "env": {"ONE": 1}}, {**stdio, "args": [True]},
                {**http, "command": "tool"}, {**http, "url": "file:///test"}, {**http, "url": "http://:1/"},
                {**http, "type": "unknown"},
            )
        )):
            with self.subTest(extra=extra), self.assertRaises(AssertionError):
                validate({**options, **extra}, schema("session-options"))
        validate(turn, schema("turn"))
        exogent.assert_capabilities(fixture("session")["capabilities"], turn)
        for invalid in ({"prompt": ""}, {**turn, "turnId": ""}, {**turn, "outputSchema": []}, {**turn, "ephemeral": 1}):
            with self.assertRaises(AssertionError):
                validate(invalid, schema("turn"))

    def test_golden_events_and_usage(self):
        events = fixture("events")
        for event in events:
            validate_event(event)
        completed = next(event for event in events if event["type"] == "turn_completed")
        usage = exogent.read_usage(completed)
        self.assertEqual(usage, completed["usage"])
        self.assertEqual(usage["cachedInputTokens"], 0)
        self.assertEqual(usage["ttftMs"], 0)
        self.assertNotIn("reasoningTokens", usage)
        zeroes = dict.fromkeys(contracts.UsageMetrics.__annotations__, 0)
        self.assertEqual(exogent.read_usage(zeroes), zeroes)
        validate_event({**completed, "usage": zeroes})
        for bad in ({"inputTokens": -1}, {"reasoningTokens": 0.5}, {"outputTokens": None}, {"cost": 1}):
            with self.assertRaises(AssertionError):
                validate_event({**completed, "usage": bad})
        for event in (
            {"type": "turn_started", "delta": "extra"}, {"type": "output_delta"},
            {"type": "permission_request", "toolName": "read"}, {"type": "unknown"},
            {"type": "error", "error": {"code": "needs_auth", "message": "detail"}},
            {"type": "error", "error": {"code": "unknown", "message": "detail", "retryable": True}},
        ):
            with self.assertRaises(AssertionError):
                validate_event({"turnId": "t", **event})

    def test_exported_package_imports_with_no_node_or_site_packages(self):
        script = """
import sys
import exogent
assert all(hasattr(exogent, name) for name in exogent.__all__)
assert not [k for k in sys.modules if k.partition('.')[0] not in sys.stdlib_module_names
            and k not in ('__main__', '__mp_main__', '_frozen_importlib', '_frozen_importlib_external')
            and not k.startswith('exogent')]
"""
        subprocess.run([sys.executable, "-S", "-c", script], check=True, cwd=ROOT,
                       env={**os.environ, "PYTHONPATH": str(ROOT / "python/src"), "PATH": ""})


class CoreTests(unittest.TestCase):
    def test_integral_json_http_statuses_override_success_at_every_depth(self):
        for field, status, code, retry in (
            ("code", 401.0, "needs_auth", False), ("status", 403.0, "permission_denied", False),
            ("statusCode", 429.0, "quota_exhausted", True), ("status_code", 503.0, "transient_network", True),
        ):
            expected = core.failure(code, retry)
            record = {"ok": True, field: status}
            for envelope in (record, {"response": record}, {"structured_output": json.dumps(record)}):
                with self.subTest(envelope=envelope):
                    result = exogent.verify_cli_output({"exitCode": 0, "envelope": envelope})
                    self.assertEqual(result, {"ok": False, "error": expected})
            self.assertEqual(exogent.classify_cli_error({"message": "private", "error": record}), expected)
        for status in (401.5, "401.0", "0401", True, [401], 200.0):
            output = {"exitCode": 0, "envelope": {"status": status, "ok": True}}
            self.assertEqual(exogent.verify_cli_output(output), {"ok": True})

    def test_only_numeric_zero_is_a_clean_process_exit(self):
        for value, expected in ((0, True), (0.0, True), (False, False), ("0", False), (0.5, False), (None, False)):
            output = {"exitCode": value, "envelope": {"ok": True}}
            self.assertEqual(exogent.verify_cli_output(output)["ok"], expected)

    def test_every_cli_error_and_output_vector(self):
        for case in fixture("cli-errors"):
            with self.subTest(case=case):
                error = exogent.classify_cli_error(case["input"])
                expected = (core.untrusted_workspace() if "trusted" in str(case["input"])
                            else core.failure(case["code"], case["retryable"]))
                self.assertEqual(error, expected)
                validate_event({"type": "error", "turnId": "t", "error": error})
        for case in fixture("cli-outputs"):
            with self.subTest(case=case):
                result = exogent.verify_cli_output(case["input"])
                self.assertEqual("ok" if result["ok"] else result["error"]["code"], case["expected"])

    def test_taxonomy_is_preserved_with_explicit_retryability_without_diagnostics(self):
        for code, key, retry in itertools.product(exogent.ERROR_CODES, ("type", "subtype", "status", "code"), (False, True)):
            # Denial markers override retry hints. Structured codes retain explicit retryability.
            error = core.failure(code, False if code == "permission_denied" and key != "code" else retry)
            validate_event({"type": "error", "turnId": "t", "error": error})
            record = {key: code, "retryable": retry, "message": "private", "ok": True}
            result = exogent.verify_cli_output({"exitCode": 0, "envelope": {"structured_output": record}})
            self.assertEqual(result, {"ok": False, "error": error})
        error = exogent.classify_cli_error("\x1b[31mNot inside a trusted directory\x1b[0m: /private token")
        self.assertEqual(error, core.untrusted_workspace())
        self.assertNotIn("private", str(error))

    def test_capability_rejection_has_only_wire_fields(self):
        caps = fixture("session")["capabilities"]
        for key in ("midTurnSteer", "interactivePermission", "nativeCancel", "outputSchema", "ephemeral"):
            with self.assertRaises(exogent.UnsupportedCapabilityError) as caught:
                exogent.assert_capabilities({**caps, key: False}, {key: {} if key == "outputSchema" else True})
            self.assertEqual(caught.exception.capability, key)
            validate_event({"type": "error", "turnId": "t", "error": caught.exception.as_dict()})
        for request in ({"executionMode": "session"}, {"executionMode": "unknown"}, {"effort": "max"}):
            with self.assertRaises(exogent.UnsupportedCapabilityError):
                exogent.assert_capabilities(caps, request)
        self.assertFalse(exogent.resolve_flag(False, True, True))

    def test_keep_successful_task_verdicts_and_bound_nested_errors(self):
        for key in ("result", "response", "structured_output"):
            for status in ("partial", "blocked", "incomplete", "failed"):
                value = {"status": status, "summary": "Login required"}
                for encoded in (value, json.dumps(value)):
                    result = exogent.verify_cli_output({"exitCode": 0, "envelope": {key: encoded}})
                    self.assertEqual(result, {"ok": True})
        cyclic = {}
        cyclic["result"] = cyclic
        self.assertEqual(exogent.verify_cli_output({"exitCode": 0, "envelope": cyclic})["error"]["code"], "protocol_error")

    def test_frame_recovery_does_not_promote_nested_objects(self):
        valid = '{"nested":[\n{"loggedIn":false}\n],"loggedIn":true}'
        damaged = '{"loggedIn":true}\r\n{"partial":"unfinished"\n{"loggedIn":false}'
        self.assertEqual(exogent.parse_cli_envelopes(valid), [json.loads(valid)])
        for suffix in ("", "\n", "\n}", "\n}\n"):
            self.assertEqual(exogent.parse_cli_envelopes(damaged + suffix), [{"loggedIn": True}, {"loggedIn": False}])
        self.assertIsNone(exogent.parse_cli_envelope('{"bad":NaN}'))

    def test_flags_bind_option_like_values_and_keep_opaque_tail(self):
        flags = [{"names": ["-m", "--model"], "takesValue": True}, {"names": ["-q", "--quiet"], "takesValue": False}]
        args = ["--model=old", "-q", "--quiet", "--", "-m", "fixed"]
        self.assertEqual(exogent.compose_flags(args, ["-m", "--other"], flags, ["--text"]),
                         ["-q", "--quiet", "-m--other", "--", "-m", "fixed", "--text"])
        self.assertEqual(exogent.deduplicate_flags(args, flags), ["--model=old", "--quiet", "--", "-m", "fixed"])
        for bad in (["-m"], ["-m", "-q"]):
            with self.assertRaises(TypeError):
                exogent.compose_flags(bad, ["--model", "x"], flags)
