import { exogentErrorCodes, type ExogentError, type ExogentErrorCode } from "../contracts/index.js"

const messages: Record<ExogentErrorCode, string> = {
  needs_auth: "Authentication required.",
  quota_exhausted: "Usage limit reached.",
  session_gone: "Session unavailable.",
  permission_denied: "Permission denied.",
  model_unsupported: "Model unavailable.",
  context_overflow: "Context limit exceeded.",
  transient_network: "Temporary network failure.",
  unsupported_capability: "Requested capability unavailable.",
  process_failed: "Executor process failed.",
  protocol_error: "Invalid executor response.",
}

export function failure(code: ExogentErrorCode, retryable = code === "transient_network"): ExogentError {
  // CLI diagnostics can contain credentials or prompts. Return only normalized public messages.
  return { code, message: messages[code], retryable }
}

export function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function diagnostic(value: unknown, depth = 0): string {
  if (typeof value === "string" || typeof value === "number") return String(value)
  if (depth > 3 || !isObject(value)) return ""
  return ["code", "status", "statusCode", "message", "detail", "error", "data"]
    .map(key => diagnostic(value[key], depth + 1))
    .filter(Boolean).join(" ")
}

export function classifyCliError(input: unknown): ExogentError {
  const code = isObject(input) ? input.code : input
  const known = exogentErrorCodes.find(value => value === code)
  if (known) return failure(known)

  const text = diagnostic(input).replace(/\x1b\[[0-9;]*m/g, "").replace(/[_-]+/g, " ").trim()
  if (/\b(?:401|unauthenticated|unauthorized|not (?:logged in|authenticated)|invalid api key|(?:login|sign in) required|please (?:run \/?login|sign in)|expired (?:token|credentials))\b/i.test(text)) {
    return failure("needs_auth")
  }
  if (/\b(?:403|forbidden|access denied|permission denied|not authorized|eacces|eperm)\b/i.test(text)) {
    return failure("permission_denied")
  }
  if (/\b(?:quota|usage limit|insufficient credits)\b/i.test(text)) return failure("quota_exhausted")
  if (/\b(?:429|rate limit(?:ed)?|too many requests)\b/i.test(text)) return failure("quota_exhausted", true)
  if (/\b(?:(?:session|thread)\b.{0,100}\b(?:deleted|gone|not found|archived|does not exist|expired)|no rollout found|missing rollout)\b/i.test(text)) {
    return failure("session_gone")
  }
  if (/\b(?:context (?:length|window|limit|overflow)|too many tokens|prompt (?:is )?too long)\b/i.test(text)) {
    return failure("context_overflow")
  }
  if (/\b(?:unsupported model|unknown model|model\b.{0,100}\b(?:not (?:supported|available|found)|unsupported|does not exist))\b/i.test(text)) {
    return failure("model_unsupported")
  }
  if (/\b(?:unsupported (?:capability|option|flag)|unknown (?:option|flag)|unrecognized argument)\b/i.test(text)) {
    return failure("unsupported_capability")
  }
  if (/\b(?:network|econnrefused|econnreset|enotfound|eai again|etimedout|timed out|connection reset|no such host|502|503|504)\b/i.test(text)) {
    return failure("transient_network")
  }
  if (/\b(?:protocol error|(?:invalid|malformed) (?:json|envelope)|unexpected end of json)\b/i.test(text)) {
    return failure("protocol_error")
  }
  return failure("process_failed")
}
