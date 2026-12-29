import { createInterface } from "node:readline"
import { spawnProcessGroup, stopProcessGroup, type SpawnSpec, type SpawnTransport } from "../process/index.js"

interface RunOptions {
  transport?: SpawnTransport | undefined
  signal?: AbortSignal
  timeoutMs?: number | undefined
  stdin?: string | undefined
  started?(pid: number): void
  line(line: string): void
}

export interface CliExit {
  exitCode: number | null
  stderr: string
  stopped: boolean
}

export async function runCli(spec: SpawnSpec, options: RunOptions): Promise<CliExit> {
  const child = spawnProcessGroup(spec, options.transport)
  let stderr = ""
  let failed = false
  let stopping: Promise<void> | undefined
  let rejectStop: (error: unknown) => void
  const closed = new Promise<number | null>((resolve, reject) => {
    rejectStop = reject
    child.once("close", resolve)
    child.on("error", error => {
      failed = true
      stderr = error.message
    })
  })
  function stop() {
    stopping ??= stopProcessGroup(child).catch(rejectStop)
  }

  // Drain both pipes through close. A reaped leader may leave a descendant holding stdout.
  const lines = createInterface({ input: child.stdout, crlfDelay: Infinity })
  lines.on("line", line => {
    if (stopping) return
    try {
      options.line(line)
    } catch {
      stop()
    }
  })
  lines.on("error", stop)
  child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
    stderr = (stderr + chunk).slice(-64 * 1024)
  }).on("error", stop)
  child.stdin.on("error", () => { failed = true })
  const timer = options.timeoutMs === undefined ? undefined : setTimeout(stop, options.timeoutMs)
  options.signal?.addEventListener("abort", stop, { once: true })
  try {
    if (child.pid !== undefined) options.started?.(child.pid)
    if (options.signal?.aborted) stop()
    child.stdin.end(options.stdin)
    const code = await closed
    await stopping
    return { exitCode: failed ? null : code, stderr, stopped: !!stopping }
  } finally {
    clearTimeout(timer)
    options.signal?.removeEventListener("abort", stop)
    lines.close()
  }
}
