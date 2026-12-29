import type { ExogentError } from "../contracts/index.js"
import { classifyCliError, failure, isObject } from "./errors.js"

export interface CliOutput {
  exitCode: number | null
  envelope: unknown
  stderr?: string
}

export type OutputVerification = { ok: true } | { ok: false; error: ExogentError }

function decode(value: unknown): unknown {
  if (typeof value !== "string" || !value.trimStart().startsWith("{")) return value
  try {
    return JSON.parse(value)
  } catch {
    return value
  }
}

function nonempty(value: unknown): boolean {
  if (typeof value === "string") return Boolean(value.trim())
  if (Array.isArray(value)) return value.length > 0
  return value != null && value !== false
}

function field(value: unknown): string {
  return typeof value === "string" ? value.trim().toLowerCase() : ""
}

// Only inspect protocol fields. A successful answer may itself discuss errors or denied actions.
function inspect(envelope: Record<string, unknown>, depth: number): ExogentError | undefined {
  if (depth > 6) return failure("protocol_error")
  if (nonempty(envelope.denied_actions) || nonempty(envelope.permission_denials)
    || envelope.permission_denied === true || /^(denied|permission_denied)$/.test(field(envelope.status))) {
    return failure("permission_denied")
  }

  const explicit = envelope.is_error === true || envelope.isError === true
    || envelope.ok === false || envelope.success === false
    || /^(error|turn[._]failed|failed)$/.test(field(envelope.type))
    || /^(error|failed|failure|cancelled|canceled|timed_out|timeout|blocked)$/.test(field(envelope.status))
    || /^error($|[_-])/.test(field(envelope.subtype))
    || nonempty(envelope.error) || nonempty(envelope.errors)

  for (const key of ["result", "response", "structured_output"]) {
    const inner = decode(envelope[key])
    if (isObject(inner)) {
      const error = inspect(inner, depth + 1)
      if (error) return error
    }
  }
  if (explicit) {
    const firstError = Array.isArray(envelope.errors) ? envelope.errors[0] : envelope.errors
    return classifyCliError(envelope.error || firstError || envelope.message || envelope.result || envelope)
  }
  return undefined
}

export function verifyCliOutput({ exitCode, envelope, stderr }: CliOutput): OutputVerification {
  const value = decode(envelope)
  const error = isObject(value) && inspect(value, 0)
  if (error) return { ok: false, error }
  if (exitCode !== 0) return { ok: false, error: classifyCliError(stderr) }
  if (isObject(value) && (
    value.ok === true || value.success === true
    || /^(completed|success|succeeded)$/.test(field(value.status))
    || field(value.type) === "turn_completed" || field(value.subtype) === "success"
    || ["result", "response", "text", "structured_output"].some(key => nonempty(value[key]))
  )) return { ok: true }
  return { ok: false, error: failure("protocol_error") }
}
