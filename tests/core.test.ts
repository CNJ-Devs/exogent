import { describe, expect, it } from "vitest"
import { exogentErrorCodes, type AdapterCapabilities, type AgentEvent } from "../src/contracts/index.js"
import {
  assertCapabilities, classifyCliError, deduplicateFlags, resolveFlag, UnsupportedCapabilityError, verifyCliOutput,
} from "../src/core/index.js"
import { recognizeCliError } from "../src/core/errors.js"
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
