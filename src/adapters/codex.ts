import { lstatSync, realpathSync } from "node:fs"
import { dirname, join } from "node:path"
import { createInterface } from "node:readline"
import metadata from "../../package.json" with { type: "json" }
import type { AttachMcpServerSpec } from "../contracts/index.js"
import { isObject, untrustedWorkspace } from "../core/errors.js"
import { UnsupportedCapabilityError } from "../core/index.js"
import { spawnProcessGroup, stopProcessGroup } from "../process/index.js"
import { applyToggles, capabilities, flags, flagValue, option, splitArgs, toggle } from "./flags.js"
import { healthCheck } from "./health.js"
import { firstString } from "./output.js"
import { stripAnsi } from "./probe.js"
import {
  clampPercent, classifyQuotaDiagnostic, complementPercent, epochToIso, formatBalance,
  formatWindowDuration, isQuotaAborted, isUnknownSubcommandText, nonEmptyString, nowIso,
  prepareQuotaLaunch, quotaError, quotaNeedsAuth, quotaUnavailable, quotaUnsupported, roundPercent,
  slugifyWindowId, validateQuotaOptions,
  type PreparedQuotaLaunch,
} from "./quota.js"
import type {
  OneshotCliAdapter, QuotaCredits, QuotaProbeOptions, QuotaProbeResult, QuotaWindow,
} from "./types.js"

function toml(value: string | readonly string[] | Record<string, string>): string {
  if (typeof value === "string") return JSON.stringify(value).replace(/\x7f/g, "\\u007F")
  if (Array.isArray(value)) return "[" + value.map(toml).join(", ") + "]"
  return "{ " + Object.entries(value).map(([key, entry]) => toml(key) + " = " + toml(entry)).join(", ") + " }"
}

function mcpConfig(server: AttachMcpServerSpec): string {
  // Codex splits the override path on dots before parsing the value as TOML.
  if (!/^[a-zA-Z0-9_-]+$/.test(server.name)) throw new UnsupportedCapabilityError("MCP server name")
  const fields = server.type === "stdio"
    ? { command: server.command, args: server.args, env: server.env }
    : { url: server.url, http_headers: server.headers }
  const entries = Object.entries(fields).flatMap(([key, value]) => value === undefined ? [] : [key + " = " + toml(value)])
  return "mcp_servers." + server.name + "={ " + entries.join(", ") + " }"
}

export function codexMcpArgs(servers: readonly AttachMcpServerSpec[]): string[] {
  return servers.flatMap(server => ["-c", mcpConfig(server)])
}

const singletons = [
  option("-m", "--model"), option("-s", "--sandbox"), toggle("--json"), toggle("--ephemeral"),
  option("--output-schema"), toggle("--ignore-user-config"),
]

function profileArgs(args?: readonly string[]) {
  const [before, tail] = splitArgs(args)
  // Bind option-like values and validate repeatable configs before applying managed overrides.
  return { extra: flags(before, [], [...singletons, option("-c", "--config")]), tail }
}

function hasGitMarker(cwd: string): boolean {
  let dir = realpathSync.native(cwd)
  while (true) {
    const marker = lstatSync(join(dir, ".git"), { throwIfNoEntry: false })
    if (marker?.isDirectory() || marker?.isFile()) return true
    const parent = dirname(dir)
    if (parent === dir) return false
    dir = parent
  }
}

// -c is repeatable. Only a managed effort overrides model_reasoning_effort entries.
function codexExtras(before: readonly string[], effort: string | undefined): readonly string[] {
  if (!effort) return before
  const result: string[] = []
  for (let i = 0; i < before.length; i++) {
    const token = before[i]!
    const pair = token === "-c" || token === "--config"
    const value = pair ? before[i + 1] : /^(?:--config=|-c=?)(.+)$/.exec(token)?.[1]
    if (value && /^\s*(?:"model_reasoning_effort"|'model_reasoning_effort'|model_reasoning_effort)\s*=/.test(value)) {
      if (pair) i++
    } else {
      result.push(token)
    }
  }
  return result
}

const codexQuotaDefaultTimeoutMs = 5_000
const codexQuotaStderrLimit = 64 * 1024
const codexClientInfo = { name: metadata.name, version: metadata.version }
const codexAppServerUnsupportedNote = "Codex CLI does not support app-server rate-limit queries."
const codexRateLimitsUnsupportedNote = "Codex CLI app-server does not support account/rateLimits/read."

function parseCodexCredits(raw: unknown): QuotaCredits | undefined {
  if (!isObject(raw)) return undefined
  const balance = formatBalance(raw.balance)
  return {
    hasCredits: Boolean(raw.hasCredits),
    unlimited: Boolean(raw.unlimited),
    ...(balance !== undefined && { balance }),
  }
}

function hasPopulatedCodexSlot(raw: unknown): boolean {
  return isObject(raw) && clampPercent(raw.usedPercent) !== undefined
}

function mergeCodexLimitEntry(
  existing: Record<string, unknown>,
  incoming: Record<string, unknown>,
): Record<string, unknown> {
  return {
    ...incoming,
    ...existing,
    primary: hasPopulatedCodexSlot(existing.primary) ? existing.primary : incoming.primary,
    secondary: hasPopulatedCodexSlot(existing.secondary) ? existing.secondary : incoming.secondary,
    planType: nonEmptyString(existing.planType) ?? incoming.planType,
    limitName: nonEmptyString(existing.limitName) ?? incoming.limitName,
    credits: isObject(existing.credits) ? existing.credits : incoming.credits,
    rateLimitReachedType: nonEmptyString(existing.rateLimitReachedType) ?? incoming.rateLimitReachedType,
  }
}

export function parseCodexRateLimits(
  result: Record<string, unknown>,
  checkedAt = nowIso(),
): QuotaProbeResult {
  const snapshotById = new Map<string, Record<string, unknown>>()

  const addSnapshot = (fallbackId: string, raw: unknown) => {
    if (!isObject(raw)) return
    const limitId = nonEmptyString(raw.limitId) ?? fallbackId
    const existing = snapshotById.get(limitId)
    snapshotById.set(limitId, existing ? mergeCodexLimitEntry(existing, raw) : raw)
  }

  addSnapshot("codex", result.rateLimits)
  if (isObject(result.rateLimitsByLimitId)) {
    for (const [key, value] of Object.entries(result.rateLimitsByLimitId)) {
      addSnapshot(key, value)
    }
  }

  const snapshots = [...snapshotById.entries()].map(([limitId, entry]) => ({ limitId, entry }))
  if (!snapshots.length) {
    return quotaUnsupported("codex", "Codex account does not expose subscription rate limits.", checkedAt)
  }

  const windows: QuotaWindow[] = []
  let primaryLimitRawExhausted = false
  let plan: string | undefined
  let credits: QuotaCredits | undefined
  const primaryLimitId = snapshots[0]!.limitId

  for (const { limitId, entry } of snapshots) {
    plan ??= nonEmptyString(entry.planType)
    credits ??= parseCodexCredits(entry.credits)
    const group = nonEmptyString(entry.limitName) ?? nonEmptyString(limitId)

    for (const slot of ["primary", "secondary"] as const) {
      const rawWindow = entry[slot]
      if (!isObject(rawWindow)) continue
      const rawUsed = clampPercent(rawWindow.usedPercent)
      if (rawUsed === undefined) continue
      const usedPercent = roundPercent(rawUsed)
      const remainingPercent = complementPercent(usedPercent)
      const duration = formatWindowDuration(rawWindow.windowDurationMins)
      const window = duration?.window
      const label = duration?.label ?? (slot === "primary" ? "Primary limit" : "Secondary limit")
      const id = slugifyWindowId(limitId, slot)
      const resetsAt = epochToIso(rawWindow.resetsAt)
      windows.push({
        id,
        label,
        ...(group !== undefined && { group }),
        ...(window !== undefined && { window }),
        usedPercent,
        remainingPercent,
        ...(resetsAt !== undefined && { resetsAt }),
      })
      if (limitId === primaryLimitId && rawUsed >= 100) primaryLimitRawExhausted = true
    }
  }

  if (!windows.length && plan === undefined && credits === undefined) {
    return quotaError("codex", "quota", "Invalid executor response.", checkedAt)
  }

  const primaryEntry = snapshots[0]?.entry
  const exhausted = typeof result.ordinaryUsageAllowed === "boolean"
    ? !result.ordinaryUsageAllowed
    : (nonEmptyString(primaryEntry?.rateLimitReachedType) !== undefined || primaryLimitRawExhausted)

  return {
    adapter: "codex",
    status: "ok",
    kind: windows.length ? "quota" : "plan_only",
    checkedAt,
    ...(plan !== undefined && { plan }),
    ...(windows.length > 0 && { exhausted }),
    windows,
    ...(credits !== undefined && { credits }),
  }
}

function isCodexUnsupportedMethodError(error: unknown): boolean {
  if (!isObject(error)) return false
  if (error.code === -32601) return true
  const data = error.data
  const detail = [
    error.message,
    typeof data === "string" ? data : undefined,
    isObject(data) ? data.message : undefined,
    isObject(data) ? data.detail : undefined,
  ].filter((part): part is string => typeof part === "string").join(" ")
  if (/\b(?:method not found|unknown method|unsupported method)\b/i.test(detail)) {
    return true
  }
  return error.code === -32600
    && /account\/rateLimits\/read/i.test(detail)
    && /\b(?:unknown variant|expected one of|invalid request)\b/i.test(detail)
}

function classifyCodexRpcError(error: unknown, checkedAt: string): QuotaProbeResult {
  if (isCodexUnsupportedMethodError(error)) {
    return quotaUnsupported("codex", codexRateLimitsUnsupportedNote, checkedAt)
  }
  if (isObject(error) && error.codexErrorInfo === "unauthorized") {
    return quotaNeedsAuth("codex", "quota", "Authentication required.", checkedAt)
  }
  return classifyQuotaDiagnostic("codex", "quota", error, checkedAt, codexRateLimitsUnsupportedNote)
}

async function runCodexRateLimitsProbe(
  launch: PreparedQuotaLaunch,
  options: QuotaProbeOptions,
  checkedAt: string,
): Promise<QuotaProbeResult> {
  if (options.signal?.aborted) {
    return quotaError("codex", "quota", "Quota probe cancelled.", checkedAt)
  }
  const timeoutMs = options.timeoutMs ?? codexQuotaDefaultTimeoutMs
  let child: ReturnType<typeof spawnProcessGroup>
  try {
    child = spawnProcessGroup(
      {
        command: launch.command,
        args: [...launch.commandArgs, "app-server"],
        cwd: launch.cwd,
        ...launch.spawnEnv,
      },
      options.spawnTransport,
    )
  } catch (reason) {
    const code = (reason as NodeJS.ErrnoException | undefined)?.code
    if (code === "ENOENT") return quotaUnavailable("codex", "quota", "CLI unavailable.", checkedAt)
    return classifyQuotaDiagnostic("codex", "quota", reason, checkedAt, codexAppServerUnsupportedNote)
  }

  let stderr = ""
  let settled = false
  const lines = createInterface({ input: child.stdout, crlfDelay: Infinity })

  let resolveOutcome!: (result: QuotaProbeResult) => void
  const outcome = new Promise<QuotaProbeResult>(resolve => {
    resolveOutcome = resolve
  })

  const finish = (result: QuotaProbeResult) => {
    if (settled) return
    settled = true
    resolveOutcome(result)
  }

  const writeFrame = (frame: Record<string, unknown>) => {
    if (settled) return
    try {
      child.stdin.write(JSON.stringify(frame) + "\n")
    } catch {
      // Handled via stdin error / child exit events.
    }
  }

  const onAbort = () => finish(quotaError("codex", "quota", "Quota probe cancelled.", checkedAt))
  const timer = setTimeout(() => {
    finish(quotaUnavailable("codex", "quota", "Quota probe timed out.", checkedAt))
  }, timeoutMs)

  options.signal?.addEventListener("abort", onAbort, { once: true })

  child.stdin.on("error", () => {})
  child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
    stderr = (stderr + chunk).slice(-codexQuotaStderrLimit)
  }).on("error", () => {})

  child.on("error", error => {
    const code = (error as NodeJS.ErrnoException).code
    if (code === "ENOENT") finish(quotaUnavailable("codex", "quota", "CLI unavailable.", checkedAt))
    else finish(classifyQuotaDiagnostic("codex", "quota", error.message, checkedAt, codexAppServerUnsupportedNote))
  })

  child.once("close", () => {
    const cleanErr = stripAnsi(stderr).trim()
    if (isUnknownSubcommandText(cleanErr)) {
      finish(quotaUnsupported("codex", codexAppServerUnsupportedNote, checkedAt))
    } else if (cleanErr) {
      finish(classifyQuotaDiagnostic("codex", "quota", cleanErr, checkedAt, codexAppServerUnsupportedNote))
    } else {
      finish(quotaError("codex", "quota", "Invalid executor response.", checkedAt))
    }
  })

  lines.on("error", () => {
    finish(quotaError("codex", "quota", "Invalid executor response.", checkedAt))
  })

  lines.on("line", line => {
    if (settled || !line.trim()) return
    let frame: unknown
    try {
      frame = JSON.parse(line)
    } catch {
      finish(quotaError("codex", "quota", "Invalid executor response.", checkedAt))
      return
    }
    if (!isObject(frame) || ("jsonrpc" in frame && frame.jsonrpc !== "2.0")) {
      finish(quotaError("codex", "quota", "Invalid executor response.", checkedAt))
      return
    }
    if (typeof frame.method === "string") {
      if (typeof frame.id === "number" || typeof frame.id === "string") {
        writeFrame({ id: frame.id, error: { code: -32601, message: "Method not found" } })
      }
      return
    }
    if (frame.id === 1) {
      if ("error" in frame) {
        finish(classifyCodexRpcError(frame.error, checkedAt))
        return
      }
      if (!isObject(frame.result)) {
        finish(quotaError("codex", "quota", "Invalid executor response.", checkedAt))
        return
      }
      writeFrame({ method: "initialized", params: {} })
      writeFrame({ id: 2, method: "account/rateLimits/read", params: {} })
      return
    }
    if (frame.id === 2) {
      if ("error" in frame) {
        finish(classifyCodexRpcError(frame.error, checkedAt))
        return
      }
      if (!isObject(frame.result)) {
        finish(quotaError("codex", "quota", "Invalid executor response.", checkedAt))
        return
      }
      finish(parseCodexRateLimits(frame.result, checkedAt))
    }
  })

  try {
    if (options.signal?.aborted) {
      onAbort()
    } else {
      writeFrame({
        id: 1,
        method: "initialize",
        params: { clientInfo: codexClientInfo, capabilities: {} },
      })
    }
    return await outcome
  } finally {
    clearTimeout(timer)
    options.signal?.removeEventListener("abort", onAbort)
    lines.close()
    const stopping = stopProcessGroup(child, 500)
    child.stdin.destroy()
    child.stdout.destroy()
    child.stderr.destroy()
    await stopping.catch(() => {})
  }
}

export const codexAdapter: OneshotCliAdapter = {
  kind: "codex",
  command: "codex",
  capabilities: capabilities(["low", "medium", "high", "xhigh", "ultra", "persistent"], true, true),
  supportsMcp: true,
  checkHealth: healthCheck("codex", ["login", "status"]),
  async listModels() {
    return { supported: false, models: [], reason: "Codex CLI does not provide a model listing command." }
  },
  async probeQuota(profile, options = {}) {
    validateQuotaOptions(options)
    const checkedAt = nowIso()
    if (isQuotaAborted(options)) return quotaError("codex", "quota", "Quota probe cancelled.", checkedAt)
    const launch = prepareQuotaLaunch("codex", codexAdapter.command, profile, options)
    if (!launch) return quotaUnavailable("codex", "quota", "CLI unavailable.", checkedAt)
    return runCodexRateLimitsProbe(launch, options, checkedAt)
  },
  preflight({ cwd, profile }) {
    try {
      if (profileArgs(profile?.extraArgs).extra.includes("--skip-git-repo-check")) return { ok: true }
    } catch {
      return { ok: false, error: { code: "unsupported_capability", message: "Check Codex option values.", retryable: false } }
    }
    try {
      if (hasGitMarker(cwd)) return { ok: true }
    } catch {
      return { ok: false, error: { code: "permission_denied", message: "Check access to the Git workspace.", retryable: false } }
    }
    return { ok: false, error: untrustedWorkspace() }
  },
  isReconnectNotice(record) {
    return record.type === "error" && typeof record.message === "string"
      && /^Reconnecting(?:\.\.\.|…)\s*\d+\/\d+\s*$/i.test(record.message)
      && Object.keys(record).every(key => key === "type" || key === "message")
  },
  buildInvocation({ profile, sandbox, model, effort, ephemeral, sessionId, turn, mcpServers, writeJson, isolated }) {
    const managed = ["--json"]
    if (isolated) managed.push("--ignore-user-config", "-c", 'cli_auth_credentials_store="file"', "-c", 'mcp_oauth_credentials_store="file"')
    if (model) managed.push(...flagValue("-m", model))
    if (effort) managed.push("-c", "model_reasoning_effort=" + toml(effort))
    if (turn.outputSchema) managed.push(...flagValue("--output-schema", writeJson("schema", turn.outputSchema)))
    if (ephemeral) managed.push("--ephemeral")
    managed.push(...codexMcpArgs(mcpServers))
    const { extra, tail } = profileArgs(profile.extraArgs)
    const composed = flags(codexExtras(extra, effort), [...managed, "-s", sandbox], singletons)
    const options = applyToggles(composed, turn.ephemeral ?? profile.ephemeral, "--ephemeral")
    if (!tail.length && sessionId?.startsWith("-")) tail.push("--")
    // -s belongs to exec and must precede the resume subcommand.
    const args = sessionId
      ? ["exec", ...options.splice(-2), "resume", ...options, ...tail, sessionId, "-"]
      : ["exec", ...options, ...tail, "-"]
    return { args, stdin: turn.prompt }
  },
  readEvent(record, sink) {
    if (!isObject(record.item) || typeof record.type !== "string" || !record.type.startsWith("item.")) return false
    const item = record.item
    const id = firstString(item.id, item.call_id)
    if (item.type === "agent_message" || item.type === "message") {
      if (typeof item.delta === "string") sink.delta(item.delta)
      else if (typeof item.text === "string" && item.text) sink.message(item.text, id)
    } else if (item.type === "reasoning" || item.type === "todo_list") {
      sink.progress(item.type === "reasoning" ? "Reasoning" : "Plan updated")
    } else if (id && record.type !== "item.updated") {
      const failed = item.status === "failed" || item.status === "error" || (typeof item.exit_code === "number" && item.exit_code !== 0)
      const phase = record.type === "item.started" ? "started" : failed ? "failed" : "completed"
      sink.tool(id, firstString(item.tool, item.name, item.type) ?? "", phase)
    }
    return true
  },
}
