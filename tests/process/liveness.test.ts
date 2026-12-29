import { execFileSync } from "node:child_process"
import { readFileSync } from "node:fs"
import { afterEach, describe, expect, it, vi } from "vitest"
import { captureProcessStartTime, probeProcessAlive } from "../../src/process/index.js"

vi.mock("node:child_process", { spy: true })
vi.mock("node:fs", { spy: true })

function platform(value: string) {
  const kill = vi.fn(() => true)
  vi.stubGlobal("process", Object.create(process, { platform: { value }, kill: { value: kill } }))
  return kill
}

afterEach(() => {
  vi.unstubAllGlobals()
  vi.resetAllMocks()
})

describe("PID identity", () => {
  it("compares live OS fingerprints when inspection is available and never trusts an arbitrary timestamp", () => {
    const startedAt = captureProcessStartTime(process.pid)
    if (startedAt) {
      expect(probeProcessAlive(process.pid, startedAt)).toBe(true)
      expect(probeProcessAlive(process.pid, "stale")).toBe(false)
    } else {
      expect(probeProcessAlive(process.pid, "stale")).toBeUndefined()
    }
    expect(probeProcessAlive(process.pid, "")).toBeUndefined()
  })

  it("never sends a signal for invalid, reserved or overflowing PIDs", () => {
    const kill = platform("linux")
    for (const pid of [-5, 0, 1, 2.2, NaN, Infinity, 2 ** 32 + 2]) {
      expect(captureProcessStartTime(pid)).toBeUndefined()
      expect(probeProcessAlive(pid, "x")).toBeUndefined()
    }
    expect(kill).not.toHaveBeenCalled()
  })

  it("distinguishes exit from inaccessible metadata, even if the process disappears mid-probe", () => {
    const kill = platform("darwin")
    const denied = () => { throw Object.assign(new Error("denied"), { code: "EPERM" }) }
    const missing = () => { throw Object.assign(new Error("gone"), { code: "ESRCH" }) }
    vi.mocked(execFileSync).mockImplementation(denied)
    kill.mockImplementationOnce(missing)
    expect(probeProcessAlive(123, "x")).toBe(false)
    kill.mockImplementationOnce(denied)
    expect(probeProcessAlive(123, "x")).toBeUndefined()
    kill.mockReturnValueOnce(true).mockImplementationOnce(missing)
    expect(probeProcessAlive(123, "x")).toBe(false)
  })

  it("parses Linux comm safely and detects reused PIDs across boots and start ticks", () => {
    platform("linux")
    const stat = (state: string) => `123 (name ) with spaces) ${state} ${"0 ".repeat(18)}9876 20`
    vi.mocked(readFileSync).mockImplementation(path => String(path).endsWith("boot_id") ? "boot-a\n" : stat("S"))
    expect(captureProcessStartTime(123)).toBe("linux:boot-a:9876")
    expect(probeProcessAlive(123, "linux:boot-a:9876")).toBe(true)
    expect(probeProcessAlive(123, "linux:boot-a:9875")).toBe(false)
    expect(probeProcessAlive(123, "linux:boot-b:9876")).toBe(false)
    vi.mocked(readFileSync).mockReturnValueOnce(stat("Z")).mockReturnValueOnce("truncated")
    expect(probeProcessAlive(123, "linux:boot-a:9876")).toBe(false)
    expect(probeProcessAlive(123, "linux:boot-a:9876")).toBeUndefined()
  })

  it("pins macOS ps to UTC and handles reused and zombie processes", () => {
    platform("darwin")
    const time = "Mon Jan  1 12:00:00 2024"
    vi.mocked(execFileSync).mockReturnValue(` S+  ${time}\n`)
    expect(captureProcessStartTime(123)).toBe(`darwin-utc:${time}`)
    expect(execFileSync).toHaveBeenCalledWith("/bin/ps", ["-p", "123", "-o", "stat=,lstart="],
      expect.objectContaining({ env: { LC_ALL: "C", TZ: "UTC" }, timeout: 1000 }))
    expect(probeProcessAlive(123, `darwin-utc:${time}`)).toBe(true)
    expect(probeProcessAlive(123, "darwin-utc:other")).toBe(false)
    vi.mocked(execFileSync).mockReturnValueOnce(`Z ${time}`)
    expect(probeProcessAlive(123, `darwin-utc:${time}`)).toBe(false)
  })

  it("does not infer identity from a successful signal-zero probe alone", () => {
    platform("win32")
    expect(probeProcessAlive(123, "saved")).toBeUndefined()
  })
})
