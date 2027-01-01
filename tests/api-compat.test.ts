import { execFileSync } from "node:child_process"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { afterEach, describe, expect, it } from "vitest"
import {
  compareApiSurfaces,
  extractApiSurface,
  extractPythonApiSurface,
  extractTsApiSurface,
  runCheckApiCompat,
  type ApiSurface,
} from "../scripts/check-api-compat.mjs"

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..")
const SCRIPT_PATH = join(REPO_ROOT, "scripts", "check-api-compat.mjs")

const tempDirs: string[] = []

function makeTempRepo(): string {
  const dir = mkdtempSync(join(tmpdir(), "exogent-api-compat-"))
  tempDirs.push(dir)
  return dir
}

function writeFiles(root: string, files: Record<string, string>): void {
  for (const [relPath, content] of Object.entries(files)) {
    const absPath = join(root, relPath)
    mkdirSync(dirname(absPath), { recursive: true })
    writeFileSync(absPath, content, "utf8")
  }
}

function createMinimalFixtureRepo(): string {
  const dir = makeTempRepo()
  writeFiles(dir, {
    "package.json": JSON.stringify({
      name: "fixture-pkg",
      type: "module",
      exports: {
        "./adapters": { types: "./dist/adapters/index.d.ts", import: "./dist/adapters/index.js" },
      },
    }, null, 2),
    "tsconfig.build.json": JSON.stringify({
      compilerOptions: {
        target: "ES2022",
        module: "NodeNext",
        moduleResolution: "NodeNext",
        lib: ["ES2022"],
        types: [],
        strict: true,
        noEmit: true,
        skipLibCheck: true,
      },
      include: ["src"],
    }, null, 2),
    "src/adapters/index.ts": `
export type QuotaStatus = "ok" | "unavailable"

export interface ProbeOptions {
  timeoutMs?: number
  cwd: string
}

export interface AdapterLike {
  readonly kind: string
  probeQuota?(profile: Record<string, unknown>, options?: ProbeOptions): Promise<QuotaStatus>
}

export function probeCliHelpSync(command: string, helpArgs: readonly string[], options?: ProbeOptions): string | undefined {
  return command + helpArgs.join("") + (options?.cwd ?? "")
}

export const codexAdapter: AdapterLike = {
  kind: "codex",
  async probeQuota(_profile, _options = { cwd: "." }) {
    return "ok"
  },
}
`,
    "python/src/exogent/__init__.py": `
from .adapters import probe_cli_help_sync, probe_quota

__all__ = ["probe_cli_help_sync", "probe_quota"]
`,
    "python/src/exogent/adapters.py": `
def probe_cli_help_sync(command: str, help_args: list[str], *, timeout_ms: int | None = None) -> str | None:
    return command

async def probe_quota(adapter_or_kind: str, profile: dict | None = None, options: dict | None = None) -> dict:
    return {"status": "ok"}
`,
  })
  return dir
}

function cloneSurface(surface: ApiSurface): ApiSurface {
  return JSON.parse(JSON.stringify(surface)) as ApiSurface
}

function makeBaseSurface(): ApiSurface {
  return {
    schemaVersion: 1,
    typescript: {
      "./adapters": {
        QuotaStatus: { kind: "type", members: ['"ok"', '"unavailable"'] },
        ProbeOptions: {
          kind: "interface",
          properties: {
            cwd: { optional: false },
            timeoutMs: { optional: true },
          },
        },
        probeCliHelpSync: {
          kind: "function",
          signatures: [{ minArgs: 2, maxArgs: 3, isAsync: false, returnType: "string | undefined" }],
        },
        codexAdapter: {
          kind: "variable",
          properties: {
            kind: { optional: false },
            probeQuota: {
              optional: false,
              signatures: [{ minArgs: 1, maxArgs: 2, isAsync: true, returnType: "Promise<QuotaStatus>" }],
            },
          },
        },
      },
    },
    python: {
      exogent: {
        probe_cli_help_sync: {
          kind: "function",
          isAsync: false,
          minPosArgs: 2,
          maxPosArgs: 2,
          requiredKwOnlyArgs: [],
          acceptedArgs: ["command", "help_args", "timeout_ms"],
          hasKwargs: false,
        },
        probe_quota: {
          kind: "async_function",
          isAsync: true,
          minPosArgs: 1,
          maxPosArgs: 3,
          requiredKwOnlyArgs: [],
          acceptedArgs: ["adapter_or_kind", "options", "profile"],
          hasKwargs: false,
        },
      },
    },
  }
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir) rmSync(dir, { recursive: true, force: true })
  }
})

describe("committed repository baseline", () => {
  it("matches committed api-surface.json with zero breaking diffs and captures key TS and Python symbols", () => {
    const result = runCheckApiCompat({ repoRoot: REPO_ROOT })
    expect(result.ok).toBe(true)
    expect(result.breaking).toEqual([])
    expect(result.additive).toEqual([])

    const tsAdapters = result.surface.typescript["./adapters"]
    expect(tsAdapters).toBeDefined()
    expect(tsAdapters?.probeCliHelpSync).toMatchObject({
      kind: "function",
      signatures: [expect.objectContaining({ isAsync: false, minArgs: 2, maxArgs: 3 })],
    })
    expect(tsAdapters?.codexAdapter?.properties?.probeQuota).toMatchObject({
      optional: false,
      signatures: [expect.objectContaining({ isAsync: true, minArgs: 1, maxArgs: 2 })],
    })

    const pyRoot = result.surface.python.exogent
    expect(pyRoot).toBeDefined()
    expect(pyRoot?.probe_quota).toMatchObject({
      kind: "async_function",
      isAsync: true,
      minPosArgs: 1,
      maxPosArgs: 3,
    })
    expect(pyRoot?.probe_cli_help_sync).toMatchObject({
      kind: "function",
      isAsync: false,
      minPosArgs: 2,
      maxPosArgs: 2,
    })
  })
})

describe("compareApiSurfaces pure monotonic compatibility rules", () => {
  it("passes on purely additive TS and Python changes", () => {
    const base = makeBaseSurface()
    const next = cloneSurface(base)

    // Additive TS: add async sibling alongside sync export
    next.typescript["./adapters"]!.probeCliHelpAsync = {
      kind: "function",
      signatures: [{ minArgs: 2, maxArgs: 3, isAsync: true, returnType: "Promise<string | undefined>" }],
    }
    // Additive TS: add optional parameter (maxArgs increases while minArgs stays the same)
    next.typescript["./adapters"]!.probeCliHelpSync!.signatures![0]!.maxArgs = 4
    // Additive TS: add optional interface property
    next.typescript["./adapters"]!.ProbeOptions!.properties!.signal = { optional: true }
    // Additive TS: add union literal member
    ;(next.typescript["./adapters"]!.QuotaStatus!.members as string[]).push('"needs_auth"')
    // Additive TS: add new subpath
    next.typescript["./telemetry"] = {
      emitMetric: {
        kind: "function",
        signatures: [{ minArgs: 1, maxArgs: 1, isAsync: false, returnType: "void" }],
      },
    }
    // Additive Python: add async def sibling and optional parameter with default
    next.python.exogent!.probe_cli_help_async = {
      kind: "async_function",
      isAsync: true,
      minPosArgs: 2,
      maxPosArgs: 2,
      requiredKwOnlyArgs: [],
      acceptedArgs: ["command", "help_args", "timeout_ms"],
      hasKwargs: false,
    }
    next.python.exogent!.probe_quota!.maxPosArgs = 4
    next.python.exogent!.probe_quota!.acceptedArgs!.push("signal")

    const diff = compareApiSurfaces(base, next)
    expect(diff.ok).toBe(true)
    expect(diff.breaking).toEqual([])
    expect(diff.additive.length).toBeGreaterThanOrEqual(7)
  })

  it("fails when deleting probeCliHelpSync or flipping sync to async", () => {
    const base = makeBaseSurface()

    const deleted = cloneSurface(base)
    delete deleted.typescript["./adapters"]!.probeCliHelpSync
    const delDiff = compareApiSurfaces(base, deleted)
    expect(delDiff.ok).toBe(false)
    expect(delDiff.breaking.some(msg => msg.includes("probeCliHelpSync") && msg.includes("removed"))).toBe(true)

    const flipped = cloneSurface(base)
    flipped.typescript["./adapters"]!.probeCliHelpSync!.signatures![0]!.isAsync = true
    const flipDiff = compareApiSurfaces(base, flipped)
    expect(flipDiff.ok).toBe(false)
    expect(flipDiff.breaking.some(msg => msg.includes("probeCliHelpSync"))).toBe(true)
  })

  it("fails when increasing minArgs or dropping an optional parameter", () => {
    const base = makeBaseSurface()

    const moreRequired = cloneSurface(base)
    moreRequired.typescript["./adapters"]!.probeCliHelpSync!.signatures![0]!.minArgs = 3
    expect(compareApiSurfaces(base, moreRequired).ok).toBe(false)

    const fewerOptional = cloneSurface(base)
    fewerOptional.typescript["./adapters"]!.probeCliHelpSync!.signatures![0]!.maxArgs = 2
    expect(compareApiSurfaces(base, fewerOptional).ok).toBe(false)
  })

  it("fails when removing an interface property, tightening optional -> required, or removing a union member", () => {
    const base = makeBaseSurface()

    const propRemoved = cloneSurface(base)
    delete propRemoved.typescript["./adapters"]!.ProbeOptions!.properties!.timeoutMs
    expect(compareApiSurfaces(base, propRemoved).ok).toBe(false)

    const propRequired = cloneSurface(base)
    propRequired.typescript["./adapters"]!.ProbeOptions!.properties!.timeoutMs!.optional = false
    const reqDiff = compareApiSurfaces(base, propRequired)
    expect(reqDiff.ok).toBe(false)
    expect(reqDiff.breaking.some(msg => msg.includes("timeoutMs") && msg.includes("optional to required"))).toBe(true)

    const unionNarrowed = cloneSurface(base)
    unionNarrowed.typescript["./adapters"]!.QuotaStatus!.members = ['"ok"']
    const unionDiff = compareApiSurfaces(base, unionNarrowed)
    expect(unionDiff.ok).toBe(false)
    expect(unionDiff.breaking.some(msg => msg.includes("QuotaStatus") && msg.includes('"unavailable"'))).toBe(true)
  })

  it("fails when removing or flipping sync/async on an exported adapter object method", () => {
    const base = makeBaseSurface()

    const methodRemoved = cloneSurface(base)
    delete methodRemoved.typescript["./adapters"]!.codexAdapter!.properties!.probeQuota
    const rmDiff = compareApiSurfaces(base, methodRemoved)
    expect(rmDiff.ok).toBe(false)
    expect(rmDiff.breaking.some(msg => msg.includes("codexAdapter.probeQuota") && msg.includes("removed"))).toBe(true)

    const methodFlipped = cloneSurface(base)
    methodFlipped.typescript["./adapters"]!.codexAdapter!.properties!.probeQuota!.signatures![0]!.isAsync = false
    const flipDiff = compareApiSurfaces(base, methodFlipped)
    expect(flipDiff.ok).toBe(false)
    expect(flipDiff.breaking.some(msg => msg.includes("codexAdapter.probeQuota"))).toBe(true)
  })

  it("fails on Python breaking changes (deleted export, def <-> async def, narrowed args, new required kw-only)", () => {
    const base = makeBaseSurface()

    const pyDeleted = cloneSurface(base)
    delete pyDeleted.python.exogent!.probe_quota
    expect(compareApiSurfaces(base, pyDeleted).ok).toBe(false)

    const pyFlipped = cloneSurface(base)
    pyFlipped.python.exogent!.probe_quota!.kind = "function"
    pyFlipped.python.exogent!.probe_quota!.isAsync = false
    const flipDiff = compareApiSurfaces(base, pyFlipped)
    expect(flipDiff.ok).toBe(false)
    expect(flipDiff.breaking.some(msg => msg.includes("probe_quota") && msg.includes("kind changed"))).toBe(true)

    const pyNewReqKw = cloneSurface(base)
    pyNewReqKw.python.exogent!.probe_cli_help_sync!.requiredKwOnlyArgs = ["timeout_ms"]
    expect(compareApiSurfaces(base, pyNewReqKw).ok).toBe(false)

    const pyRemovedKwargName = cloneSurface(base)
    pyRemovedKwargName.python.exogent!.probe_quota!.acceptedArgs = ["adapter_or_kind", "profile"]
    expect(compareApiSurfaces(base, pyRemovedKwargName).ok).toBe(false)
  })
})

describe("real TS + Python fixture extraction and CLI --update safety", () => {
  it("extracts real TS and Python fixtures and distinguishes additive vs breaking edits", () => {
    const dir = createMinimalFixtureRepo()
    const initial = runCheckApiCompat({ repoRoot: dir, update: true })
    expect(initial.ok).toBe(true)
    expect(initial.updated).toBe(true)

    // Verify extracted details on fixture
    expect(initial.surface.typescript["./adapters"]?.probeCliHelpSync?.signatures?.[0]).toMatchObject({
      isAsync: false,
      minArgs: 2,
      maxArgs: 3,
    })
    expect(initial.surface.typescript["./adapters"]?.codexAdapter?.properties?.probeQuota?.signatures?.[0]).toMatchObject({
      isAsync: true,
      minArgs: 1,
      maxArgs: 2,
    })
    expect(initial.surface.python.exogent?.probe_quota).toMatchObject({
      kind: "async_function",
      isAsync: true,
      minPosArgs: 1,
      maxPosArgs: 3,
    })

    // Purely additive change on both TS and Python: add async siblings, optional param, optional prop, new subpath
    writeFiles(dir, {
      "package.json": JSON.stringify({
        name: "fixture-pkg",
        type: "module",
        exports: {
          "./adapters": { types: "./dist/adapters/index.d.ts", import: "./dist/adapters/index.js" },
          "./extra": { types: "./dist/extra/index.d.ts", import: "./dist/extra/index.js" },
        },
      }, null, 2),
      "src/adapters/index.ts": `
export type QuotaStatus = "ok" | "unavailable" | "needs_auth"

export interface ProbeOptions {
  timeoutMs?: number
  cwd: string
  cacheNonZero?: boolean
}

export interface AdapterLike {
  readonly kind: string
  probeQuota?(profile: Record<string, unknown>, options?: ProbeOptions): Promise<QuotaStatus>
}

export function probeCliHelpSync(
  command: string,
  helpArgs: readonly string[],
  options?: ProbeOptions,
  extra?: boolean,
): string | undefined {
  return command + helpArgs.join("") + (options?.cwd ?? "") + String(extra ?? false)
}

export async function probeCliHelpAsync(
  command: string,
  helpArgs: readonly string[],
  options?: ProbeOptions,
): Promise<string | undefined> {
  return probeCliHelpSync(command, helpArgs, options)
}

export const codexAdapter: AdapterLike = {
  kind: "codex",
  async probeQuota(_profile, _options = { cwd: "." }) {
    return "ok"
  },
}
`,
      "src/extra/index.ts": `
export function extraHelper(value: string): string {
  return value
}
`,
      "python/src/exogent/__init__.py": `
from .adapters import probe_cli_help_async, probe_cli_help_sync, probe_quota

__all__ = ["probe_cli_help_async", "probe_cli_help_sync", "probe_quota"]
`,
      "python/src/exogent/adapters.py": `
def probe_cli_help_sync(
    command: str, help_args: list[str], *, timeout_ms: int | None = None, cache_non_zero: bool = True
) -> str | None:
    return command

async def probe_cli_help_async(
    command: str, help_args: list[str], *, timeout_ms: int | None = None
) -> str | None:
    return command

async def probe_quota(
    adapter_or_kind: str, profile: dict | None = None, options: dict | None = None, signal=None
) -> dict:
    return {"status": "ok"}
`,
    })

    const additiveCheck = runCheckApiCompat({ repoRoot: dir })
    expect(additiveCheck.ok).toBe(true)
    expect(additiveCheck.breaking).toEqual([])
    expect(additiveCheck.additive.length).toBeGreaterThan(0)

    // --update succeeds on purely additive changes
    const additiveUpdate = runCheckApiCompat({ repoRoot: dir, update: true })
    expect(additiveUpdate.ok).toBe(true)
    expect(additiveUpdate.updated).toBe(true)

    // Breaking change: remove probeQuota from codexAdapter AND flip probe_quota to sync in Python
    writeFiles(dir, {
      "src/adapters/index.ts": `
export type QuotaStatus = "ok" | "unavailable" | "needs_auth"

export interface ProbeOptions {
  timeoutMs?: number
  cwd: string
  cacheNonZero?: boolean
}

export interface AdapterLike {
  readonly kind: string
  probeQuota?(profile: Record<string, unknown>, options?: ProbeOptions): Promise<QuotaStatus>
}

export function probeCliHelpSync(
  command: string,
  helpArgs: readonly string[],
  options?: ProbeOptions,
  extra?: boolean,
): string | undefined {
  return command + helpArgs.join("") + (options?.cwd ?? "") + String(extra ?? false)
}

export async function probeCliHelpAsync(
  command: string,
  helpArgs: readonly string[],
  options?: ProbeOptions,
): Promise<string | undefined> {
  return probeCliHelpSync(command, helpArgs, options)
}

export const codexAdapter: AdapterLike = {
  kind: "codex",
}
`,
      "python/src/exogent/adapters.py": `
def probe_cli_help_sync(
    command: str, help_args: list[str], *, timeout_ms: int | None = None, cache_non_zero: bool = True
) -> str | None:
    return command

async def probe_cli_help_async(
    command: str, help_args: list[str], *, timeout_ms: int | None = None
) -> str | None:
    return command

def probe_quota(
    adapter_or_kind: str, profile: dict | None = None, options: dict | None = None, signal=None
) -> dict:
    return {"status": "ok"}
`,
    })

    const baselineBefore = readFileSync(join(dir, "api-surface.json"), "utf8")

    // --update MUST refuse overwriting breaking change without --allow-breaking
    const refused = runCheckApiCompat({ repoRoot: dir, update: true })
    expect(refused.ok).toBe(false)
    expect(refused.updated).toBe(false)
    expect(refused.breaking.some(msg => msg.includes("codexAdapter.probeQuota"))).toBe(true)
    expect(refused.breaking.some(msg => msg.includes("probe_quota"))).toBe(true)
    expect(readFileSync(join(dir, "api-surface.json"), "utf8")).toBe(baselineBefore)

    // CLI invocation also exits 1 on --update without --allow-breaking and exits 0 with --allow-breaking
    let cliFailed = false
    try {
      execFileSync(process.execPath, [SCRIPT_PATH, "--repo", dir, "--update"], { encoding: "utf8", stdio: "pipe" })
    } catch (error) {
      cliFailed = true
      expect((error as { status?: number }).status).toBe(1)
    }
    expect(cliFailed).toBe(true)
    expect(readFileSync(join(dir, "api-surface.json"), "utf8")).toBe(baselineBefore)

    const allowedOut = execFileSync(
      process.execPath,
      [SCRIPT_PATH, "--repo", dir, "--update", "--allow-breaking"],
      { encoding: "utf8" },
    )
    expect(allowedOut).toContain("Updated API surface baseline")
    expect(readFileSync(join(dir, "api-surface.json"), "utf8")).not.toBe(baselineBefore)
  })

  it("fails closed when a declared package.json export subpath cannot resolve to a source file", () => {
    const dir = makeTempRepo()
    writeFiles(dir, {
      "package.json": JSON.stringify({
        name: "broken-pkg",
        type: "module",
        exports: {
          "./missing": { types: "./dist/missing.d.ts", import: "./dist/missing.js" },
        },
      }),
    })

    expect(() => extractTsApiSurface(dir)).toThrow(/could not be resolved/i)
  })

  it("extracts Python modules cleanly via extractPythonApiSurface and extractApiSurface", () => {
    const dir = createMinimalFixtureRepo()
    const py = extractPythonApiSurface(dir)
    expect(py.exogent?.probe_quota?.isAsync).toBe(true)
    expect(py["exogent.adapters"]?.probe_cli_help_sync?.isAsync).toBe(false)

    const full = extractApiSurface(dir)
    expect(full.schemaVersion).toBe(1)
    expect(Object.keys(full.typescript)).toEqual(["./adapters"])
    expect(Object.keys(full.python)).toEqual(["exogent", "exogent.adapters"])
  })

  it("catches real TS sync/async flips, enum narrowing, and skips non-TS .json exports", () => {
    const dir = createMinimalFixtureRepo()
    writeFiles(dir, {
      "package.json": JSON.stringify({
        name: "fixture-pkg",
        type: "module",
        exports: {
          "./adapters": { types: "./dist/adapters/index.d.ts", import: "./dist/adapters/index.js" },
          "./schemas/*.json": "./schemas/*.json",
          "./package.json": "./package.json",
        },
      }, null, 2),
      "src/adapters/index.ts": `
export enum Mode {
  Fast = "fast",
  Safe = "safe",
}

export function probeCliHelpSync(command: string, helpArgs: readonly string[]): string | undefined {
  return command + helpArgs.join("")
}

export const codexAdapter = {
  kind: "codex",
  async probeQuota(profile: Record<string, unknown>) {
    return profile
  },
}
`,
    })

    const baselineInit = runCheckApiCompat({ repoRoot: dir, update: true })
    expect(baselineInit.ok).toBe(true)
    expect(Object.keys(baselineInit.surface.typescript)).toEqual(["./adapters"])

    // Flip probeCliHelpSync to async, flip codexAdapter.probeQuota to sync, and remove Mode.Safe
    writeFiles(dir, {
      "src/adapters/index.ts": `
export enum Mode {
  Fast = "fast",
}

export async function probeCliHelpSync(command: string, helpArgs: readonly string[]): Promise<string | undefined> {
  return command + helpArgs.join("")
}

export const codexAdapter = {
  kind: "codex",
  probeQuota(profile: Record<string, unknown>) {
    return profile
  },
}
`,
    })

    const check = runCheckApiCompat({ repoRoot: dir })
    expect(check.ok).toBe(false)
    expect(check.breaking.some(msg => msg.includes("Mode") && msg.includes("Safe"))).toBe(true)
    expect(check.breaking.some(msg => msg.includes("probeCliHelpSync"))).toBe(true)
    expect(check.breaking.some(msg => msg.includes("codexAdapter.probeQuota"))).toBe(true)
  })
})
