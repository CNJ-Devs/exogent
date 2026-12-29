import type { ExogentError } from "../contracts/index.js"
import { classifyCliError, errorCode, failure, isObject } from "./errors.js"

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

const booleanControls = ["is_error", "isError", "ok", "success", "permission_denied", "denied"]
const failedStatus = /^(error|failed|failure|cancelled|canceled|timed_out|timeout|blocked|aborted|incomplete|partial|rejected)$/
const deniedStatus = /^(?:error[_-])?(?:denied|permission[_-]denied)$/

function controlError(envelope: Record<string, unknown>): ExogentError | undefined {
  if (booleanControls.some(key => key in envelope && typeof envelope[key] !== "boolean")) {
    return failure("protocol_error")
  }
  const status = field(envelope.status)
  const type = field(envelope.type)
  const subtype = field(envelope.subtype)
  if (nonempty(envelope.denied_actions) || nonempty(envelope.permission_denials)
    || envelope.permission_denied || envelope.denied || [status, type, subtype].some(s => deniedStatus.test(s))) {
    return failure("permission_denied")
  }
  if (errorCode(envelope.code)) return classifyCliError(envelope)
  const code = errorCode(status) ?? errorCode(type)
  if (code) return failure(code)

  const httpFailure = [envelope.status, envelope.statusCode, envelope.status_code]
    .some(value => (typeof value === "number" || typeof value === "string") && /^[45]\d\d$/.test(String(value)))
  const explicit = httpFailure || envelope.is_error || envelope.isError
    || envelope.ok === false || envelope.success === false
    || failedStatus.test(type) || failedStatus.test(status) || /^turn[._]failed$/.test(type)
    || /^error($|[_-])/.test(subtype) || nonempty(envelope.error) || nonempty(envelope.errors)
  if (!explicit) return undefined

  const primary = classifyCliError(envelope)
  if (primary.code !== "process_failed") return primary
  const first = Array.isArray(envelope.errors) ? envelope.errors[0] : envelope.errors
  return classifyCliError(first ?? envelope.result ?? envelope.response)
}

// Only recurse through envelope fields. A successful answer may discuss errors or denied actions.
function inspect(envelope: Record<string, unknown>, depth: number): ExogentError | undefined {
  if (depth > 6) return failure("protocol_error")
  const error = controlError(envelope)
  if (error && error.code !== "process_failed") return error
  for (const key of ["result", "response", "structured_output"]) {
    const inner = decode(envelope[key])
    if (isObject(inner)) {
      const nested = inspect(inner, depth + 1)
      if (nested) return nested
    }
  }
  return error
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
