import type { ExogentError } from "../contracts/index.js"
import { classifyCliError, errorCode, failure, isObject, recognizeCliError } from "./errors.js"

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
const explicitError = /^(?:error(?:[_-].*)?|turn[._]failed)$/
const terminalFailure = /^(?:failed|failure|cancelled|canceled|timed_out|timeout|blocked|aborted|incomplete|partial|rejected)$/
const deniedMarker = /^(?:error[_-])?(?:denied|permission[_-]denied)$/

// An explicit process_failed code is authoritative. Only an unrecognized diagnostic permits fallback.
function inspect(envelope: Record<string, unknown>, depth: number): ExogentError | undefined {
  if (depth > 6 || booleanControls.some(key => key in envelope && typeof envelope[key] !== "boolean")) {
    return failure("protocol_error")
  }
  const eventTypes = [envelope.type, envelope.subtype].map(field)
  const markers = [field(envelope.status), ...eventTypes]
  if (nonempty(envelope.denied_actions) || nonempty(envelope.permission_denials)
    || envelope.permission_denied || envelope.denied || markers.some(s => deniedMarker.test(s))) {
    return failure("permission_denied")
  }

  const code = errorCode(envelope.code) ?? markers.map(errorCode).find(Boolean)
  if (code) return failure(code, typeof envelope.retryable === "boolean" ? envelope.retryable : undefined)

  const httpFailure = [envelope.code, envelope.status, envelope.statusCode, envelope.status_code]
    .some(value => (typeof value === "number" || typeof value === "string") && /^[45]\d\d$/.test(String(value)))
  // A nested status can be the caller's task verdict. Explicit CLI errors still apply at every depth.
  const terminalMarkers = depth === 0 ? markers : eventTypes
  const failed = httpFailure || envelope.is_error || envelope.isError
    || envelope.ok === false || envelope.success === false || markers.some(s => explicitError.test(s))
    || terminalMarkers.some(s => terminalFailure.test(s))
    || nonempty(envelope.error) || nonempty(envelope.errors)
  if (failed) {
    const first = Array.isArray(envelope.errors) ? envelope.errors[0] : envelope.errors
    const reason = recognizeCliError(envelope) ?? recognizeCliError(first)
    if (reason) return reason
  }

  // Only recurse through envelope fields. A successful answer may discuss errors or denied actions.
  for (const key of ["result", "response", "structured_output"]) {
    const inner = decode(envelope[key])
    if (isObject(inner)) {
      const nested = inspect(inner, depth + 1)
      if (nested) return nested
    }
  }
  return failed ? classifyCliError(envelope.result ?? envelope.response) : undefined
}

export function verifyCliOutput({ exitCode, envelope, stderr }: CliOutput): OutputVerification {
  const value = decode(envelope)
  const error = isObject(value) && inspect(value, 0)
  if (error) return { ok: false, error }
  if (exitCode !== 0) return { ok: false, error: classifyCliError(stderr) }
  if (isObject(value) && (
    value.ok === true || value.success === true
    || /^(completed|success|succeeded)$/.test(field(value.status))
    || /^turn[._]completed$/.test(field(value.type)) || field(value.subtype) === "success"
    || ["result", "response", "text", "structured_output"].some(key => nonempty(value[key]))
  )) return { ok: true }
  return { ok: false, error: failure("protocol_error") }
}
