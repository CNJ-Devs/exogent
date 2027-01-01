import { randomUUID } from "node:crypto"
import { once } from "node:events"
import { createInterface } from "node:readline"
import { claudeAdapter, claudeStreamArgs, parseClaudeRateLimitEvent } from "../adapters/claude.js"
import { InvocationFiles } from "../adapters/files.js"
import { firstString, TurnOutput } from "../adapters/output.js"
import type { QuotaObservation } from "../adapters/types.js"
import type { AdapterCapabilities } from "../contracts/index.js"
import { failure, isObject } from "../core/errors.js"
import { UnsupportedCapabilityError } from "../core/index.js"
import { spawnProcessGroup, stopProcessGroup, type SpawnSpec } from "../process/index.js"
import type { Turn } from "./runtime.js"
import type { CreateSessionOptions } from "./types.js"

export const claude: { transport: "claude-stream-json"; capabilities: AdapterCapabilities } = {
  transport: "claude-stream-json",
  capabilities: Object.freeze({
    oneshot: true, session: true, interactivePermission: true, nativeCancel: true, midTurnSteer: true,
    outputSchema: false, ephemeral: false, supportedEfforts: Object.freeze([]),
  }),
}

function userFrame(text: string) {
  return {
    type: "user", message: { role: "user", content: [{ type: "text", text }] },
    parent_tool_use_id: null, session_id: "",
  }
}

interface Submission {
  turn: Turn
  output: TurnOutput
  interruptId?: string
}

/** Claude reports its session ID in the output stream after the first user frame. */
export class ClaudeStream {
  private readonly child
  private readonly lines
  private readonly files
  private readonly pending = new Map<string, AbortController>()
  private readonly onQuotaObservation: ((observation: QuotaObservation) => void) | undefined
  private active: Submission | undefined
  private stopped = false
  private stderr = ""
  readonly requestTimeoutMs: number

  constructor(spec: SpawnSpec, config: CreateSessionOptions, private readonly identify: (id: string) => void,
    private readonly failed: (reason: unknown) => void) {
    this.requestTimeoutMs = config.requestTimeoutMs ?? 30_000
    this.onQuotaObservation = config.onQuotaObservation
    const files = this.files = new InvocationFiles(config.isolation?.profileDir)
    try {
      const servers = config.options.attachMcpServers
      const mcpPath = servers?.length ? files.writeJson("mcp", {
        mcpServers: Object.fromEntries(servers.map(({ name, ...server }) => [name, server])),
      }) : undefined
      const args = claudeStreamArgs(config, spec.args ?? [], mcpPath)
      this.child = spawnProcessGroup({ ...spec, args }, config.spawnTransport)
    } catch (reason) {
      files.dispose()
      throw reason
    }

    const child = this.child
    const fail = (reason?: unknown) => {
      if (this.stopped) return
      this.stopped = true
      this.failed(reason ?? this.stderr)
    }
    child.on("error", fail)
    child.stdin.on("error", (error: NodeJS.ErrnoException) => {
      // The interrupt can race an already-closing stdin. Wait for the leader's exit status.
      if (!this.active?.interruptId || error.code !== "EPIPE") fail(error)
    })
    child.stderr.setEncoding("utf8").on("data", (text: string) => {
      this.stderr = (this.stderr + text).slice(-64 * 1024)
    }).on("error", fail)
    // A tool can inherit stdout and keep it open after the CLI exits.
    child.once("exit", code => {
      if (this.active?.interruptId && code === 1) fail(failure("cancelled"))
      else fail()
    })
    this.lines = createInterface({ input: child.stdout, crlfDelay: Infinity })
    this.lines.on("error", fail).once("close", () => {
      if (!this.active?.interruptId) fail()
    })
    this.lines.on("line", line => {
      if (this.stopped || !line.trim()) return
      try {
        this.receive(JSON.parse(line))
      } catch {
        fail(failure("protocol_error"))
      }
    })
  }

  get pid() { return this.child.pid }

  async initialize(): Promise<void> {
    // Observe launch errors even when concurrent teardown has stopped stream notifications.
    await once(this.child, "spawn")
  }

  private write(frame: object) {
    if (this.stopped || !this.child.stdin.writable) throw failure("process_failed")
    this.child.stdin.write(JSON.stringify(frame) + "\n")
  }

  async submit(turn: Turn) {
    const output = new TurnOutput(claudeAdapter, turn.input.turnId, event => {
      if (event.type === "tool_event") {
        turn.tool(event.toolCallId, event.toolName, event.phase)
      } else turn.emit(event)
    }, this.identify, this.onQuotaObservation)
    this.active = { turn, output }
    this.write(userFrame(turn.input.prompt))
  }

  async steer(turn: Turn, text: string) {
    if (!turn.tools.size) throw new UnsupportedCapabilityError("midTurnSteer")
    this.write(userFrame(text))
  }

  cancel(turn: Turn) {
    if (this.active?.turn !== turn) return
    this.active.interruptId = randomUUID()
    this.write({ type: "control_request", request_id: this.active.interruptId, request: { subtype: "interrupt" } })
  }

  private receive(frame: unknown) {
    if (!isObject(frame) || typeof frame.type !== "string") throw failure("protocol_error")
    const { request_id: id, request, response } = frame
    const active = this.active
    switch (frame.type) {
      case "control_cancel_request":
        if (typeof id !== "string") throw failure("protocol_error")
        this.pending.get(id)?.abort()
        this.pending.delete(id)
        return
      case "control_request": {
        if (typeof id !== "string" || !id.trim() || !isObject(request)) throw failure("protocol_error")
        if (this.pending.has(id)) throw failure("protocol_error")
        const current = active?.turn.sessionId && !active.turn.controller.signal.aborted
          && [frame.session_id, request.session_id].every(value => value === undefined || value === active.turn.sessionId)
        void this.permission(id, request, current ? active : undefined).catch(this.failed)
        return
      }
      case "control_response":
        if (active?.interruptId && isObject(response) && response.request_id === active.interruptId
          && response.subtype !== "success") this.failed(failure("protocol_error"))
        return
      case "rate_limit_event":
        // Route passive rate-limit telemetry before turn verification, identity, or usage mutation.
        if (this.onQuotaObservation) {
          let observation: QuotaObservation | undefined
          try {
            observation = parseClaudeRateLimitEvent(frame)
          } catch {
            observation = undefined
          }
          if (observation) {
            try {
              this.onQuotaObservation(observation)
            } catch {
              // Passive telemetry hooks must never abort the session stream.
            }
          }
        }
        return
    }
    if (!active) return
    const { turn, output } = active
    if (frame.type === "system" && frame.subtype === "init" &&
      (typeof frame.session_id !== "string" || !frame.session_id.trim())) throw failure("protocol_error")
    if (frame.type === "result") {
      this.active = undefined
      if (frame.terminal_reason === "aborted_tools" || active.interruptId) {
        if (typeof frame.session_id === "string") this.identify(frame.session_id)
        return turn.fail(failure("cancelled"))
      }
      output.record(frame)
      turn.emit(output.finish(0, this.stderr))
    } else if (frame.type === "error") {
      this.active = undefined
      turn.fail(frame)
    } else if (frame.type === "tool_progress") {
      turn.progress(firstString(frame.tool_name) ?? "Tool running")
    } else if (["system", "assistant", "user", "stream_event", "progress"].includes(frame.type)) {
      output.record(frame)
    }
  }

  private async permission(id: string, request: Record<string, unknown>, active: Submission | undefined) {
    const { tool_name: name, input } = request
    const controller = new AbortController()
    this.pending.set(id, controller)
    let allow = false
    if (active && request.subtype === "can_use_tool" && typeof name === "string" && name.trim() && isObject(input)) {
      const signal = AbortSignal.any([active.turn.controller.signal, controller.signal])
      const decision = await active.turn.permission({ id, method: "can_use_tool", params: request }, name,
        firstString(request.description, request.title) ?? name, signal)
      allow = decision !== "deny" && !signal.aborted && active === this.active
    }
    // A server-side withdrawal revokes the request itself. A host interrupt still owes a denial.
    if (controller.signal.aborted || this.stopped) return
    this.pending.delete(id)
    const response = allow ? { behavior: "allow", updatedInput: input }
      : { behavior: "deny", message: "Permission denied." }
    this.write({ type: "control_response", response: { subtype: "success", request_id: id, response } })
  }

  async close() {
    this.stopped = true
    for (const controller of this.pending.values()) controller.abort()
    this.pending.clear()
    const { child } = this
    try {
      child.stdin.end()
      // Allow the CLI to flush its interrupted result and exit on EOF, then reap surviving tools.
      if (child.pid && child.exitCode === null && child.signalCode === null) {
        await new Promise<void>(resolve => {
          const timer = setTimeout(finish, 250)
          function finish() {
            child.off("exit", finish)
            clearTimeout(timer)
            resolve()
          }
          child.once("exit", finish)
        })
      }
      await stopProcessGroup(child)
    } finally {
      this.lines.close()
      child.stdin.destroy()
      child.stdout.destroy()
      child.stderr.destroy()
      this.files.dispose()
    }
  }
}
