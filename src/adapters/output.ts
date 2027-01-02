import type { AgentEvent, ExogentError, UsageMetrics } from "../contracts/index.js"
import { classifyCliError, CliEnvelopeReader, verifyCliOutput } from "../core/index.js"
import { isObject, recognizeCliError } from "../core/errors.js"
import type { CliEventSink, OneshotCliAdapter, QuotaObservation } from "./types.js"
import { readUsage } from "./usage.js"

type RecordValue = Record<string, unknown>

export function firstString(...values: unknown[]): string | undefined {
  return values.find((value): value is string => typeof value === "string" && value.length > 0)
}

function sessionId(record: RecordValue): string | undefined {
  const part = isObject(record.part) ? record.part : {}
  return firstString(record.thread_id, record.session_id, record.sessionId, record.sessionID, record.conversation_id,
    record.chat_id, isObject(record.thread) && record.thread.id, part.sessionID, part.session_id)
}

function answer(record: RecordValue): string | undefined {
  const value = record.structured_output ?? record.result ?? record.response ?? record.output ?? record.text
  if (value == null) return undefined
  return typeof value === "string" ? value : JSON.stringify(value)
}

// The tool's diagnostic and result describe a single operation (e.g. a failed file read).
// Only explicit policy fields on the enclosing record can deny the turn.
function toolDenial(record: RecordValue): ExogentError | undefined {
  const { permission_denials, denied_actions, denied = false, permission_denied = false } = record
  const controls = { permission_denials, denied_actions, denied, permission_denied }
  const verdict = verifyCliOutput({ exitCode: 0, envelope: { ok: true, ...controls } })
  if (!verdict.ok) return verdict.error
  // Check labels as markers only, so an HTTP response from a tool remains local to it.
  for (const type of [record.status, record.subtype, record.code]) {
    if (typeof type !== "string") continue
    const marker = verifyCliOutput({ exitCode: 0, envelope: { type } })
    if (!marker.ok && marker.error.code === "permission_denied") return marker.error
  }
  return undefined
}

export class TurnOutput implements CliEventSink {
  private readonly usage: UsageMetrics = {}
  private readonly tools = new Map<string, string>()
  private output = ""
  private itemId: string | undefined
  private streaming = false
  private hasResultParts = false
  private sawRecord = false
  private envelope: RecordValue | undefined
  private reconnecting = false
  private failedStep = false
  private observedErrorQuota = false
  private error: ExogentError | undefined
  private readonly reader = new CliEnvelopeReader()

  constructor(
    private readonly adapter: OneshotCliAdapter,
    private readonly turnId: string,
    private readonly emit: (event: AgentEvent) => void,
    private readonly identify: (id: string) => void,
    private readonly onQuotaObservation?: (observation: QuotaObservation) => void,
  ) {}

  private emitText(delta: string): void {
    if (delta) this.emit({ type: "output_delta", turnId: this.turnId, delta })
  }

  delta(text: string): void {
    if (!this.streaming) this.output = ""
    this.streaming = true
    this.output += text
    this.emitText(text)
  }

  resultPart(text: string): void {
    this.hasResultParts = true
    this.delta(text)
  }

  message(text: string, id?: string): void {
    const same = this.streaming || (id !== undefined && id === this.itemId)
    this.emitText(same && text.startsWith(this.output) ? text.slice(this.output.length) : text)
    this.output = text
    this.itemId = id
    this.streaming = false
  }

  progress(message: string): void {
    this.emit({ type: "progress", turnId: this.turnId, message })
  }

  fail(diagnostic: unknown): void {
    // Some protocols report a failed step before sending its reason in a separate event.
    this.failedStep = true
    this.error ??= recognizeCliError(diagnostic)
  }

  tool(id: string, name: string, phase: "started" | "completed" | "failed"): void {
    if (!id) return
    const toolName = name || this.tools.get(id) || "tool"
    if (phase === "started") this.tools.set(id, toolName)
    else this.tools.delete(id)
    this.emit({ type: "tool_event", turnId: this.turnId, toolCallId: id, toolName, phase })
  }

  addUsage(usage: UsageMetrics): void {
    for (const key of Object.keys(usage) as (keyof UsageMetrics)[]) {
      const value = usage[key]
      if (value !== undefined) this.usage[key] = (this.usage[key] ?? 0) + value
    }
  }

  quotaObservation(observation: QuotaObservation): void {
    if (!this.onQuotaObservation) return
    try {
      this.onQuotaObservation(observation)
    } catch {
      // Passive telemetry hooks must never corrupt or abort the turn event stream.
    }
  }

  private observeQuota(input: unknown, errorScoped = false): void {
    if (!this.onQuotaObservation || !this.adapter.parseQuotaObservation) return
    if (errorScoped && this.observedErrorQuota) return
    let observation: QuotaObservation | undefined
    try {
      observation = this.adapter.parseQuotaObservation(input)
    } catch {
      return
    }
    if (!observation) return
    if (errorScoped) this.observedErrorQuota = true
    this.quotaObservation(observation)
  }

  line(line: string): void {
    if (!line.trim() && !this.reader.pending && !this.streaming) return
    const record = this.reader.line(line)
    if (record === undefined) return
    if (record === "text") {
      if (this.adapter.acceptsPlainText && !this.sawRecord) this.delta((this.streaming ? "\n" : "") + line)
      return
    }
    if (record === "invalid") {
      this.error ??= classifyCliError("malformed JSON")
      return
    }
    this.record(record)
  }

  record(record: RecordValue): void {
    // Route passive Claude rate-limit telemetry before terminal verification, identity, or usage mutation.
    if (this.adapter.kind === "claude" && record.type === "rate_limit_event") {
      this.observeQuota(record)
      return
    }
    if (!this.sawRecord && this.adapter.acceptsPlainText) {
      this.output = ""
      this.streaming = false
    }
    this.sawRecord = true
    const id = sessionId(record)
    if (id) this.identify(id)
    Object.assign(this.usage, readUsage(record))
    if (record.type === "tool_call" || record.type === "tool_use" || record.type === "tool_result" || record.type === "tool_event") {
      this.error ??= toolDenial(record)
      if (record.type !== "tool_event") this.adapter.readEvent?.(record, this)
      else if (record.phase === "started" || record.phase === "completed" || record.phase === "failed") {
        this.tool(firstString(record.toolCallId) ?? "", firstString(record.toolName) ?? "", record.phase)
      }
      return
    }
    const verified = verifyCliOutput({ exitCode: 0, envelope: record })
    if (!verified.ok) {
      if (this.adapter.isReconnectNotice?.(record)) {
        this.reconnecting = true
        this.progress("Reconnecting")
        return
      }
      // Metadata without a success marker also yields protocol_error. Check for explicit
      // failure controls separately, without using this check as proof of completion.
      if (verified.error.code !== "protocol_error" || record.type === "result"
        || !verifyCliOutput({ exitCode: 0, envelope: { ok: true, ...record } }).ok) {
        this.observeQuota(record, true)
        this.error ??= verified.error
        return
      }
    }
    if (this.adapter.readEvent?.(record, this)) return
    switch (record.type) {
      case "turn.started":
      case "turn_started":
        this.envelope = undefined
        this.hasResultParts = false
        this.streaming = false
        this.output = ""
        return
      case "thread.started":
      case "system":
      case "user":
      case "step_start":
        return
      case "progress":
        if (typeof record.message === "string") this.progress(record.message)
        return
      case "output_delta":
      case "text_delta":
        if (typeof record.delta === "string") this.delta(record.delta)
        return
    }

    if (!verified.ok) return
    this.envelope = record
    this.reconnecting = false
    const text = answer(record)
    if (text !== undefined) {
      if (!this.output) this.emitText(text)
      this.output = text
    }
  }

  finish(exitCode: number | null, stderr: string): AgentEvent {
    const turnId = this.turnId
    const fail = (error: ExogentError): AgentEvent => {
      if (!this.observedErrorQuota && stderr.trim()) this.observeQuota(stderr, true)
      return { type: "error", turnId, error }
    }
    if (this.error) return fail(this.error)
    if (this.failedStep) return fail(classifyCliError(stderr))
    if (this.reader.pending) return fail(classifyCliError("malformed JSON"))
    // Some CLIs have text parts but no separate terminal envelope.
    const textOnly = this.hasResultParts || (this.adapter.acceptsPlainText && !this.sawRecord)
    const envelope = this.envelope ?? (textOnly ? { result: this.output } : undefined)
    const verified = verifyCliOutput({ exitCode, stderr, envelope })
    if (this.reconnecting && (exitCode === 0 || !stderr.trim())) {
      return fail(classifyCliError("transient_network"))
    }
    if (!verified.ok) return fail(verified.error)
    if (this.output.trimStart().startsWith("{")) {
      const nested = verifyCliOutput({ exitCode, envelope: { result: this.output } })
      if (!nested.ok) return fail(nested.error)
    }
    return {
      type: "turn_completed", turnId,
      ...(this.output && { output: this.output }),
      ...(Object.keys(this.usage).length && { usage: this.usage }),
    }
  }
}
