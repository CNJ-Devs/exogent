import type { ChildProcessWithoutNullStreams } from "node:child_process"
import { createInterface } from "node:readline"
import { failure, isObject } from "../core/errors.js"
import { spawnProcessGroup, stopProcessGroup, type SpawnSpec, type SpawnTransport } from "../process/index.js"

export type Params = Record<string, unknown>

export interface ServerRequest {
  id: string | number
  method: string
  params: Params
}

interface Handlers {
  notification(method: string, params: Params): void
  request(message: ServerRequest): Promise<Params | undefined>
  failed(reason: unknown): void
}

export interface Rpc {
  request(method: string, params: Params, timeoutMs?: number): Promise<Params>
  notify(method: string, params: Params): Promise<void> | void
  close(): void
}

export type Connect = (child: ChildProcessWithoutNullStreams, handlers: Handlers, requestTimeoutMs: number) => Rpc

export class RpcProcess {
  private readonly child
  private stopping?: Promise<void>
  readonly client: Rpc

  constructor(spec: SpawnSpec, transport: SpawnTransport | undefined, connect: Connect | undefined,
    handlers: Handlers, readonly requestTimeoutMs = 30_000) {
    const child = this.child = spawnProcessGroup(spec, transport)
    let stderr = ""
    const failed = (reason?: unknown) => {
      if (this.stopping) return
      // Diagnostic text may explain a broken pipe, but cannot override an invalid protocol frame.
      handlers.failed(isObject(reason) && reason.code === "protocol_error" ? reason : stderr || reason)
    }
    child.on("error", failed)
    // An orphaned descendant may keep both pipes open after its leader exits.
    child.once("exit", () => failed())
    child.stdin.on("error", failed)
    child.stderr.setEncoding("utf8").on("data", (text: string) => {
      stderr = (stderr + text).slice(-64 * 1024)
    }).on("error", failed)
    const callbacks = { ...handlers, failed }
    this.client = connect ? connect(child, callbacks, requestTimeoutMs) : new JsonRpc(child, callbacks, requestTimeoutMs)
  }

  get pid() { return this.child.pid }

  close(): Promise<void> {
    if (this.stopping) return this.stopping
    this.stopping = stopProcessGroup(this.child)
    this.client.close()
    this.child.stdin.destroy()
    this.child.stdout.destroy()
    this.child.stderr.destroy()
    return this.stopping
  }
}

interface Pending {
  resolve(result: Params): void
  reject(reason: unknown): void
  timer: NodeJS.Timeout
}

// Codex App Server uses unversioned JSON-RPC over stdio.
class JsonRpc implements Rpc {
  private readonly lines
  private readonly pending = new Map<number, Pending>()
  private nextId = 1
  private stopping = false

  constructor(private readonly child: ChildProcessWithoutNullStreams, private readonly handlers: Handlers,
    private readonly requestTimeoutMs: number) {
    this.lines = createInterface({ input: child.stdout, crlfDelay: Infinity })
    this.lines.on("error", handlers.failed).once("close", () => handlers.failed(undefined))
    this.lines.on("line", line => {
      if (this.stopping || !line.trim()) return
      try {
        this.receive(JSON.parse(line))
      } catch {
        handlers.failed(failure("protocol_error"))
      }
    })
  }

  private write(message: Params): void {
    if (this.stopping) throw failure("process_failed")
    this.child.stdin.write(JSON.stringify(message) + "\n")
  }

  notify(method: string, params: Params): void {
    this.write({ method, params })
  }

  request(method: string, params: Params, timeoutMs = this.requestTimeoutMs): Promise<Params> {
    return new Promise((resolve, reject) => {
      const id = this.nextId++
      this.write({ id, method, params })
      const timer = setTimeout(() => {
        this.pending.delete(id)
        reject(failure("protocol_error"))
      }, timeoutMs)
      this.pending.set(id, { resolve, reject, timer })
    })
  }

  private receive(frame: unknown): void {
    if (!isObject(frame) || ("jsonrpc" in frame && frame.jsonrpc !== "2.0")) {
      throw failure("protocol_error")
    }
    const { id, method, params = {} } = frame
    // The two directions have independent ID spaces. Never settle a client RPC with a server request.
    if (typeof method === "string") {
      if (!isObject(params) || "result" in frame || "error" in frame) throw failure("protocol_error")
      if (id === undefined) this.handlers.notification(method, params)
      else if (typeof id === "string" || typeof id === "number") {
        void this.respond({ id, method, params }).catch(this.handlers.failed)
      } else throw failure("protocol_error")
      return
    }
    if ("method" in frame || typeof id !== "number" || ("result" in frame) === ("error" in frame)) {
      throw failure("protocol_error")
    }
    const pending = this.pending.get(id)
    if (!pending) return
    clearTimeout(pending.timer)
    this.pending.delete(id)
    if ("error" in frame) pending.reject(frame.error)
    else if (isObject(frame.result)) pending.resolve(frame.result)
    else pending.reject(failure("protocol_error"))
  }

  private async respond(message: ServerRequest): Promise<void> {
    const result = await this.handlers.request(message)
    if (this.stopping) return
    this.write(result === undefined
      ? { id: message.id, error: { code: -32601, message: "Method not found" } }
      : { id: message.id, result })
  }

  close(): void {
    this.stopping = true
    for (const pending of this.pending.values()) {
      clearTimeout(pending.timer)
      pending.reject(failure("process_failed"))
    }
    this.pending.clear()
    this.lines.close()
  }
}
