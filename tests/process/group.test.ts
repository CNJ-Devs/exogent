import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process"
import { once } from "node:events"
import { afterEach, describe, expect, it, vi } from "vitest"
import { spawnProcessGroup, stopProcessGroup, type SpawnSpec } from "../../src/process/index.js"

const children = new Set<ChildProcessWithoutNullStreams>()
const script = (code: string): SpawnSpec => ({ command: process.execPath, args: ["-e", code], cwd: process.cwd() })
const running = 'process.stdout.write("ready"); setTimeout(() => process.exit(2), 8000)'

afterEach(async () => {
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  await Promise.all([...children].map(child => stopProcessGroup(child, 0)))
  children.clear()
})

async function ready(code: string) {
  const child = spawnProcessGroup(script(code))
  children.add(child)
  const [chunk] = await once(child.stdout, "data")
  expect(String(chunk)).toBe("ready")
  return child
}

describe("isolated process groups", () => {
  it("passes an argument vector, environment overrides, cwd and stdin through a caller wrapper", async () => {
    const spec = script('process.stdin.once("data", value => process.stdout.write(JSON.stringify([process.argv[1],process.env.EXAMPLE,process.env.HOME,process.cwd(),String(value)])))')
    const child = spawnProcessGroup({ ...spec, args: [...spec.args!, "$(literal) & spaced"] }, (input, launch) => {
      expect(input.command).toBe(process.execPath)
      return launch({ ...input, envOverrides: { EXAMPLE: "wrapped", HOME: undefined } })
    })
    children.add(child)
    const output = once(child.stdout, "data")
    const closed = once(child, "close")
    child.stdin.end("input")
    expect(JSON.parse(String((await output)[0]))).toEqual(["$(literal) & spaced", "wrapped", null, process.cwd(), "input"])
    expect((await closed)[0]).toBe(0)
    await stopProcessGroup(child)
  })

  it("reports launch errors without attempting to signal an absent PID", async () => {
    const child = spawnProcessGroup({ command: "missing-exogent-test-executable", cwd: process.cwd() })
    const [error] = await once(child, "error")
    expect(error.code).toBe("ENOENT")
    expect(child.pid).toBeUndefined()
    await expect(stopProcessGroup(child)).resolves.toBeUndefined()
  })

  it("coalesces concurrent stops and releases exit listeners", async () => {
    const child = await ready(running)
    const before = child.listenerCount("exit")
    const close = once(child, "close")
    await Promise.all([stopProcessGroup(child, 250), stopProcessGroup(child, 250)])
    await close
    expect(child.listenerCount("exit")).toBe(before)
    if (process.platform !== "win32") expect(child.signalCode).toBe("SIGTERM")
    await expect(stopProcessGroup(child)).resolves.toBeUndefined()
  })

  it("rejects invalid timeouts and refuses to signal a child it does not own", async () => {
    const child = await ready(running)
    for (const ms of [-1, 0.1, NaN, Infinity, 2 ** 31]) {
      await expect(stopProcessGroup(child, ms)).rejects.toThrow(RangeError)
    }
    const outside = spawn(process.execPath, ["-e", "process.exit(0)"])
    const closed = once(outside, "close")
    await expect(stopProcessGroup(outside)).rejects.toThrow("spawnProcessGroup")
    await closed
    expect(child.exitCode).toBeNull()
  })

  if (process.platform !== "win32") {
    it("escalates only after TERM has been delivered to an uncooperative leader", async () => {
      const child = await ready('process.on("SIGTERM", () => process.stdout.write("term"));' + running)
      const notified = once(child.stdout, "data")
      const closed = once(child, "close")
      const stop = stopProcessGroup(child, 150)
      expect(String((await notified)[0])).toBe("term")
      await stop
      expect(await closed).toEqual([null, "SIGKILL"])
    })

    it("kills a surviving descendant even when the group leader exits on TERM", async () => {
      const grandchild = 'process.on("SIGTERM", () => process.stdout.write("term"));' + running
      const child = await ready(`
        const { spawn } = require("node:child_process")
        spawn(process.execPath, ["-e", ${JSON.stringify(grandchild)}], { stdio: ["ignore", "inherit", "inherit"] })
      `)
      const term = once(child.stdout, "data")
      const closed = once(child, "close")
      const stop = stopProcessGroup(child, 200)
      expect(String((await term)[0])).toBe("term")
      await stop
      // The inherited pipe stays open until the descendant exits.
      expect(await closed).toEqual([null, "SIGTERM"])
    })

    it("can stop an orphaned group after the leader has already exited", async () => {
      const child = spawnProcessGroup(script(`
        const { spawn } = require("node:child_process")
        const sub = spawn(process.execPath, ["-e", ${JSON.stringify(running)}], { stdio: ["ignore", "inherit", "inherit"] })
        sub.unref()
      `))
      children.add(child)
      const closed = once(child, "close")
      await Promise.all([once(child, "exit"), once(child.stdout, "data")])
      expect(child.exitCode).toBe(0)
      await stopProcessGroup(child, 50)
      expect(await closed).toEqual([0, null])
    })
  }

  it("uses child termination on Windows without issuing negative PID signals", async () => {
    const child = await ready(running)
    const kill = vi.fn()
    vi.stubGlobal("process", Object.create(process, { platform: { value: "win32" }, kill: { value: kill } }))
    const direct = vi.spyOn(child, "kill")
    await stopProcessGroup(child, 250)
    expect(direct).toHaveBeenCalledWith("SIGTERM")
    expect(kill).not.toHaveBeenCalled()
  })

  it("applies Windows environment replacements and removals regardless of inherited case", async () => {
    const env = { ...process.env, EXAMPLE: "inherited", REMOVE_ME: "old" }
    vi.stubGlobal("process", Object.create(process, { platform: { value: "win32" }, env: { value: env } }))
    const child = spawnProcessGroup({
      ...script("process.stdout.write(JSON.stringify([process.env.EXAMPLE, process.env.REMOVE_ME]))"),
      envOverrides: { Example: "chosen", Remove_Me: undefined },
    })
    vi.unstubAllGlobals()
    children.add(child)
    const closed = once(child, "close")
    const [output] = await once(child.stdout, "data")
    expect(JSON.parse(String(output))).toEqual(["chosen", null])
    expect((await closed)[0]).toBe(0)
  })
})
