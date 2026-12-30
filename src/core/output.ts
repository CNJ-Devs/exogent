import type { ExogentError } from "../contracts/index.js"
import { classifyCliError, errorCode, failure, isObject, recognizeCliError } from "./errors.js"

export interface CliOutput {
  exitCode: number | null
  envelope: unknown
  stderr?: string
}

export type OutputVerification = { ok: true } | { ok: false; error: ExogentError }

/** Decode only the outer object. Embedded strings and provider-specific fields belong to the caller. */
export function parseCliEnvelope(value: unknown): Record<string, unknown> | undefined {
  if (isObject(value)) return value
  if (typeof value !== "string" || !value.trimStart().startsWith("{")) return undefined
  try {
    const parsed: unknown = JSON.parse(value)
    return isObject(parsed) ? parsed : undefined
  } catch {
    return undefined
  }
}

/** Frame one outer JSON object at a time. JSON.parse remains the authority on syntax. */
export class CliEnvelopeReader {
  private lines: string[] = []
  private depth = 0

  get pending(): boolean {
    return this.lines.length > 0
  }

  /** Undefined means the object continues on the next line. A pending object at EOF is truncated. */
  line(line: string): Record<string, unknown> | "text" | "invalid" | undefined {
    if (!this.pending) {
      if (!line.trimStart().startsWith("{")) return "text"
      const single = parseCliEnvelope(line)
      if (single) return single
      if (!/^\s*\{\s*(?:"|$)/.test(line)) return "invalid"
    }

    // Newlines cannot split a JSON string. Count only structural braces to avoid repeatedly parsing a growing buffer.
    let quoted = false
    for (let i = 0; i < line.length; i++) {
      const c = line[i]
      if (quoted && c === "\\") i++
      else if (c === '"') quoted = !quoted
      else if (!quoted && c === "{") this.depth++
      else if (!quoted && c === "}") this.depth--
    }
    this.lines.push(line)
    if (!quoted && this.depth > 0) return undefined
    const raw = this.lines.join("\n")
    this.lines = []
    this.depth = 0
    return parseCliEnvelope(raw) ?? "invalid"
  }
}

/** Extract every JSON object in wire order, including intermediate and failed records. Ignore non-record lines. */
export function parseCliEnvelopes(stdout: string): Record<string, unknown>[] {
  const reader = new CliEnvelopeReader()
  const records: Record<string, unknown>[] = []
  const lines = stdout.split(/\r\n?|\n/)
  let start = 0
  for (const [index, line] of lines.entries()) {
    const record = reader.line(line)
    if (record === undefined && index < lines.length - 1) continue
    if (isObject(record)) records.push(record)
    else if (index > start) {
      // An interrupted row can precede complete NDJSON events. Only recover rows inside a failed frame.
      for (let i = start + 1; i <= index; i++) {
        const recovered = parseCliEnvelope(lines[i])
        if (recovered) records.push(recovered)
      }
    }
    start = index + 1
  }
  return records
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
    const inner = parseCliEnvelope(envelope[key])
    if (inner) {
      const nested = inspect(inner, depth + 1)
      if (nested) return nested
    }
  }
  return failed ? classifyCliError(envelope.result ?? envelope.response) : undefined
}

export function verifyCliOutput({ exitCode, envelope, stderr }: CliOutput): OutputVerification {
  const value = parseCliEnvelope(envelope)
  const error = value && inspect(value, 0)
  if (error) return { ok: false, error }
  if (exitCode !== 0) return { ok: false, error: classifyCliError(stderr) }
  if (value && (
    value.ok === true || value.success === true
    || /^(completed|success|succeeded)$/.test(field(value.status))
    || /^turn[._]completed$/.test(field(value.type)) || field(value.subtype) === "success"
    || ["result", "response", "text", "structured_output"].some(key => nonempty(value[key]))
  )) return { ok: true }
  return { ok: false, error: failure("protocol_error") }
}
