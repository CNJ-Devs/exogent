import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process"
import { setTimeout as delay } from "node:timers/promises"
import { processExists, validPid } from "./liveness.js"

export interface SpawnSpec {
  command: string
  args?: readonly string[]
  cwd: string
  /** Apply envOverrides to an empty environment instead of inheriting the host. */
  clearEnv?: boolean
  /** Undefined removes an inherited variable. */
  envOverrides?: Readonly<Record<string, string | undefined>>
}

export type SpawnTransport = (
  spec: SpawnSpec,
  launch: (wrapped: SpawnSpec) => ChildProcessWithoutNullStreams,
) => ChildProcessWithoutNullStreams

function launch(spec: SpawnSpec): ChildProcessWithoutNullStreams {
  // Node copies NODE_V8_COVERAGE even into a replacement environment unless it has an own entry.
  const inherited = spec.clearEnv ? { NODE_V8_COVERAGE: undefined } : process.env
  // Windows spawn de-duplicates environment keys in lexical order, which can discard an override.
  const env = process.platform === "win32"
    ? Object.fromEntries([...Object.entries(inherited), ...Object.entries(spec.envOverrides ?? {})]
      .map(([name, value]) => [name.toUpperCase(), value]))
    : { ...inherited, ...spec.envOverrides }
  if (spec.clearEnv) Object.setPrototypeOf(env, null)
  return spawn(spec.command, spec.args ?? [], {
    cwd: spec.cwd,
    env,
    detached: true,
    windowsHide: true,
    shell: false,
    stdio: "pipe",
  })
}

interface Group {
  pid: number | undefined
  stopping?: Promise<void>
}

const owned = new WeakMap<ChildProcessWithoutNullStreams, Group>()

/** A custom transport must return its own isolated group leader. The caller owns the three pipes. */
export function spawnProcessGroup(spec: SpawnSpec, transport?: SpawnTransport): ChildProcessWithoutNullStreams {
  // Wrappers that reconstruct the spec may only know about command, args, cwd and envOverrides.
  const start = spec.clearEnv ? (wrapped: SpawnSpec) => launch({ ...wrapped, clearEnv: true }) : launch
  const child = transport ? transport(spec, start) : launch(spec)
  owned.set(child, { pid: child.pid })
  return child
}

function exited(child: ChildProcessWithoutNullStreams): boolean {
  return child.exitCode !== null || child.signalCode !== null
}

function signalGroup(child: ChildProcessWithoutNullStreams, pid: number, signal: NodeJS.Signals | 0): boolean {
  if (process.platform === "win32") {
    if (exited(child)) return false
    return signal === 0 || child.kill(signal)
  }
  // A reaped leader may leave descendants behind. If its PID is occupied again, never signal it.
  if (exited(child)) {
    const occupied = processExists(pid)
    if (occupied === undefined) throw new Error("Cannot verify vacated leader PID")
    if (occupied) return false
  }
  try {
    return process.kill(-pid, signal)
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (code === "ESRCH") return false
    if (code === "EPERM" && signal === 0) return true
    throw error
  }
}

async function send(child: ChildProcessWithoutNullStreams, pid: number, signal: NodeJS.Signals): Promise<boolean> {
  try {
    return signalGroup(child, pid, signal)
  } catch (error) {
    // Darwin can briefly report EPERM for a group whose last member is being reaped.
    if (process.platform !== "darwin" || (error as NodeJS.ErrnoException).code !== "EPERM") throw error
    await delay(25)
    return signalGroup(child, pid, signal)
  }
}

function waitForExit(child: ChildProcessWithoutNullStreams, pid: number, ms: number): Promise<boolean> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => finish(false), ms)
    function finish(gone: boolean) {
      clearTimeout(timer)
      child.off("exit", onExit)
      resolve(gone)
    }
    function onExit() {
      try {
        // The leader's exit does not end the grace period of its surviving children.
        if (!signalGroup(child, pid, 0)) finish(true)
      } catch (error) {
        clearTimeout(timer)
        child.off("exit", onExit)
        reject(error)
      }
    }
    if (exited(child)) onExit()
    else child.once("exit", onExit)
  })
}

async function terminate(child: ChildProcessWithoutNullStreams, pid: number, graceMs: number): Promise<void> {
  if (!await send(child, pid, "SIGTERM")) return
  if (await waitForExit(child, pid, graceMs)) return
  if (await send(child, pid, "SIGKILL") && !exited(child)) {
    await waitForExit(child, pid, 1000)
    if (!exited(child)) throw new Error("Process did not exit after SIGKILL")
  }
}

/** POSIX signals the whole group. Windows supports direct child termination only. */
export async function stopProcessGroup(child: ChildProcessWithoutNullStreams, graceMs = 1500): Promise<void> {
  if (!Number.isInteger(graceMs) || graceMs < 0 || graceMs > 0x7fffffff) throw new RangeError("Invalid graceMs")
  const group = owned.get(child)
  if (!group) throw new TypeError("Expected a child from spawnProcessGroup")
  if (group.pid === undefined) return // Spawn failed before the OS assigned a PID.
  if (!validPid(group.pid) || group.pid === process.pid) throw new RangeError("Unsafe process group")
  group.stopping ??= terminate(child, group.pid, graceMs).catch(error => {
    delete group.stopping
    throw error
  })
  return group.stopping
}
