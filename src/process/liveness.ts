import { execFileSync } from "node:child_process"
import { readFileSync } from "node:fs"

export function validPid(pid: number): boolean {
  return Number.isInteger(pid) && pid > 1 && pid <= 0x7fffffff
}

export function processExists(pid: number): boolean | undefined {
  try {
    return process.kill(pid, 0)
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ESRCH" ? false : undefined
  }
}

// A false result is positive evidence of death. Inspection failures must preserve uncertainty.
function startFingerprint(pid: number): string | false | undefined {
  if (!validPid(pid)) return undefined
  if (processExists(pid) === false) return false
  try {
    if (process.platform === "linux") {
      const stat = readFileSync(`/proc/${pid}/stat`, "utf8")
      // comm can contain spaces and closing parentheses. Field 22 is starttime, relative to boot.
      const end = stat.lastIndexOf(")")
      if (end < 0) return undefined
      const fields = stat.slice(end + 1).trim().split(/\s+/)
      if (fields[0] === "Z" || fields[0] === "X") return false
      const ticks = fields[19]
      if (!ticks || !/^\d+$/.test(ticks)) return undefined
      const boot = readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim()
      return boot ? `linux:${boot}:${ticks}` : undefined
    }
    if (process.platform === "darwin") {
      const line = execFileSync("/bin/ps", ["-p", String(pid), "-o", "stat=,lstart="], {
        encoding: "utf8",
        timeout: 1000,
        stdio: ["ignore", "pipe", "ignore"],
        env: { LC_ALL: "C", TZ: "UTC" },
      }).trim()
      const match = /^(\S+)\s+(.+)$/.exec(line)
      if (!match) return undefined
      if (match[1]!.startsWith("Z")) return false
      // BSD ps only exposes second precision. Never compare timestamps from different locales.
      return `darwin-utc:${match[2]}`
    }
  } catch {
    if (processExists(pid) === false) return false
  }
  return undefined
}

export function captureProcessStartTime(pid: number): string | undefined {
  const token = startFingerprint(pid)
  return token || undefined
}

/** True only for a matching live process, false for a dead/reused PID, undefined when unverifiable. */
export function probeProcessAlive(pid: number, startedAt: string): boolean | undefined {
  if (!startedAt) return undefined
  const token = startFingerprint(pid)
  return token === undefined ? undefined : token === startedAt
}
