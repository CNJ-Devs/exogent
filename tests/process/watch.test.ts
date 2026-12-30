import { EventEmitter, getEventListeners } from "node:events"
import { mkdtempSync, mkdirSync, renameSync, rmSync, watch, writeFileSync, type FSWatcher } from "node:fs"
import { writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { watchStateFile } from "../../src/process/index.js"

vi.mock("node:fs", { spy: true })

let dir: string
let file: string
let controller: AbortController

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "exogent-state-"))
  file = join(dir, "state")
  controller = new AbortController()
})

afterEach(() => {
  controller.abort()
  vi.useRealTimers()
  vi.restoreAllMocks()
  vi.resetAllMocks()
  rmSync(dir, { force: true, recursive: true })
})

describe("state change waiter", () => {
  it("observes a concurrent update between registering the watch and the initial read", async () => {
    const close = vi.fn()
    vi.mocked(watch).mockImplementationOnce(() => {
      writeFileSync(file, "ready")
      return Object.assign(new EventEmitter(), { close }) as unknown as FSWatcher
    })
    const { signal } = controller
    expect(await watchStateFile(file, s => s === "ready", { signal })).toBe(true)
    expect(close).toHaveBeenCalledOnce()
    expect(getEventListeners(signal, "abort")).toEqual([])
  })

  it("receives a real atomic replacement without any timer firing", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval"] })
    writeFileSync(file, "pending")
    const { signal } = controller
    const ready = watchStateFile(file, data => data === "ready", { signal })
    expect(vi.getTimerCount()).toBe(1)
    const next = join(dir, "next")
    const directory = vi.mocked(watch).mock.results[0]!
    if (process.platform === "darwin" && directory.type === "return") {
      // FSEvents subscribes asynchronously. Exercise only the staging file until this watch
      // delivers an event or its error handler switches to the native file watch.
      const handle = directory.value as FSWatcher
      let armed = false
      const onArmed = () => { armed = true }
      handle.once("change", onArmed)
      handle.once("error", onArmed)
      while (!armed) await writeFile(next, "pending", { signal })
    }
    // Yield to native I/O after registration so a newly installed file watch is active too.
    await writeFile(next, "ready", { signal })
    expect(vi.getTimerCount()).toBe(1)
    const active = vi.mocked(watch).mock.results.at(-1)!.value as FSWatcher
    const change = vi.fn()
    active.on("change", change)
    renameSync(next, file)
    expect(await ready).toBe(true)
    expect(change).toHaveBeenCalled()
    expect(vi.getTimerCount()).toBe(0)
  })

  it("waits for file creation, ignoring unrelated names and handling a missing filename", async () => {
    const watcher = Object.assign(new EventEmitter(), { close: vi.fn() })
    vi.mocked(watch).mockImplementationOnce((_, listener) => {
      if (typeof listener === "function") watcher.on("change", listener)
      return watcher as unknown as FSWatcher
    })
    const matches = vi.fn((value?: string) => value === "ok")
    const result = watchStateFile(file, matches)
    expect(matches).toHaveBeenCalledWith(undefined)
    writeFileSync(file, "ok")
    watcher.emit("change", "rename", "other")
    expect(matches).toHaveBeenCalledOnce()
    watcher.emit("change", "rename", null)
    expect(await result).toBe(true)
    expect(watcher.close).toHaveBeenCalledOnce()
    watcher.emit("change", "change", "state")
    expect(matches).toHaveBeenCalledTimes(2)
  })

  it("never polls and does a final read if registration fails", async () => {
    vi.useFakeTimers()
    const nested = join(dir, "missing", "state")
    const matches = vi.fn((s?: string) => s === "written")
    const result = watchStateFile(nested, matches, { timeoutMs: 5000 })
    mkdirSync(join(dir, "missing"))
    writeFileSync(nested, "written")
    await vi.advanceTimersByTimeAsync(4999)
    expect(matches).toHaveBeenCalledOnce()
    await vi.advanceTimersByTimeAsync(1)
    expect(await result).toBe(true)
    expect(matches).toHaveBeenCalledTimes(2)
    expect(vi.getTimerCount()).toBe(0)
  })

  it("closes a failed watcher and falls back to the deadline", async () => {
    vi.useFakeTimers()
    const watcher = Object.assign(new EventEmitter(), { close: vi.fn() })
    vi.mocked(watch).mockReturnValueOnce(watcher as unknown as FSWatcher)
    const result = watchStateFile(file, () => false, { timeoutMs: 250, signal: controller.signal })
    watcher.emit("error", new Error("unavailable"))
    expect(watcher.close).toHaveBeenCalledOnce()
    await vi.advanceTimersByTimeAsync(250)
    expect(await result).toBe(false)
    expect(watcher.close).toHaveBeenCalledOnce()
    expect(getEventListeners(controller.signal, "abort")).toEqual([])
    expect(vi.getTimerCount()).toBe(0)
  })

  it("re-arms a file-only watch after the inode is replaced", async () => {
    const direct = Object.assign(new EventEmitter(), { close: vi.fn() })
    const replacement = Object.assign(new EventEmitter(), { close: vi.fn() })
    vi.mocked(watch).mockImplementationOnce(() => { throw new Error("no directory events") })
    for (const handle of [direct, replacement]) {
      vi.mocked(watch).mockImplementationOnce((path, listener) => {
        expect(path).toBe(file)
        if (typeof listener === "function") handle.on("change", listener)
        return handle as unknown as FSWatcher
      })
    }
    writeFileSync(file, "pending")
    const waiting = watchStateFile(file, s => s === "ready", { signal: controller.signal })
    direct.emit("change", "rename", "state")
    expect(direct.close).toHaveBeenCalledOnce()
    writeFileSync(file, "ready")
    replacement.emit("change", "change", "state")
    expect(await waiting).toBe(true)
    expect(replacement.close).toHaveBeenCalledOnce()
  })

  it("disposes on abort, preserving the reason even before registration", async () => {
    vi.useFakeTimers()
    const { signal } = controller
    const pending = watchStateFile(file, () => false, { signal })
    const watcher = vi.mocked(watch).mock.results[0]!.value as FSWatcher
    const close = vi.spyOn(watcher, "close")
    const reason = new Error("cancelled")
    controller.abort(reason)
    await expect(pending).rejects.toBe(reason)
    await expect(watchStateFile(file, () => true, { signal })).rejects.toBe(reason)
    expect(watch).toHaveBeenCalledOnce()
    expect(close).toHaveBeenCalledOnce()
    expect(getEventListeners(signal, "abort")).toEqual([])
    expect(vi.getTimerCount()).toBe(0)
  })

  it("propagates reader and predicate errors without retaining resources", async () => {
    vi.useFakeTimers()
    const { signal } = controller
    const reason = new Error("invalid state")
    await expect(watchStateFile(file, () => { throw reason }, { signal })).rejects.toBe(reason)
    await expect(watchStateFile(dir, () => true, { signal })).rejects.toMatchObject({ code: "EISDIR" })
    expect(getEventListeners(signal, "abort")).toEqual([])
    expect(vi.getTimerCount()).toBe(0)
  })

  it("rejects invalid deadlines and times out with a final snapshot", async () => {
    for (const timeoutMs of [-1, Infinity, NaN, 2 ** 31]) {
      await expect(watchStateFile(file, () => true, { timeoutMs })).rejects.toThrow(RangeError)
    }
    const matches = vi.fn(() => false)
    expect(await watchStateFile(join(dir, "missing", "file"), matches, { timeoutMs: 10 })).toBe(false)
    expect(matches).toHaveBeenCalledTimes(2)
  })
})
