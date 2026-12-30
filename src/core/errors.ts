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
  cancelled: "Turn cancelled.",
}

export function failure(code: ExogentErrorCode, retryable = code === "transient_network"): ExogentError {
  // CLI diagnostics can contain credentials or prompts. Return only normalized public messages.
  return { code, message: messages[code], retryable }
}

export function untrustedWorkspace(): ExogentError {
  return { ...failure("permission_denied"), message: "Run from a trusted Git repository or worktree." }
}

export function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

export function errorCode(value: unknown): ExogentErrorCode | undefined {
  return exogentErrorCodes.find(code => code === value)
}

function structuredError(value: unknown, depth = 0): ExogentError | undefined {
  if (depth > 4) return undefined
  const code = errorCode(isObject(value) ? value.code : value)
  if (code) {
    const retryable = isObject(value) && typeof value.retryable === "boolean" ? value.retryable : undefined
    return failure(code, retryable)
  }
  if (isObject(value)) return structuredError(value.error, depth + 1) ?? structuredError(value.data, depth + 1)
  return undefined
}

function diagnostic(value: unknown, depth = 0): string {
  if (typeof value === "string" || typeof value === "number") return String(value)
  if (depth > 3 || !isObject(value)) return ""
  return ["code", "status", "statusCode", "status_code", "subtype", "message", "detail", "error", "data"]
    .map(key => {
      const text = diagnostic(value[key], depth + 1)
      return /^(code|status)/.test(key) && /^[45]\d\d$/.test(text) ? `HTTP ${text}` : text
    })
    .filter(Boolean).join(" ")
}

export function recognizeCliError(input: unknown): ExogentError | undefined {
  const structured = structuredError(input)
  if (structured) return structured
  const text = diagnostic(input).replace(/\x1b\[[0-9;]*m/g, "").replace(/[_-]+/g, " ").trim()
  if (/\b(?:not inside a trusted (?:directory|workspace)|(?:directory|workspace) is not trusted|skip git repo check was not specified)\b/i.test(text)) {
    return untrustedWorkspace()
  }
  // An unlabelled parenthesized status must occupy the whole group to exclude counts and timings.
  const match = /(?:^|\b(?:http(?:\/\d(?:\.\d)?)?|status(?: ?code)?|code|error)\s*[:=]?\s*)([45]\d\d)\b|\(\s*([45]\d\d)\s*\)/i.exec(text)
  const http = match?.[1] ?? match?.[2]
  if (http === "401" || /\b(?:unauthenticated|unauthorized|not (?:logged in|authenticated)|invalid api key|authentication (?:failed|required)|(?:log ?in|sign in) required|please (?:run \/?login|log ?in|sign in)|expired (?:token|credentials)|token (?:has )?expired)\b/i.test(text)) {
    return failure("needs_auth")
  }
  if (http === "403" || /\b(?:forbidden|access denied|permission denied|not authorized|eacces|eperm)\b/i.test(text)) {
    return failure("permission_denied")
  }
  if (/\b(?:quota|usage limit|insufficient credits)\b/i.test(text)) return failure("quota_exhausted")
  if (http === "429" || /\b(?:rate limit(?:ed)?|too many requests)\b/i.test(text)) return failure("quota_exhausted", true)
  if (/\b(?:(?:session|thread)\b.{0,100}\b(?:deleted|gone|not found|archived|does not exist|expired)|no rollout found|missing rollout)\b/i.test(text)) {
    return failure("session_gone")
  }
  if (/\b(?:context (?:length|window|limit|overflow)|too many tokens|prompt (?:is )?too long)\b/i.test(text)) {
    return failure("context_overflow")
  }
  if (/\b(?:unsupported model|unknown model|model\b.{0,100}\b(?:not (?:supported|available|found)|unsupported|does not (?:exist|support)))\b/i.test(text)) {
    return failure("model_unsupported")
  }
  if (/\b(?:unsupported (?:capability|option|flag)|unknown (?:option|flag)|unrecognized arguments?)\b/i.test(text)) {
    return failure("unsupported_capability")
  }
  if (http === "502" || http === "503" || http === "504"
    || /\b(?:network|econnrefused|econnreset|enotfound|eai again|etimedout|timed out|connection reset|no such host)\b/i.test(text)) {
    return failure("transient_network")
  }
  if (/\b(?:protocol error|(?:invalid|malformed) (?:json|envelope)|unexpected end of json)\b/i.test(text)) {
    return failure("protocol_error")
  }
  return undefined
}

export function classifyCliError(input: unknown): ExogentError {
  return recognizeCliError(input) ?? failure("process_failed")
}
