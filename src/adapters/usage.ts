import type { UsageMetrics } from "../contracts/index.js"
import { isObject } from "../core/errors.js"

function metric(integer: boolean, ...values: unknown[]): number | undefined {
  for (const value of values) {
    if (typeof value === "number" && Number.isFinite(value) && value >= 0 && (!integer || Number.isSafeInteger(value))) {
      return value
    }
  }
  return undefined
}

function usageSource(record: Record<string, unknown>) {
  return isObject(record.usage) ? record.usage : record
}

/** Read a cumulative snapshot or a bare usage object. Missing and invalid measurements stay absent. */
export function readUsage(record: Record<string, unknown>): UsageMetrics {
  const usage = usageSource(record)
  const cached = isObject(usage.input_tokens_details) ? usage.input_tokens_details.cached_tokens : undefined
  const reasoning = isObject(usage.output_tokens_details) ? usage.output_tokens_details.reasoning_tokens : undefined
  const values = {
    inputTokens: metric(true, usage.inputTokens, usage.input_tokens, usage.prompt_tokens),
    cachedInputTokens: metric(true, usage.cachedInputTokens, usage.cached_input_tokens, usage.cacheReadInputTokens, usage.cache_read_input_tokens, usage.cacheReadTokens, cached),
    outputTokens: metric(true, usage.outputTokens, usage.output_tokens, usage.completion_tokens),
    reasoningTokens: metric(true, usage.reasoningTokens, usage.reasoning_tokens, usage.reasoning_output_tokens, reasoning),
    durationMs: metric(false, record.durationMs, record.duration_ms, usage.durationMs, usage.duration_ms),
    ttftMs: metric(false, record.ttftMs, record.ttft_ms, usage.ttftMs, usage.ttft_ms, usage.time_to_first_token_ms),
  }
  return Object.fromEntries(Object.entries(values).filter(([, value]) => value !== undefined))
}

/** Keep the source object intact, including counters outside UsageMetrics. Only step counters are additive. */
export function extractUsage(record: Record<string, unknown>) {
  if (record.type === "step_finish") {
    const tokens = isObject(record.part) && isObject(record.part.tokens) ? record.part.tokens : record.tokens
    if (isObject(tokens)) {
      const metrics = readUsage({
        inputTokens: tokens.input, outputTokens: tokens.output, reasoningTokens: tokens.reasoning,
        cachedInputTokens: isObject(tokens.cache) ? tokens.cache.read : undefined,
      })
      return { kind: "step" as const, raw: tokens, metrics }
    }
  }
  return { kind: "snapshot" as const, raw: usageSource(record), metrics: readUsage(record) }
}
