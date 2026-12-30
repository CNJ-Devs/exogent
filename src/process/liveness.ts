import { execFileSync } from "node:child_process"
import { readFileSync } from "node:fs"

export type ProcessStartFingerprint =
  | { platform: "darwin"; utc: string }
  | { platform: "linux"; bootId?: string; ticks: string }

export function parseProcessStartFingerprint(value: string): ProcessStartFingerprint | undefined {
  const darwin = /^darwin-utc:(\w{3}) (\w{3}) ( [1-9]|[12]\d|3[01]) (\d\d:\d\d:\d\d) (\d{4})$/.exec(value)
  if (darwin) {
    // Round-trip a UTC date in the standard HTTP format so invalid ps dates cannot prove PID reuse.
    const [, weekday, month, day, time, year] = darwin
    const date = `${weekday}, ${day!.replace(" ", "0")} ${month} ${year} ${time} GMT`
    if (new Date(date).toUTCString() !== date) return undefined
    return { platform: "darwin", utc: value.slice("darwin-utc:".length) }
  }
  const linux = /^(?:linux:(?:([^:\s]+):)?)?(\d+)$/.exec(value)
  if (!linux) return undefined
  // Compare decimal counters without rounding through Number or treating padding as a new process.
  const ticks = linux[2]!.replace(/^0+(?=\d)/, "")
  return linux[1] ? { platform: "linux", bootId: linux[1], ticks } : { platform: "linux", ticks }
}

/** Equal legacy ticks cannot prove identity across reboots. Incomparable fingerprints return undefined. */
export function compareProcessStartFingerprints(saved: string, observed: string): boolean | undefined {
  const a = parseProcessStartFingerprint(saved)
  const b = parseProcessStartFingerprint(observed)
  if (a?.platform === "darwin" && b?.platform === "darwin") return a.utc === b.utc
  if (a?.platform !== "linux" || b?.platform !== "linux") return undefined
  if (a.ticks !== b.ticks) return false
  if (!a.bootId || !b.bootId) return undefined
  return a.bootId === b.bootId
}

type ProcessObservation =
  | { status: "alive"; observedStartedAt: string }
  | { status: "exited"; observedStartedAt?: never }
  | { status: "zombie"; observedStartedAt?: never }
  | { status: "permission_denied"; observedStartedAt?: never }
  | { status: "unknown"; observedStartedAt?: string }

export type ProcessLiveness = ProcessObservation | { status: "reused_pid"; observedStartedAt: string }

export function validPid(pid: number): boolean {
  return Number.isInteger(pid) && pid > 1 && pid <= 0x7fffffff
}

function permissionDenied(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException)?.code
  return code === "EPERM" || code === "EACCES"
}

function signalZero(pid: number): "present" | "exited" | "permission_denied" | "unknown" {
  try {
    return process.kill(pid, 0) ? "present" : "exited"
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === "ESRCH") return "exited"
    return permissionDenied(error) ? "permission_denied" : "unknown"
  }
}

export function processExists(pid: number): boolean | undefined {
  const status = signalZero(pid)
  return status === "present" ? true : status === "exited" ? false : undefined
}

function observeProcess(pid: number): ProcessObservation {
  if (!validPid(pid)) return { status: "unknown" }
  // Signal permission and metadata access are independent. A denied signal can still yield an identity.
  const initial = signalZero(pid)
  if (initial === "exited") return { status: "exited" }
  const unavailable: ProcessObservation = { status: initial === "permission_denied" ? initial : "unknown" }
  try {
    if (process.platform === "linux") {
      const stat = readFileSync(`/proc/${pid}/stat`, "utf8")
      // comm can contain spaces and closing parentheses. Field 22 is starttime, relative to boot.
      const end = stat.lastIndexOf(")")
      if (end < 0) return unavailable
      const fields = stat.slice(end + 1).trim().split(/\s+/)
      if (fields[0] === "Z") return { status: "zombie" }
      if (fields[0] === "X") return { status: "exited" }
      const ticks = fields[19]
      if (!ticks || !/^\d+$/.test(ticks)) return unavailable
      const boot = readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim()
      if (!boot) return unavailable
      return { status: "alive", observedStartedAt: `linux:${boot}:${ticks}` }
    }
    if (process.platform === "darwin") {
      const line = execFileSync("/bin/ps", ["-p", String(pid), "-o", "stat=,lstart="], {
        encoding: "utf8",
        timeout: 1000,
        stdio: ["ignore", "pipe", "ignore"],
        env: { LC_ALL: "C", TZ: "UTC" },
      }).trim()
      const match = /^(\S+)\s+(.+)$/.exec(line)
      if (!match) return unavailable
      if (match[1]!.startsWith("Z")) return { status: "zombie" }
      // BSD ps only exposes second precision. Never compare timestamps from different locales.
      return { status: "alive", observedStartedAt: `darwin-utc:${match[2]}` }
    }
  } catch (error) {
    // Missing metadata alone cannot prove exit, e.g. when /proc is unavailable.
    const after = signalZero(pid)
    if (after === "exited") return { status: "exited" }
    if (after === "permission_denied" || permissionDenied(error)) return { status: "permission_denied" }
  }
  return unavailable
}

export function inspectProcessLiveness(pid: number, startedAt: string): ProcessLiveness {
  if (!startedAt) return { status: "unknown" }
  const observation = observeProcess(pid)
  if (observation.status !== "alive") return observation
  const { observedStartedAt } = observation
  const match = compareProcessStartFingerprints(startedAt, observedStartedAt)
  if (match === undefined) {
    return parseProcessStartFingerprint(observedStartedAt) ? { status: "unknown", observedStartedAt } : { status: "unknown" }
  }
  return { status: match ? "alive" : "reused_pid", observedStartedAt }
}

export function captureProcessStartTime(pid: number): string | undefined {
  return observeProcess(pid).observedStartedAt
}

/** Retains exact string comparison for all nonempty saved tokens, including unrecognized formats. */
export function probeProcessAlive(pid: number, startedAt: string): boolean | undefined {
  if (!startedAt) return undefined
  const observation = observeProcess(pid)
  if (observation.status === "alive") return observation.observedStartedAt === startedAt
  if (observation.status === "exited" || observation.status === "zombie") return false
  return undefined
}
