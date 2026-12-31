import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { delimiter, join } from "node:path"
import { afterEach, describe, expect, it } from "vitest"
import {
  clearCliHelpCache, probeCliHelpSync, resolveExecutablePath, stripAnsi, stripZeroWidth,
} from "../../src/adapters/index.js"

const tempDirs: string[] = []

function makeTempDir(): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "exogent-probe-")))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  clearCliHelpCache()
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
