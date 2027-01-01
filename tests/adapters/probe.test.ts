import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { delimiter, join } from "node:path"
import { afterEach, describe, expect, it, vi } from "vitest"
import {
  clearCliHelpCache, probeCliHelpAsync, probeCliHelpOutcomeAsync, probeCliHelpOutcomeSync,
  probeCliHelpSync, resolveExecutablePath, stripAnsi, stripZeroWidth,
} from "../../src/adapters/index.js"

const tempDirs: string[] = []

function makeTempDir(): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "exogent-probe-")))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  clearCliHelpCache()
  vi.restoreAllMocks()
  while (tempDirs.length) rmSync(tempDirs.pop()!, { recursive: true, force: true })
})

describe("provider-agnostic CLI help probe", () => {
  it("strips ANSI escape sequences and zero-width characters", () => {
    expect(stripAnsi("\x1b[32mOK\x1b[0m \x1b]8;;https://example.invalid\x07link\x1b]8;;\x07")).toBe("OK link")
    expect(stripZeroWidth("Grok 4.7 Fast\u200b\u200c\u200d\ufeff")).toBe("Grok 4.7 Fast")
  })

  it("resolves explicit paths, symlinks, and PATH lookups while ignoring non-executables", () => {
    const root = makeTempDir()
    const binA = join(root, "bin-a")
    const binB = join(root, "bin-b")
    mkdirSync(binA)
    mkdirSync(binB)

    const nonExec = join(binA, "tool")
    writeFileSync(nonExec, "#!/bin/sh\necho non-exec\n")
    if (process.platform !== "win32") chmodSync(nonExec, 0o644)

    const realTool = join(binB, "tool-real")
    writeFileSync(realTool, "#!/bin/sh\necho real\n")
    if (process.platform !== "win32") chmodSync(realTool, 0o755)
    const linkTool = join(binB, "tool")
    symlinkSync(realTool, linkTool)

    const env = { PATH: [binA, binB].join(delimiter) }
    if (process.platform !== "win32") {
      expect(resolveExecutablePath("tool", env)).toBe(realTool)
    }
    expect(resolveExecutablePath(linkTool, env)).toBe(realTool)
    expect(resolveExecutablePath("nonexistent-exogent-tool-xyz", env)).toBeUndefined()
    expect(resolveExecutablePath("", env)).toBeUndefined()
    expect(resolveExecutablePath("bad\0name", env)).toBeUndefined()
  })

  it("caches help output by binary, script mtime/size, commandArgs, and helpArgs", () => {
    const root = makeTempDir()
    const scriptA = join(root, "a.mjs")
    const scriptB = join(root, "b.mjs")
    const counterA = join(root, "count-a")
    const counterB = join(root, "count-b")

    const makeScript = (counterPath: string, message: string, exitCode = 0) => `
      import { appendFileSync } from "node:fs"
      appendFileSync(${JSON.stringify(counterPath)}, "x")
      process.stdout.write(${JSON.stringify(message)})
      process.stderr.write("\\x1b[33m" + process.argv.slice(2).join(" ") + "\\x1b[0m")
      process.exitCode = ${exitCode}
    `
    writeFileSync(scriptA, makeScript(counterA, "help-a-v1\n", 1))
    writeFileSync(scriptB, makeScript(counterB, "help-b-v1\n", 0))

    // First call probes scriptA (captures stderr even on non-zero exit and strips ANSI).
    const first = probeCliHelpSync(process.execPath, ["--help"], { commandArgs: [scriptA] })
    expect(first).toEqual({ commandPath: realpathSync(process.execPath), text: "help-a-v1\n\n--help" })

    // Second identical call hits the cache without re-running scriptA.
    const second = probeCliHelpSync(process.execPath, ["--help"], { commandArgs: [scriptA] })
    expect(second).toEqual(first)
    expect(readFileSync(counterA, "utf8")).toBe("x")

    // Distinct scriptB hosted by the same node binary gets its own cache entry.
    const otherScript = probeCliHelpSync(process.execPath, ["--help"], { commandArgs: [scriptB] })
    expect(otherScript?.text).toContain("help-b-v1")
    expect(readFileSync(counterB, "utf8")).toBe("x")

    // Distinct helpArgs gets its own cache entry.
    const subHelp = probeCliHelpSync(process.execPath, ["run", "--help"], { commandArgs: [scriptA] })
    expect(subHelp?.text).toContain("run --help")
    expect(readFileSync(counterA, "utf8")).toBe("xx")

    // Modifying scriptA (size + mtime) invalidates scriptA's cache entry.
    writeFileSync(scriptA, makeScript(counterA, "help-a-v2-longer-payload\n", 0))
    const future = new Date(Date.now() + 10_000)
    utimesSync(scriptA, future, future)
    const updated = probeCliHelpSync(process.execPath, ["--help"], { commandArgs: [scriptA] })
    expect(updated?.text).toContain("help-a-v2-longer-payload")
    expect(readFileSync(counterA, "utf8")).toBe("xxx")

    // clearCliHelpCache() forces a fresh probe even with unchanged files.
    clearCliHelpCache()
    const cleared = probeCliHelpSync(process.execPath, ["--help"], { commandArgs: [scriptB] })
    expect(cleared?.text).toContain("help-b-v1")
    expect(readFileSync(counterB, "utf8")).toBe("xx")
  })

  it("returns undefined gracefully for missing binaries and timed-out probes", () => {
    expect(probeCliHelpSync("missing-exogent-cli-for-probe-tests", ["--help"])).toBeUndefined()

    const root = makeTempDir()
    const slow = join(root, "slow.mjs")
    writeFileSync(slow, "setTimeout(() => process.stdout.write('late'), 5000)")
    expect(probeCliHelpSync(process.execPath, ["--help"], { commandArgs: [slow], timeoutMs: 80 })).toBeUndefined()
  })

  it("isolates relative command and script cache keys across distinct working directories", () => {
    const root = makeTempDir()
    const wsA = join(root, "ws-a")
    const wsB = join(root, "ws-b")
    mkdirSync(join(wsA, "bin"), { recursive: true })
    mkdirSync(join(wsB, "bin"), { recursive: true })

    writeFileSync(join(wsA, "bin", "cli.mjs"), 'process.stdout.write("help-from-ws-a")')
    writeFileSync(join(wsB, "bin", "cli.mjs"), 'process.stdout.write("help-from-ws-b")')
    const binA = join(wsA, "bin", "tool")
    const binB = join(wsB, "bin", "tool")
    writeFileSync(binA, "#!/bin/sh\necho tool-a\n")
    writeFileSync(binB, "#!/bin/sh\necho tool-b\n")
    if (process.platform !== "win32") {
      chmodSync(binA, 0o755)
      chmodSync(binB, 0o755)
    }

    expect(resolveExecutablePath("./bin/tool", {}, wsA)).toBe(binA)
    expect(resolveExecutablePath("./bin/tool", {}, wsB)).toBe(binB)
    expect(probeCliHelpSync(process.execPath, ["--help"], { commandArgs: ["./bin/cli.mjs"], cwd: wsA })?.text)
      .toBe("help-from-ws-a")
    expect(probeCliHelpSync(process.execPath, ["--help"], { commandArgs: ["./bin/cli.mjs"], cwd: wsB })?.text)
      .toBe("help-from-ws-b")
  })
})

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM"
  }
}

async function waitForFile(path: string, timeoutMs = 4000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (existsSync(path)) return true
    await new Promise(resolve => setTimeout(resolve, 15))
  }
  return existsSync(path)
}

async function waitUntilDead(pid: number, timeoutMs = 4000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (!pidAlive(pid)) return true
    await new Promise(resolve => setTimeout(resolve, 20))
  }
  return !pidAlive(pid)
}

describe("async CLI help probe, cancellation, deduplication, and backoff (#40)", () => {
  it("shares positive help cache with probeCliHelpSync and resets via clearCliHelpCache", async () => {
    const root = makeTempDir()
    const script = join(root, "tool.mjs")
    const counter = join(root, "count")
    writeFileSync(script, `
      import { appendFileSync } from "node:fs"
      appendFileSync(${JSON.stringify(counter)}, "x")
      process.stdout.write("async-help-v1\\n")
      process.stderr.write("\\x1b[33m" + process.argv.slice(2).join(" ") + "\\x1b[0m")
      process.exitCode = 1
    `)

    const first = await probeCliHelpAsync(process.execPath, ["--help"], { commandArgs: [script] })
    expect(first).toEqual({ commandPath: realpathSync(process.execPath), text: "async-help-v1\n\n--help" })
    expect(readFileSync(counter, "utf8")).toBe("x")

    // Sync sibling hits the cache populated by probeCliHelpAsync without respawning.
    expect(probeCliHelpSync(process.execPath, ["--help"], { commandArgs: [script] })).toEqual(first)
    expect(probeCliHelpOutcomeSync(process.execPath, ["--help"], { commandArgs: [script] }))
      .toEqual({ status: "ok", ...first! })
    expect(readFileSync(counter, "utf8")).toBe("x")

    // clearCliHelpCache() invalidates the shared cache.
    clearCliHelpCache()
    const afterClear = await probeCliHelpAsync(process.execPath, ["--help"], { commandArgs: [script] })
    expect(afterClear).toEqual(first)
    expect(readFileSync(counter, "utf8")).toBe("xx")
  })

  it("does not block the Node.js event loop while probing a slow CLI", async () => {
    const root = makeTempDir()
    const slow = join(root, "slow-help.mjs")
    writeFileSync(slow, `
      setTimeout(() => {
        process.stdout.write("Usage: slow-cli --help\\n")
      }, 150)
    `)

    let ticks = 0
    const interval = setInterval(() => { ticks++ }, 10)
    try {
      const result = await probeCliHelpAsync(process.execPath, ["--help"], {
        commandArgs: [slow],
        timeoutMs: 3000,
      })
      expect(result?.text).toBe("Usage: slow-cli --help\n")
      expect(ticks).toBeGreaterThanOrEqual(5)
    } finally {
      clearInterval(interval)
    }
  })

  it("handles pre-aborted and mid-flight AbortSignal, reaps process group, and never negative-caches aborts", async () => {
    const root = makeTempDir()
    const preMarker = join(root, "pre-abort-ran")
    const preScript = join(root, "pre-abort.mjs")
    writeFileSync(preScript, `
      import { writeFileSync } from "node:fs"
      writeFileSync(${JSON.stringify(preMarker)}, "ran")
      process.stdout.write("Usage: ok\\n")
    `)

    const preController = new AbortController()
    preController.abort()
    expect(await probeCliHelpOutcomeAsync(process.execPath, ["--help"], {
      commandArgs: [preScript],
      signal: preController.signal,
    })).toEqual({ status: "aborted" })
    expect(await probeCliHelpAsync(process.execPath, ["--help"], {
      commandArgs: [preScript],
      signal: preController.signal,
    })).toBeUndefined()
    expect(existsSync(preMarker)).toBe(false)

    // Pre-abort must not negative-cache: immediate retry succeeds.
    expect(await probeCliHelpOutcomeAsync(process.execPath, ["--help"], {
      commandArgs: [preScript],
    })).toMatchObject({ status: "ok", text: "Usage: ok\n" })
    expect(existsSync(preMarker)).toBe(true)

    // Mid-flight AbortSignal reaps both leader and stubborn SIGTERM-ignoring grandchild.
    const pidFile = join(root, "hang-pids.json")
    const okFlag = join(root, "succeed-now")
    const hangScript = join(root, "hang-group.mjs")
    writeFileSync(hangScript, `
      import { spawn } from "node:child_process"
      import { existsSync, renameSync, writeFileSync } from "node:fs"
      if (existsSync(${JSON.stringify(okFlag)})) {
        process.stdout.write("Usage: recovered after abort\\n")
        process.exit(0)
      }
      const child = spawn(process.execPath, [
        "-e", "process.on('SIGTERM', () => {}); setInterval(() => {}, 1000)",
      ], { stdio: "ignore" })
      const tmp = ${JSON.stringify(pidFile)} + ".tmp"
      writeFileSync(tmp, JSON.stringify({ pid: process.pid, grandchildPid: child.pid }))
      renameSync(tmp, ${JSON.stringify(pidFile)})
      setInterval(() => {}, 1000)
    `)

    const midController = new AbortController()
    const inFlight = probeCliHelpOutcomeAsync(process.execPath, ["--help"], {
      commandArgs: [hangScript],
      timeoutMs: 5000,
      signal: midController.signal,
    })
    expect(await waitForFile(pidFile)).toBe(true)
    midController.abort()
    expect(await inFlight).toEqual({ status: "aborted" })

    const pids = JSON.parse(readFileSync(pidFile, "utf8")) as { pid: number; grandchildPid: number }
    expect(await waitUntilDead(pids.pid)).toBe(true)
    if (process.platform !== "win32") expect(await waitUntilDead(pids.grandchildPid)).toBe(true)

    // Mid-flight abort must NOT negative-cache: immediate next probe runs and succeeds.
    writeFileSync(okFlag, "1")
    expect(await probeCliHelpOutcomeAsync(process.execPath, ["--help"], {
      commandArgs: [hangScript],
      timeoutMs: 3000,
    })).toMatchObject({ status: "ok", text: "Usage: recovered after abort\n" })
  })

  it("deduplicates concurrent in-flight probes safely when one caller aborts", async () => {
    const root = makeTempDir()
    const counter = join(root, "dedup-count")
    const started = join(root, "dedup-started")
    const script = join(root, "dedup.mjs")
    writeFileSync(script, `
      import { appendFileSync, writeFileSync } from "node:fs"
      appendFileSync(${JSON.stringify(counter)}, "x")
      writeFileSync(${JSON.stringify(started)}, "1")
      setTimeout(() => {
        process.stdout.write("Usage: deduplicated\\n")
      }, 140)
    `)

    const controllerA = new AbortController()
    const promiseA = probeCliHelpOutcomeAsync(process.execPath, ["--help"], {
      commandArgs: [script],
      timeoutMs: 3000,
      signal: controllerA.signal,
    })
    const promiseB = probeCliHelpOutcomeAsync(process.execPath, ["--help"], {
      commandArgs: [script],
      timeoutMs: 3000,
    })

    expect(await waitForFile(started)).toBe(true)
    controllerA.abort()

    const [outcomeA, outcomeB] = await Promise.all([promiseA, promiseB])
    expect(outcomeA).toEqual({ status: "aborted" })
    expect(outcomeB).toMatchObject({ status: "ok", text: "Usage: deduplicated\n" })
    expect(readFileSync(counter, "utf8")).toBe("x")
  })

  it("applies bounded negative-cache backoff on timeout and failure, expires cleanly, and resets on clearCliHelpCache", async () => {
    const root = makeTempDir()
    let fakeNow = 1_000_000
    vi.spyOn(Date, "now").mockImplementation(() => fakeNow)

    // 1. Timed-out CLI backs off for 30s, then re-probes and recovers after expiry.
    const timeoutCounter = join(root, "timeout-count")
    const timeoutFix = join(root, "timeout-fix")
    const timeoutScript = join(root, "timeout.mjs")
    writeFileSync(timeoutScript, `
      import { appendFileSync, existsSync } from "node:fs"
      appendFileSync(${JSON.stringify(timeoutCounter)}, "x")
      if (existsSync(${JSON.stringify(timeoutFix)})) {
        process.stdout.write("Usage: recovered after timeout\\n")
        process.exit(0)
      }
      setInterval(() => {}, 1000)
    `)

    expect(await probeCliHelpOutcomeAsync(process.execPath, ["--help"], {
      commandArgs: [timeoutScript],
      timeoutMs: 80,
    })).toEqual({ status: "timed_out" })
    expect(readFileSync(timeoutCounter, "utf8")).toBe("x")

    // Within 30s backoff: returns cached timed_out immediately without spawning.
    writeFileSync(timeoutFix, "1")
    fakeNow += 10_000
    expect(await probeCliHelpOutcomeAsync(process.execPath, ["--help"], {
      commandArgs: [timeoutScript],
      timeoutMs: 80,
    })).toEqual({ status: "timed_out" })
    expect(readFileSync(timeoutCounter, "utf8")).toBe("x")

    // Past 30s backoff: re-probes and succeeds, populating positive cache.
    fakeNow += 21_000
    expect(await probeCliHelpOutcomeAsync(process.execPath, ["--help"], {
      commandArgs: [timeoutScript],
      timeoutMs: 3000,
    })).toMatchObject({ status: "ok", text: "Usage: recovered after timeout\n" })
    expect(readFileSync(timeoutCounter, "utf8")).toBe("xx")

    // 2. Empty failure and strict non-zero runtime failure back off and clear cleanly via clearCliHelpCache().
    const emptyCounter = join(root, "empty-count")
    const emptyScript = join(root, "empty.mjs")
    writeFileSync(emptyScript, `
      import { appendFileSync } from "node:fs"
      appendFileSync(${JSON.stringify(emptyCounter)}, "x")
      process.exit(1)
    `)
    expect(await probeCliHelpOutcomeAsync(process.execPath, ["--help"], {
      commandArgs: [emptyScript],
    })).toEqual({ status: "empty_failure" })
    expect(await probeCliHelpOutcomeAsync(process.execPath, ["--help"], {
      commandArgs: [emptyScript],
    })).toEqual({ status: "empty_failure" })
    expect(readFileSync(emptyCounter, "utf8")).toBe("x")

    clearCliHelpCache()
    expect(await probeCliHelpOutcomeAsync(process.execPath, ["--help"], {
      commandArgs: [emptyScript],
    })).toEqual({ status: "empty_failure" })
    expect(readFileSync(emptyCounter, "utf8")).toBe("xx")

    // 3. Strict non-zero failure (`cacheNonZero: false`) backs off for strict callers without poisoning default callers.
    const failCounter = join(root, "fail-count")
    const failScript = join(root, "fail.mjs")
    writeFileSync(failScript, `
      import { appendFileSync } from "node:fs"
      appendFileSync(${JSON.stringify(failCounter)}, "x")
      process.stderr.write("Error: ENOSPC: no space left on device\\n")
      process.exit(1)
    `)
    expect(await probeCliHelpOutcomeAsync(process.execPath, ["--help"], {
      commandArgs: [failScript],
      cacheNonZero: false,
    })).toEqual({ status: "failed", text: "Error: ENOSPC: no space left on device\n" })
    expect(await probeCliHelpOutcomeAsync(process.execPath, ["--help"], {
      commandArgs: [failScript],
      cacheNonZero: false,
    })).toEqual({ status: "failed", text: "Error: ENOSPC: no space left on device\n" })
    expect(readFileSync(failCounter, "utf8")).toBe("x")

    // Passing failureBackoffMs: 0 bypasses negative cache.
    expect(await probeCliHelpOutcomeAsync(process.execPath, ["--help"], {
      commandArgs: [failScript],
      cacheNonZero: false,
      failureBackoffMs: 0,
    })).toEqual({ status: "failed", text: "Error: ENOSPC: no space left on device\n" })
    expect(readFileSync(failCounter, "utf8")).toBe("xx")

    // Default cacheNonZero: true does not receive a cached strict-only `failed` outcome.
    expect(await probeCliHelpOutcomeAsync(process.execPath, ["--help"], {
      commandArgs: [failScript],
    })).toMatchObject({ status: "ok", text: "Error: ENOSPC: no space left on device\n" })
    expect(readFileSync(failCounter, "utf8")).toBe("xxx")

    // 4. Spawn error on broken executable backs off and invalidates if the binary is replaced.
    if (process.platform !== "win32") {
      const brokenBin = join(root, "broken-bin")
      writeFileSync(brokenBin, "#!/nonexistent-exogent-interpreter-xyz\n")
      chmodSync(brokenBin, 0o755)
      expect(await probeCliHelpOutcomeAsync(brokenBin, ["--help"])).toEqual({ status: "unavailable" })
      expect(await probeCliHelpOutcomeAsync(brokenBin, ["--help"])).toEqual({ status: "unavailable" })

      // Replacing the broken binary changes its stat fingerprint, invalidating the negative cache immediately.
      writeFileSync(brokenBin, "#!/bin/sh\necho 'Usage: fixed-bin'\n")
      chmodSync(brokenBin, 0o755)
      const future = new Date(Date.now() + 10_000)
      utimesSync(brokenBin, future, future)
      expect(await probeCliHelpOutcomeAsync(brokenBin, ["--help"]))
        .toMatchObject({ status: "ok", text: "Usage: fixed-bin\n" })
    }

    // 5. Invalid cwd does not poison negative cache for a valid cwd.
    const validScript = join(root, "valid.mjs")
    writeFileSync(validScript, `process.stdout.write("Usage: valid\\n")`)
    expect(await probeCliHelpOutcomeAsync(process.execPath, ["--help"], {
      commandArgs: [validScript],
      cwd: join(root, "does-not-exist"),
    })).toEqual({ status: "unavailable" })
    expect(await probeCliHelpOutcomeAsync(process.execPath, ["--help"], {
      commandArgs: [validScript],
      cwd: root,
    })).toMatchObject({ status: "ok", text: "Usage: valid\n" })
  })
})
