import { parseArgs } from "node:util"
import { describe, expect, it } from "vitest"
import { exogentErrorCodes, type AdapterCapabilities, type AgentEvent } from "../src/contracts/index.js"
import {
  assertCapabilities, classifyCliError, composeFlags, deduplicateFlags, flagValue, parseCliEnvelope, parseCliEnvelopes, resolveFlag,
  recognizeCliError, UnsupportedCapabilityError, verifyCliOutput,
} from "../src/core/index.js"
import { loadGoldenFixtures } from "../src/testing/index.js"

const fixtures = loadGoldenFixtures()

describe("flag precedence", () => {
  it("preserves explicit false, zero and empty strings", () => {
    expect(resolveFlag(false, true, true)).toBe(false)
    expect(resolveFlag(undefined, 0, 42)).toBe(0)
    expect(resolveFlag("", "profile", "default")).toBe("")
    expect(resolveFlag(undefined, undefined, "default")).toBe("default")
    expect(resolveFlag(undefined, undefined, undefined)).toBeUndefined()
  })

  const options = [
    { names: ["--model", "-m"], takesValue: true },
    { names: ["--quiet", "-q"], takesValue: false },
  ] as const

  it("combines aliases, assignments and switches without rewriting operands or repeatable flags", () => {
    const args = ["-m", "old", "--quiet", "-c", "a", "--model=other", "-c", "b", "-q", "-m", "chosen", "--", "-m", "tail"]
    expect(deduplicateFlags(Object.freeze(args), options)).toEqual(["-c", "a", "-c", "b", "-q", "-m", "chosen", "--", "-m", "tail"])
  })

  it("does not confuse prefixes, switch operands, empty assignments or negative numbers", () => {
    const args = ["--model-extra", "-m", "-2", "-q", "path", "--model=", "--quiet=false", "--model-version"]
    expect(deduplicateFlags(args, options)).toEqual(["--model-extra", "path", "--model=", "--quiet=false", "--model-version"])
  })

  it("rejects ambiguous aliases and missing operands before touching the command", () => {
    expect(() => deduplicateFlags([], [...options, options[0]])).toThrow("Ambiguous")
    for (const args of [["-m"], ["-m", "--", "text"], ["-m", "--quiet"]]) {
      expect(() => deduplicateFlags(args, options)).toThrow("Missing value")
    }
  })

  it("replaces only managed groups, preserving unrelated aliases, assignments, repeats and positionals", () => {
    const extra = Object.freeze(["--model=old", "-q", "--quiet=false", "-m", "old", "-c", "x", "-c", "x", "--", "-m"])
    const managed = Object.freeze(["--model", "stale", "--model-extra", "-m=chosen"])
    expect(composeFlags(extra, managed, options, ["--quiet"])).toEqual([
      "-q", "--quiet=false", "-c", "x", "-c", "x", "--model-extra", "-m=chosen", "--", "-m", "--quiet",
    ])
    expect(composeFlags(extra, [], options)).toEqual(extra)
    expect(composeFlags(undefined, ["-q"], options, ["--quiet"])).toEqual(["-q", "--", "--quiet"])
  })

  it("binds a literal without letting it terminate or override options", () => {
    for (const value of ["--", "-", "-q", "--quiet", "--quiet=false", "--other=x y"]) {
      expect(composeFlags(["-m=old", "--", value], [...flagValue("--model", value), "-q"], options))
        .toEqual(["--model=" + value, "-q", "--", value])
    }
    expect(flagValue("--model", "")).toEqual(["--model", ""])
    expect(flagValue("-m", "a=b c")).toEqual(["-m", "a=b c"])
    expect(composeFlags(["-m", "--other"], ["-q"], options)).toEqual(["-m--other", "-q"])
    expect(composeFlags([], ["--model", "--unmanaged=1"], options)).toEqual(["--model=--unmanaged=1"])
    expect(deduplicateFlags(["-m", "-2"], options)).toEqual(["-m", "-2"])
    expect(deduplicateFlags(["-m-extra", "-m", "raw"], options)).toEqual(["-m-extra", "-m", "raw"])
  })

  it("round-trips bound short and long values through an option parser and retains alias precedence", () => {
    const definitions = { model: { type: "string", short: "m" }, quiet: { type: "boolean", short: "q" } } as const
    for (const name of ["-m", "--model"]) {
      for (const value of ["-", "--", "-q", "--quiet", "--quiet=false", "-1", "-x=two words"]) {
        const args = composeFlags(["--model=old", "-m", "stale"], flagValue(name, value), options)
        expect(args).toHaveLength(1)
        expect(parseArgs({ args, options: definitions }).values).toEqual({ model: value })
        expect(composeFlags(args, ["-m", "replacement"], options)).toEqual(["-m", "replacement"])
      }
    }
  })

  it("keeps raw options ambiguous when unbound and never borrows an operand from the next source", () => {
    for (const extra of [["-m"], ["-m", "--"], ["-m", "--quiet=false"]]) {
      expect(() => composeFlags(extra, ["unrelated", "-q"], options)).toThrow("Missing value")
    }
    expect(() => composeFlags([], ["-m", "-q"], options)).toThrow("Missing value")
    expect(() => composeFlags([], ["--", "-q"], options)).toThrow("terminator")
    expect(() => composeFlags([], [], [...options, options[0]])).toThrow("Ambiguous")
  })
})

describe("capability checks", () => {
  const caps = fixtures.session.capabilities
  it("admits supported features, disabled options and auto without choosing a route", () => {
    expect(() => assertCapabilities(caps, { ...fixtures.turn, executionMode: "auto", nativeCancel: false })).not.toThrow()
    expect(() => assertCapabilities(caps, { executionMode: "oneshot", effort: "high" })).not.toThrow()
    expect(() => assertCapabilities({ ...caps, outputSchema: false }, { outputSchema: false })).not.toThrow()
  })

  it.each(["oneshot", "session", "midTurnSteer", "interactivePermission", "nativeCancel", "outputSchema", "ephemeral"] as const)(
    "rejects unavailable %s with a non-retryable error",
    key => {
      const available: AdapterCapabilities = { ...caps, [key]: false }
      const requested = key === "oneshot" || key === "session" ? { executionMode: key } : { [key]: true }
      const validate = () => assertCapabilities(available, requested)
      expect(validate).toThrow(UnsupportedCapabilityError)
      expect(validate).toThrow(expect.objectContaining({ code: "unsupported_capability", retryable: false, capability: key }))
    },
  )

  it("rejects an unsupported effort, an unsupported schema or no viable mode", () => {
    expect(() => assertCapabilities(caps, { effort: "unknown" })).toThrow("effort=unknown")
    expect(() => assertCapabilities({ ...caps, outputSchema: false }, { outputSchema: {} })).toThrow("outputSchema")
    expect(() => assertCapabilities({ ...caps, oneshot: false }, { executionMode: "auto" })).toThrow("auto")
    for (const executionMode of ["constructor", "outputSchema"]) {
      expect(() => assertCapabilities(caps, JSON.parse(JSON.stringify({ executionMode })))).toThrow(UnsupportedCapabilityError)
    }
  })
})

describe("normalized errors", () => {
  it.each(fixtures.cliErrors)("classifies $input as $code", ({ input, code, retryable }) => {
    expect(classifyCliError(input)).toMatchObject({ code, retryable })
  })

  it("normalizes an untrusted workspace without echoing CLI details", () => {
    const diagnostic = "\x1b[31mNot inside a trusted directory\x1b[0m: /Users/private/project token=secret"
    const error = recognizeCliError({ error: { message: diagnostic } })
    expect(error).toStrictEqual({
      code: "permission_denied", retryable: false, message: "Run from a trusted Git repository or worktree.",
    })
    expect(verifyCliOutput({ exitCode: 1, stderr: diagnostic, envelope: undefined })).toStrictEqual({ ok: false, error })
    expect(recognizeCliError({ code: "process_failed", message: diagnostic })?.code).toBe("process_failed")
    expect(recognizeCliError("Using a trusted directory with --skip-git-repo-check")).toBeUndefined()
  })

  it.each(["401 tokens", "429 tokens", "503 ms", "403 items"])("ignores parenthesized counts like (%s)", count => {
    const message = `Completed step (${count})`
    expect(recognizeCliError(message)).toBeUndefined()
    expect(classifyCliError(message)).toMatchObject({ code: "process_failed", retryable: false })
    expect(classifyCliError(`${message}, HTTP 502`)).toMatchObject({ code: "transient_network", retryable: true })
  })

  it("does not expose raw diagnostic contents or treat embedded numeric substrings as HTTP codes", () => {
    expect(classifyCliError(new Error("invalid api key example-private-value")).message).not.toContain("example-private-value")
    expect(classifyCliError("exit 1401, task 4299")).toMatchObject({ code: "process_failed", retryable: false })
    expect(classifyCliError("\x1b[31mUNAUTHORIZED\x1b[0m").code).toBe("needs_auth")
  })
})

describe("CLI envelope extraction", () => {
  it("preserves complete JSON objects, including failed envelopes, unknown fields and opaque nested text", () => {
    const record = { type: "result", is_error: true, result: '  {"code":401}  ', vendor: { flags: [false, null, 0, ""] } }
    const pretty = JSON.stringify(record, null, 2)
    expect(parseCliEnvelope(record)).toBe(record)
    expect(parseCliEnvelope(pretty)).toStrictEqual(record)
    expect(parseCliEnvelopes(pretty)).toStrictEqual([record])
    expect(verifyCliOutput({ exitCode: 0, envelope: pretty }).ok).toBe(false)
  })

  it("retains order, duplicate events and empty JSON objects across mixed line endings and banners", () => {
    const first = { type: "start", sessionID: "id" }
    const last = { type: "turn.completed", usage: { input_tokens: 0, extra: 42 } }
    const stdout = ["banner", JSON.stringify(first), "{}", "{broken", "", JSON.stringify(last)].join("\r\n")
    expect(parseCliEnvelopes(stdout + "\n" + JSON.stringify(last))).toStrictEqual([first, {}, last, last])
    expect(parseCliEnvelope(stdout)).toBeUndefined()
    for (const value of ["", "null", "false", "[]", "42", "{", "text"]) {
      expect(parseCliEnvelope(value)).toBeUndefined()
      expect(parseCliEnvelopes(value)).toEqual([])
    }
  })

  it("recovers complete NDJSON rows after interrupted frames without promoting valid nested objects", () => {
    const interrupted = '{"loggedIn":true}\n{"progress":"interrupted"\n{"loggedIn":false}'
    for (const suffix of ["", "\n", "\n}", "\n}\n"]) {
      expect(parseCliEnvelopes(interrupted + suffix)).toStrictEqual([{ loggedIn: true }, { loggedIn: false }])
    }
    const valid = '{"nested":[\n{"loggedIn":false}\n],"loggedIn":true}'
    expect(parseCliEnvelopes(valid)).toStrictEqual([{ nested: [{ loggedIn: false }], loggedIn: true }])
  })
})

describe("CLI envelope verification", () => {
  it.each(fixtures.cliOutputs)("checks $input and expects $expected", ({ input, expected }) => {
    const result = verifyCliOutput(input)
    expect(result.ok ? "ok" : result.error.code).toBe(expected)
  })

  it.each(["result", "response", "structured_output"])("leaves nested task verdicts in %s to the caller", key => {
    for (const status of ["partial", "blocked", "incomplete", "failed"]) {
      const task = { status, summary: "Review pending" }
      for (const payload of [task, JSON.stringify(task)]) {
        const envelope = { [key]: payload }
        expect(verifyCliOutput({ exitCode: 0, envelope })).toEqual({ ok: true })
        expect(verifyCliOutput({ exitCode: 1, envelope })).toMatchObject({ ok: false, error: { code: "process_failed" } })
      }
    }
  })

  it.each([
    [{ is_error: true }, "process_failed"],
    [{ type: "turn.failed" }, "process_failed"],
    [{ ok: false }, "process_failed"],
    [{ code: 401 }, "needs_auth"],
    [{ code: "503" }, "transient_network"],
    [{ statusCode: 429 }, "quota_exhausted"],
    [{ status_code: 500 }, "process_failed"],
    [{ permission_denials: ["edit"] }, "permission_denied"],
    [{ error: "ECONNRESET" }, "transient_network"],
    [{ success: "false" }, "protocol_error"],
  ] as const)("honors explicit failures alongside a task verdict (%j)", (control, code) => {
    const task = { status: "blocked" }
    for (const envelope of [{ ...control, result: task }, { result: { ...task, ...control } }]) {
      expect(verifyCliOutput({ exitCode: 0, envelope })).toMatchObject({ ok: false, error: { code } })
    }
  })

  it.each([
    [{ status: "error" }, "process_failed"],
    [{ status: "turn.failed" }, "process_failed"],
    [{ status: 401 }, "needs_auth"],
    [{ status: "permission_denied" }, "permission_denied"],
    [{ subtype: "failed" }, "process_failed"],
  ] as const)("inspects embedded envelopes inside a task result (%j)", (inner, code) => {
    const envelope = { response: { status: "partial", result: JSON.stringify(inner) } }
    expect(verifyCliOutput({ exitCode: 0, envelope })).toMatchObject({ ok: false, error: { code } })
  })

  it.each(["type", "subtype", "status"])("checks every terminal failure marker in %s before accepting a result", key => {
    for (const marker of ["error", "failed", "failure", "cancelled", "timed_out", "blocked", "turn.failed", "error_during_execution"]) {
      const envelope = { [key]: marker, result: "partial", success: true }
      expect(verifyCliOutput({ exitCode: 0, envelope }).ok, marker).toBe(false)
    }
  })

  it.each(["type", "subtype", "status", "code"])("recognizes the full error taxonomy in %s", key => {
    for (const code of exogentErrorCodes) {
      const envelope = { [key]: code, result: "partial", ok: true }
      expect(verifyCliOutput({ exitCode: 0, envelope })).toMatchObject({ ok: false, error: { code } })
    }
  })

  it.each(exogentErrorCodes)("retains explicit retryability for %s without interpreting opaque text", code => {
    for (const retryable of [false, true]) {
      const event: AgentEvent = { type: "error", turnId: "t", error: { code, message: "The executor failed.", retryable } }
      const diagnostic = { ...event.error, result: "Login required" }
      for (const envelope of [event, diagnostic, { structured_output: event }]) {
        expect(verifyCliOutput({ exitCode: 0, envelope })).toMatchObject({ ok: false, error: { code, retryable } })
      }
    }
  })

  it("bounds nested envelopes and rejects non-envelope output", () => {
    const cyclic: Record<string, unknown> = {}
    cyclic.result = cyclic
    for (const envelope of [cyclic, null, [], 0, "plain text", { result: "  " }]) {
      expect(verifyCliOutput({ exitCode: 0, envelope })).toMatchObject({ ok: false, error: { code: "protocol_error" } })
    }
  })
})
