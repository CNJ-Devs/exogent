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

    // Mid-flight AbortSignal reaps both leader and (on POSIX) a stubborn SIGTERM-ignoring grandchild.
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
      let grandchildPid = null
      if (process.platform !== "win32") {
        const child = spawn(process.execPath, [
          "-e", "process.on('SIGTERM', () => {}); setInterval(() => {}, 1000)",
        ], { stdio: "ignore" })
        grandchildPid = child.pid ?? null
      }
      const tmp = ${JSON.stringify(pidFile)} + ".tmp"
      writeFileSync(tmp, JSON.stringify({ pid: process.pid, grandchildPid }))
      renameSync(tmp, ${JSON.stringify(pidFile)})
      setInterval(() => {}, 1000)
    `)

    const midController = new AbortController()
    let recordedGrandchild: number | null = null
    try {
      const inFlight = probeCliHelpOutcomeAsync(process.execPath, ["--help"], {
        commandArgs: [hangScript],
        timeoutMs: 5000,
        signal: midController.signal,
      })
      expect(await waitForFile(pidFile)).toBe(true)
      const pids = JSON.parse(readFileSync(pidFile, "utf8")) as { pid: number; grandchildPid: number | null }
      recordedGrandchild = pids.grandchildPid
      midController.abort()
      expect(await inFlight).toEqual({ status: "aborted" })

      expect(await waitUntilDead(pids.pid)).toBe(true)
      if (process.platform !== "win32" && pids.grandchildPid !== null) {
        expect(await waitUntilDead(pids.grandchildPid)).toBe(true)
      }
    } finally {
      if (recordedGrandchild !== null && pidAlive(recordedGrandchild)) {
        try { process.kill(recordedGrandchild, "SIGKILL") } catch {}
      }
    }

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

    // 1. Timed-out CLI backs off for 30s (using a fast shell fixture on POSIX to avoid startup races),
    // then re-probes and recovers after expiry.
    const timeoutCounter = join(root, "timeout-count")
    const timeoutFix = join(root, "timeout-fix")
    let timeoutCmd: string
    let timeoutArgs: string[]
    let probeTimeoutMs: number
    if (process.platform !== "win32") {
      const sh = join(root, "timeout.sh")
      writeFileSync(sh, `printf x >> ${JSON.stringify(timeoutCounter)}
if [ -f ${JSON.stringify(timeoutFix)} ]; then
  printf 'Usage: recovered after timeout\\n'
  exit 0
fi
sleep 60
`)
      timeoutCmd = "/bin/sh"
      timeoutArgs = [sh]
      probeTimeoutMs = 250
    } else {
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
      timeoutCmd = process.execPath
      timeoutArgs = [timeoutScript]
      probeTimeoutMs = 500
    }

    expect(await probeCliHelpOutcomeAsync(timeoutCmd, ["--help"], {
      commandArgs: timeoutArgs,
      timeoutMs: probeTimeoutMs,
    })).toEqual({ status: "timed_out" })
    expect(readFileSync(timeoutCounter, "utf8")).toBe("x")

    // Within 30s backoff with equal or smaller timeout budget: returns cached timed_out without spawning.
    writeFileSync(timeoutFix, "1")
    fakeNow += 10_000
    expect(await probeCliHelpOutcomeAsync(timeoutCmd, ["--help"], {
      commandArgs: timeoutArgs,
      timeoutMs: probeTimeoutMs,
    })).toEqual({ status: "timed_out" })
    expect(readFileSync(timeoutCounter, "utf8")).toBe("x")

    // Past 30s backoff: re-probes and succeeds, populating positive cache.
    fakeNow += 21_000
    expect(await probeCliHelpOutcomeAsync(timeoutCmd, ["--help"], {
      commandArgs: timeoutArgs,
      timeoutMs: 3000,
    })).toMatchObject({ status: "ok", text: "Usage: recovered after timeout\n" })
    expect(readFileSync(timeoutCounter, "utf8")).toBe("xx")

    // 2. Empty failure backs off, defensively clones cached outcomes, and clears cleanly via clearCliHelpCache().
    const emptyCounter = join(root, "empty-count")
    const [emptyCmd, emptyArgs] = process.platform !== "win32"
      ? (() => {
          const sh = join(root, "empty.sh")
          writeFileSync(sh, `printf x >> ${JSON.stringify(emptyCounter)}\nexit 1\n`)
          return ["/bin/sh", [sh]] as const
        })()
      : (() => {
          const js = join(root, "empty.mjs")
          writeFileSync(js, `import { appendFileSync } from "node:fs"; appendFileSync(${JSON.stringify(emptyCounter)}, "x"); process.exit(1)`)
          return [process.execPath, [js]] as const
        })()
    const firstEmpty = await probeCliHelpOutcomeAsync(emptyCmd, ["--help"], {
      commandArgs: emptyArgs,
    })
    expect(firstEmpty).toEqual({ status: "empty_failure" })
    // Mutating the returned outcome must NOT corrupt the negative cache.
    ;(firstEmpty as { status: string }).status = "aborted"
    const secondEmpty = await probeCliHelpOutcomeAsync(emptyCmd, ["--help"], {
      commandArgs: emptyArgs,
    })
    expect(secondEmpty).toEqual({ status: "empty_failure" })
    expect(readFileSync(emptyCounter, "utf8")).toBe("x")

    clearCliHelpCache()
    expect(await probeCliHelpOutcomeAsync(emptyCmd, ["--help"], {
      commandArgs: emptyArgs,
    })).toEqual({ status: "empty_failure" })
    expect(readFileSync(emptyCounter, "utf8")).toBe("xx")

    // 3. Strict non-zero failure (`cacheNonZero: false`) backs off and clones defensively without poisoning default callers.
    const failCounter = join(root, "fail-count")
    const [failCmd, failArgs] = process.platform !== "win32"
      ? (() => {
          const sh = join(root, "fail.sh")
          writeFileSync(sh, `printf x >> ${JSON.stringify(failCounter)}\nprintf 'Error: ENOSPC: no space left on device\\n' >&2\nexit 1\n`)
          return ["/bin/sh", [sh]] as const
        })()
      : (() => {
          const js = join(root, "fail.mjs")
          writeFileSync(js, `import { appendFileSync } from "node:fs"; appendFileSync(${JSON.stringify(failCounter)}, "x"); process.stderr.write("Error: ENOSPC: no space left on device\\n"); process.exit(1)`)
          return [process.execPath, [js]] as const
        })()
    const firstFail = await probeCliHelpOutcomeAsync(failCmd, ["--help"], {
      commandArgs: failArgs,
      cacheNonZero: false,
    })
    expect(firstFail).toEqual({ status: "failed", text: "Error: ENOSPC: no space left on device\n" })
    if (firstFail.status === "failed") firstFail.text = "corrupted"
    expect(await probeCliHelpOutcomeAsync(failCmd, ["--help"], {
      commandArgs: failArgs,
      cacheNonZero: false,
    })).toEqual({ status: "failed", text: "Error: ENOSPC: no space left on device\n" })
    expect(readFileSync(failCounter, "utf8")).toBe("x")

    // Passing failureBackoffMs: 0 bypasses negative cache.
    expect(await probeCliHelpOutcomeAsync(failCmd, ["--help"], {
      commandArgs: failArgs,
      cacheNonZero: false,
      failureBackoffMs: 0,
    })).toEqual({ status: "failed", text: "Error: ENOSPC: no space left on device\n" })
    expect(readFileSync(failCounter, "utf8")).toBe("xx")

    // Default cacheNonZero: true does not receive a cached strict-only `failed` outcome.
    expect(await probeCliHelpOutcomeAsync(failCmd, ["--help"], {
      commandArgs: failArgs,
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

    // 5. Invalid cwd fails both before and after warming the positive cache.
    const [validCmd, validArgs] = process.platform !== "win32"
      ? (() => {
          const sh = join(root, "valid.sh")
          writeFileSync(sh, "printf 'Usage: valid\\n'\n")
          return ["/bin/sh", [sh]] as const
        })()
      : (() => {
          const js = join(root, "valid.mjs")
          writeFileSync(js, `process.stdout.write("Usage: valid\\n")`)
          return [process.execPath, [js]] as const
        })()
    expect(await probeCliHelpOutcomeAsync(validCmd, ["--help"], {
      commandArgs: validArgs,
      cwd: join(root, "does-not-exist"),
    })).toEqual({ status: "unavailable" })
    expect(await probeCliHelpOutcomeAsync(validCmd, ["--help"], {
      commandArgs: validArgs,
      cwd: root,
    })).toMatchObject({ status: "ok", text: "Usage: valid\n" })
    // Even after warming positive cache, nonexistent, overlong, or NUL-containing cwd must return unavailable.
    for (const badCwd of [join(root, "does-not-exist"), join(root, "a".repeat(300)), "bad\0dir"]) {
      expect(await probeCliHelpOutcomeAsync(validCmd, ["--help"], {
        commandArgs: validArgs,
        cwd: badCwd,
      })).toEqual({ status: "unavailable" })
      expect(probeCliHelpOutcomeSync(validCmd, ["--help"], {
        commandArgs: validArgs,
        cwd: badCwd,
      })).toEqual({ status: "unavailable" })
    }
  })

  it("isolates strict vs permissive positive cache entries across concurrent and sequential calls", async () => {
    const root = makeTempDir()
    const counter = join(root, "policy-count")
    const [enospcCmd, enospcArgs] = process.platform !== "win32"
      ? (() => {
          const sh = join(root, "enospc.sh")
          writeFileSync(sh, `printf x >> ${JSON.stringify(counter)}\nsleep 0.05\nprintf 'Error: ENOSPC: no space left on device\\n' >&2\nexit 1\n`)
          return ["/bin/sh", [sh]] as const
        })()
      : (() => {
          const js = join(root, "enospc.mjs")
          writeFileSync(js, `
            import { appendFileSync } from "node:fs"
            appendFileSync(${JSON.stringify(counter)}, "x")
            setTimeout(() => {
              process.stderr.write("Error: ENOSPC: no space left on device\\n")
              process.exit(1)
            }, 60)
          `)
          return [process.execPath, [js]] as const
        })()

    // 1. Concurrent permissive + strict on exit-1 non-usage error:
    // permissive gets ok, strict gets failed, and subsequent strict NEVER receives poisoned ok.
    const [concPerm, concStrict] = await Promise.all([
      probeCliHelpOutcomeAsync(enospcCmd, ["--help"], { commandArgs: enospcArgs, cacheNonZero: true }),
      probeCliHelpOutcomeAsync(enospcCmd, ["--help"], { commandArgs: enospcArgs, cacheNonZero: false }),
    ])
    expect(concPerm).toMatchObject({ status: "ok", text: "Error: ENOSPC: no space left on device\n" })
    expect(concStrict).toEqual({ status: "failed", text: "Error: ENOSPC: no space left on device\n" })
    expect(readFileSync(counter, "utf8")).toBe("x")

    // Subsequent strict with backoff disabled still gets failed (never ok!).
    expect(await probeCliHelpOutcomeAsync(enospcCmd, ["--help"], {
      commandArgs: enospcArgs,
      cacheNonZero: false,
      failureBackoffMs: 0,
    })).toEqual({ status: "failed", text: "Error: ENOSPC: no space left on device\n" })
    expect(readFileSync(counter, "utf8")).toBe("xx")

    // 2. Sequential permissive -> strict (both sync and async) never leaks non-usage non-zero ok to strict.
    clearCliHelpCache()
    writeFileSync(counter, "")
    expect(await probeCliHelpOutcomeAsync(enospcCmd, ["--help"], {
      commandArgs: enospcArgs,
      cacheNonZero: true,
    })).toMatchObject({ status: "ok" })
    expect(await probeCliHelpOutcomeAsync(enospcCmd, ["--help"], {
      commandArgs: enospcArgs,
      cacheNonZero: false,
    })).toEqual({ status: "failed", text: "Error: ENOSPC: no space left on device\n" })
    expect(probeCliHelpOutcomeSync(enospcCmd, ["--help"], {
      commandArgs: enospcArgs,
      cacheNonZero: false,
    })).toEqual({ status: "failed", text: "Error: ENOSPC: no space left on device\n" })
    expect(readFileSync(counter, "utf8")).toBe("xxx")

    // 3. Genuine exit-0 output is shared cleanly between permissive and strict callers.
    const okCounter = join(root, "ok-count")
    const [okCmd, okArgs] = process.platform !== "win32"
      ? (() => {
          const sh = join(root, "ok.sh")
          writeFileSync(sh, `printf x >> ${JSON.stringify(okCounter)}\nprintf 'clean-zero-exit-help\\n'\n`)
          return ["/bin/sh", [sh]] as const
        })()
      : (() => {
          const js = join(root, "ok.mjs")
          writeFileSync(js, `import { appendFileSync } from "node:fs"; appendFileSync(${JSON.stringify(okCounter)}, "x"); process.stdout.write("clean-zero-exit-help\\n")`)
          return [process.execPath, [js]] as const
        })()
    expect(await probeCliHelpOutcomeAsync(okCmd, ["--help"], {
      commandArgs: okArgs,
      cacheNonZero: true,
    })).toMatchObject({ status: "ok", text: "clean-zero-exit-help\n" })
    expect(await probeCliHelpOutcomeAsync(okCmd, ["--help"], {
      commandArgs: okArgs,
      cacheNonZero: false,
    })).toMatchObject({ status: "ok", text: "clean-zero-exit-help\n" })
    expect(readFileSync(okCounter, "utf8")).toBe("x")
  })

  it("isolates concurrent and cached probes across distinct working directories and environments", async () => {
    const root = makeTempDir()
    const dirA = join(root, "dir-a")
    const dirB = join(root, "dir-b")
    mkdirSync(dirA)
    mkdirSync(dirB)

    const [ctxCmd, ctxArgs] = process.platform !== "win32"
      ? (() => {
          const sh = join(root, "ctx.sh")
          writeFileSync(sh, "sleep 0.05\nprintf 'cwd=%s|tag=%s' \"$(pwd -P)\" \"${EXOGENT_TAG:-}\"\n")
          return ["/bin/sh", [sh]] as const
        })()
      : (() => {
          const js = join(root, "ctx.mjs")
          writeFileSync(js, `setTimeout(() => { process.stdout.write("cwd=" + process.cwd() + "|tag=" + (process.env.EXOGENT_TAG ?? "")) }, 80)`)
          return [process.execPath, [js]] as const
        })()

    const [resA, resB] = await Promise.all([
      probeCliHelpOutcomeAsync(ctxCmd, ["--help"], { commandArgs: ctxArgs, cwd: dirA }),
      probeCliHelpOutcomeAsync(ctxCmd, ["--help"], { commandArgs: ctxArgs, cwd: dirB }),
    ])
    expect(resA).toMatchObject({ status: "ok", text: `cwd=${dirA}|tag=` })
    expect(resB).toMatchObject({ status: "ok", text: `cwd=${dirB}|tag=` })

    const envA = { ...process.env, EXOGENT_TAG: "alpha" }
    const envB = { ...process.env, EXOGENT_TAG: "beta" }
    const [envResA, envResB] = await Promise.all([
      probeCliHelpOutcomeAsync(ctxCmd, ["--help"], { commandArgs: ctxArgs, cwd: dirA, env: envA }),
      probeCliHelpOutcomeAsync(ctxCmd, ["--help"], { commandArgs: ctxArgs, cwd: dirA, env: envB }),
    ])
    expect(envResA).toMatchObject({ status: "ok", text: `cwd=${dirA}|tag=alpha` })
    expect(envResB).toMatchObject({ status: "ok", text: `cwd=${dirA}|tag=beta` })
  })

  it("bypasses shorter timeout backoff for larger budgets, guards stale completions, and respects in-flight cache clear", async () => {
    const root = makeTempDir()

    // 1. Sequential short-timeout -> long-timeout bypasses short timeout backoff.
    let slowCmd: string
    let slowArgs: string[]
    let shortBudgetMs: number
    if (process.platform !== "win32") {
      const sh = join(root, "slow-350.sh")
      writeFileSync(sh, "sleep 0.35\nprintf 'Usage: finished-350ms\\n'\n")
      slowCmd = "/bin/sh"
      slowArgs = [sh]
      shortBudgetMs = 120
    } else {
      const js = join(root, "slow-350.mjs")
      writeFileSync(js, `setTimeout(() => process.stdout.write("Usage: finished-350ms\\n"), 450)`)
      slowCmd = process.execPath
      slowArgs = [js]
      shortBudgetMs = 150
    }
    expect(await probeCliHelpOutcomeAsync(slowCmd, ["--help"], {
      commandArgs: slowArgs,
      timeoutMs: shortBudgetMs,
    })).toEqual({ status: "timed_out" })
    // Equal budget hits negative cache immediately.
    expect(await probeCliHelpOutcomeAsync(slowCmd, ["--help"], {
      commandArgs: slowArgs,
      timeoutMs: shortBudgetMs,
    })).toEqual({ status: "timed_out" })
    // Strictly larger budget bypasses shorter timeout backoff and succeeds.
    expect(await probeCliHelpOutcomeAsync(slowCmd, ["--help"], {
      commandArgs: slowArgs,
      timeoutMs: 3000,
    })).toMatchObject({ status: "ok", text: "Usage: finished-350ms\n" })

    // 2. Stale terminating probe must NOT overwrite cache after a newer probe starts.
    if (process.platform !== "win32") {
      const reapEntered = join(root, "reap-entered")
      const raceFast = join(root, "race-fast")
      const attempt2Started = join(root, "attempt2-started")
      const allowFinish = join(root, "allow-finish")
      const raceSh = join(root, "race.sh")
      const singleQuote = (value: string) => `'${value.replace(/'/g, "'\\''")}'`
      writeFileSync(raceSh, `if [ -f ${singleQuote(raceFast)} ]; then
  printf 1 > ${singleQuote(attempt2Started)}
  while [ ! -f ${singleQuote(allowFinish)} ]; do sleep 0.01; done
  printf 'Usage: attempt-2-ok\\n'
else
  trap 'printf 1 > ${reapEntered.replace(/'/g, "'\\''")}; sleep 60' TERM
  sleep 60 &
  wait $!
fi
`)

      const attempt1 = probeCliHelpOutcomeAsync("/bin/sh", ["--help"], {
        commandArgs: [raceSh],
        timeoutMs: 300,
      })
      // Deterministic synchronization: reapEntered is created by the SIGTERM trap once attempt1 times out and enters its 200ms SIGKILL grace window.
      expect(await waitForFile(reapEntered)).toBe(true)
      writeFileSync(raceFast, "1")
      const attempt2 = probeCliHelpOutcomeAsync("/bin/sh", ["--help"], {
        commandArgs: [raceSh],
        timeoutMs: 5000,
      })
      expect(await waitForFile(attempt2Started)).toBe(true)
      // attempt1 finishes reaping while attempt2 is deterministically parked on allowFinish.
      expect(await attempt1).toEqual({ status: "timed_out" })
      // Use a third caller whose budget is <= attempt1's 300ms timeout so budget-aware bypass CANNOT mask a broken generation guard.
      const attempt3 = probeCliHelpOutcomeAsync("/bin/sh", ["--help"], {
        commandArgs: [raceSh],
        timeoutMs: 300,
      })
      writeFileSync(allowFinish, "1")
      expect(await attempt2).toMatchObject({ status: "ok", text: "Usage: attempt-2-ok\n" })
      expect(await attempt3).toMatchObject({ status: "ok", text: "Usage: attempt-2-ok\n" })
    }

    // 3. clearCliHelpCache() during an active probe prevents the stale probe from populating the new epoch.
    const clearCounter = join(root, "clear-count")
    const clearStarted = join(root, "clear-started")
    const [clearCmd, clearArgs] = process.platform !== "win32"
      ? (() => {
          const sh = join(root, "clear-race.sh")
          writeFileSync(sh, `printf x >> ${JSON.stringify(clearCounter)}\nprintf 1 > ${JSON.stringify(clearStarted)}\nsleep 0.12\nprintf 'Usage: epoch-check\\n'\n`)
          return ["/bin/sh", [sh]] as const
        })()
      : (() => {
          const js = join(root, "clear-race.mjs")
          writeFileSync(js, `
            import { appendFileSync, writeFileSync } from "node:fs"
            appendFileSync(${JSON.stringify(clearCounter)}, "x")
            writeFileSync(${JSON.stringify(clearStarted)}, "1")
            setTimeout(() => process.stdout.write("Usage: epoch-check\\n"), 120)
          `)
          return [process.execPath, [js]] as const
        })()
    const beforeClear = probeCliHelpOutcomeAsync(clearCmd, ["--help"], {
      commandArgs: clearArgs,
      timeoutMs: 3000,
    })
    expect(await waitForFile(clearStarted)).toBe(true)
    clearCliHelpCache()
    expect(await beforeClear).toMatchObject({ status: "ok", text: "Usage: epoch-check\n" })
    // Cache was cleared mid-flight, so the next call must re-probe fresh.
    expect(await probeCliHelpOutcomeAsync(clearCmd, ["--help"], {
      commandArgs: clearArgs,
      timeoutMs: 3000,
    })).toMatchObject({ status: "ok", text: "Usage: epoch-check\n" })
    expect(readFileSync(clearCounter, "utf8")).toBe("xx")
  })
})
