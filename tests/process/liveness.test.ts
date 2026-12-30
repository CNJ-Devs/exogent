import { execFileSync } from "node:child_process"
import { readFileSync } from "node:fs"
import { afterEach, describe, expect, it, vi } from "vitest"
import {
  captureProcessStartTime, compareProcessStartFingerprints, inspectProcessLiveness,
  parseProcessStartFingerprint, probeProcessAlive,
} from "../../src/process/index.js"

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

const utc = "Mon Jan  1 12:00:00 2024"
const darwin = `darwin-utc:${utc}`
const linux = "linux:boot-a:9876"

function errno(code: string): never {
  throw Object.assign(new Error(code), { code })
}

function linuxStat(state: string) {
  return `123 (name ) with spaces) ${state} ${"0 ".repeat(18)}9876 20`
}

describe("start fingerprints", () => {
  it("keeps ps formatting and Linux ticks lossless", () => {
    expect(parseProcessStartFingerprint(darwin)).toEqual({ platform: "darwin", utc })
    expect(parseProcessStartFingerprint("linux:boot-a:9007199254740993")).toEqual({
      platform: "linux", bootId: "boot-a", ticks: "9007199254740993",
    })
    expect(compareProcessStartFingerprints("linux:a:9007199254740992", "linux:a:9007199254740993")).toBe(false)
    expect(compareProcessStartFingerprints(linux, "linux:boot-a:009876")).toBe(true)
    expect(compareProcessStartFingerprints(linux, "009876")).toBeUndefined()
    expect(compareProcessStartFingerprints(darwin, darwin)).toBe(true)
    expect(compareProcessStartFingerprints(darwin, darwin.replace("12:", "13:"))).toBe(false)
    expect(compareProcessStartFingerprints(linux, darwin)).toBeUndefined()
  })

  it("can disprove a legacy identity but cannot establish the boot from ticks alone", () => {
    for (const saved of ["9876", "linux:9876"]) {
      expect(parseProcessStartFingerprint(saved)).toEqual({ platform: "linux", ticks: "9876" })
      expect(compareProcessStartFingerprints(saved, linux)).toBeUndefined()
      expect(compareProcessStartFingerprints(linux, saved)).toBeUndefined()
      expect(compareProcessStartFingerprints(saved, "linux:boot-a:9875")).toBe(false)
      expect(compareProcessStartFingerprints(saved, saved)).toBeUndefined()
    }
  })

  it("preserves uncertainty for malformed fingerprints, even if identical", () => {
    for (const token of [
      "", "stale", "darwin-utc:", "darwin-utc:other", "darwin-utc:Wed Feb 31 12:00:00 2024",
      "linux::1", "linux:boot:", "linux:a:b:1", "-123", "linux:1.5", "linux:boot: 1", "linux:boot:1x",
    ]) {
      expect(parseProcessStartFingerprint(token)).toBeUndefined()
      expect(compareProcessStartFingerprints(token, token)).toBeUndefined()
    }
  })
})

describe.each(["linux", "darwin"])("%s liveness evidence", os => {
  const saved = os === "linux" ? linux : darwin
  const stale = os === "linux" ? "linux:boot-b:9876" : darwin.replace("12:", "13:")

  function observe(state: string) {
    vi.mocked(readFileSync).mockImplementation(path => String(path).endsWith("boot_id") ? "boot-a\n" : linuxStat(state))
    vi.mocked(execFileSync).mockReturnValue(` ${state}+  ${utc}\n`)
  }

  it("reports a matching identity, a different process and an unverifiable saved token", () => {
    const kill = platform(os)
    observe("S")
    expect(inspectProcessLiveness(123, saved)).toEqual({ status: "alive", observedStartedAt: saved })
    expect(inspectProcessLiveness(123, stale)).toEqual({ status: "reused_pid", observedStartedAt: saved })
    expect(inspectProcessLiveness(123, "stale")).toEqual({ status: "unknown", observedStartedAt: saved })
    expect(probeProcessAlive(123, "stale")).toBe(false)
    kill.mockImplementation(() => errno("EPERM"))
    expect(inspectProcessLiveness(123, saved)).toEqual({ status: "alive", observedStartedAt: saved })
    expect(probeProcessAlive(123, saved)).toBe(true)
    expect(captureProcessStartTime(123)).toBe(saved)
  })

  it("separates zombies from exits and avoids capturing dead identities", () => {
    const kill = platform(os)
    observe("Z")
    expect(inspectProcessLiveness(123, saved)).toEqual({ status: "zombie" })
    expect(captureProcessStartTime(123)).toBeUndefined()
    expect(probeProcessAlive(123, saved)).toBe(false)
    kill.mockImplementation(() => errno("ESRCH"))
    expect(inspectProcessLiveness(123, saved)).toEqual({ status: "exited" })
    expect(captureProcessStartTime(123)).toBeUndefined()
    expect(probeProcessAlive(123, saved)).toBe(false)
  })

  it("separates denied and unavailable metadata, and rechecks for exit after a failed read", () => {
    const kill = platform(os)
    for (const code of ["EACCES", "EPERM", "ENOENT", "ETIMEDOUT"]) {
      vi.mocked(readFileSync).mockImplementation(() => errno(code))
      vi.mocked(execFileSync).mockImplementation(() => errno(code))
      const status = code === "EACCES" || code === "EPERM" ? "permission_denied" : "unknown"
      expect(inspectProcessLiveness(123, saved)).toEqual({ status })
      expect(captureProcessStartTime(123)).toBeUndefined()
      expect(probeProcessAlive(123, saved)).toBeUndefined()
      kill.mockReturnValueOnce(true).mockImplementationOnce(() => errno("ESRCH"))
      expect(inspectProcessLiveness(123, saved)).toEqual({ status: "exited" })
    }
    kill.mockImplementationOnce(() => errno("EPERM"))
    expect(inspectProcessLiveness(123, saved)).toEqual({ status: "permission_denied" })
  })

  it("does not infer liveness from missing or malformed OS output", () => {
    platform(os)
    vi.mocked(readFileSync).mockReturnValue("truncated")
    vi.mocked(execFileSync).mockReturnValue("truncated")
    expect(inspectProcessLiveness(123, saved)).toEqual({ status: "unknown" })
    vi.mocked(readFileSync).mockReturnValueOnce(linuxStat("S")).mockReturnValueOnce("bad boot")
    vi.mocked(execFileSync).mockReturnValue("S+ invalid")
    expect(inspectProcessLiveness(123, saved)).toEqual({ status: "unknown" })
  })
})

describe("PID identity", () => {
  it("compares live OS fingerprints when inspection is available and never trusts an arbitrary timestamp", () => {
    const startedAt = captureProcessStartTime(process.pid)
    if (startedAt) {
      expect(inspectProcessLiveness(process.pid, startedAt)).toEqual({ status: "alive", observedStartedAt: startedAt })
      expect(probeProcessAlive(process.pid, startedAt)).toBe(true)
      expect(probeProcessAlive(process.pid, "stale")).toBe(false)
    } else {
      expect(["permission_denied", "unknown"]).toContain(inspectProcessLiveness(process.pid, "stale").status)
      expect(probeProcessAlive(process.pid, "stale")).toBeUndefined()
    }
    expect(probeProcessAlive(process.pid, "")).toBeUndefined()
  })

  it("never sends a signal for invalid, reserved or overflowing PIDs", () => {
    const kill = platform("linux")
    for (const pid of [-5, 0, 1, 2.2, NaN, Infinity, 2 ** 32 + 2]) {
      expect(inspectProcessLiveness(pid, "x")).toEqual({ status: "unknown" })
      expect(captureProcessStartTime(pid)).toBeUndefined()
      expect(probeProcessAlive(pid, "x")).toBeUndefined()
    }
    expect(inspectProcessLiveness(123, "")).toEqual({ status: "unknown" })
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
    vi.mocked(readFileSync).mockImplementation(path => String(path).endsWith("boot_id") ? "boot-a\n" : linuxStat("S"))
    expect(captureProcessStartTime(123)).toBe("linux:boot-a:9876")
    expect(probeProcessAlive(123, "linux:boot-a:9876")).toBe(true)
    expect(probeProcessAlive(123, "linux:boot-a:9875")).toBe(false)
    expect(probeProcessAlive(123, "linux:boot-b:9876")).toBe(false)
    expect(inspectProcessLiveness(123, "linux:boot-a:9875")).toEqual({ status: "reused_pid", observedStartedAt: linux })
    expect(inspectProcessLiveness(123, "linux:9876")).toEqual({ status: "unknown", observedStartedAt: linux })
    expect(inspectProcessLiveness(123, "9875")).toEqual({ status: "reused_pid", observedStartedAt: linux })
    expect(probeProcessAlive(123, "linux:9876")).toBe(false)
    vi.mocked(readFileSync).mockReturnValueOnce(linuxStat("X"))
    expect(inspectProcessLiveness(123, linux)).toEqual({ status: "exited" })
    vi.mocked(readFileSync).mockReturnValueOnce(linuxStat("Z")).mockReturnValueOnce("truncated")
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
    expect(inspectProcessLiveness(123, "saved")).toEqual({ status: "unknown" })
    expect(probeProcessAlive(123, "saved")).toBeUndefined()
  })
})
