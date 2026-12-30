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

interface Pending {
  resolve(result: Params): void
  reject(reason: unknown): void
  timer: NodeJS.Timeout
}

export class JsonRpc {
  private readonly child
  private readonly lines
  private readonly pending = new Map<number, Pending>()
  private nextId = 1
  private stopping?: Promise<void>
  private stderr = ""

  constructor(spec: SpawnSpec, transport: SpawnTransport | undefined, private readonly versioned: boolean,
    private readonly handlers: Handlers, readonly requestTimeoutMs = 30_000) {
    const child = this.child = spawnProcessGroup(spec, transport)
    const failed = (reason?: unknown) => {
      if (!this.stopping) handlers.failed(this.stderr || reason)
    }
    child.on("error", failed)
    // An orphaned descendant may keep both pipes open after its leader exits.
    child.once("exit", () => failed())
    child.stdin.on("error", failed)
    child.stderr.setEncoding("utf8").on("data", (text: string) => {
      this.stderr = (this.stderr + text).slice(-64 * 1024)
    }).on("error", failed)
    this.lines = createInterface({ input: child.stdout, crlfDelay: Infinity })
    this.lines.on("error", failed).once("close", () => failed())
    this.lines.on("line", line => {
      if (this.stopping || !line.trim()) return
      try {
        this.receive(JSON.parse(line))
      } catch {
        handlers.failed(failure("protocol_error"))
      }
    })
  }

  get pid() { return this.child.pid }

  private write(message: Params): void {
    if (this.stopping) throw failure("process_failed")
    // Codex omits the JSON-RPC version header on stdio. ACP v1 requires it.
    const frame = this.versioned ? { jsonrpc: "2.0", ...message } : message
    this.child.stdin.write(JSON.stringify(frame) + "\n")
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
    if (!isObject(frame) || ((this.versioned || "jsonrpc" in frame) && frame.jsonrpc !== "2.0")) {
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

  close(): Promise<void> {
    if (this.stopping) return this.stopping
    this.stopping = stopProcessGroup(this.child)
    for (const pending of this.pending.values()) {
      clearTimeout(pending.timer)
      pending.reject(failure("process_failed"))
    }
    this.pending.clear()
    this.lines.close()
    this.child.stdin.destroy()
    this.child.stdout.destroy()
    this.child.stderr.destroy()
    return this.stopping
  }
}
