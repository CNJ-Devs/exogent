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
  validateApiSurface,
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

function minimalTsConfig(): string {
  return JSON.stringify({
    compilerOptions: {
      target: "ES2022",
      module: "NodeNext",
      moduleResolution: "NodeNext",
      rootDir: "src",
      outDir: "dist",
      lib: ["ES2022"],
      types: [],
      strict: true,
      noEmit: true,
      skipLibCheck: true,
    },
    include: ["src"],
  }, null, 2)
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
    "tsconfig.build.json": minimalTsConfig(),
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
        QuotaStatus: { kind: "type", hasValue: false, members: ['"ok"', '"unavailable"'] },
        ProbeOptions: {
          kind: "interface",
          hasValue: false,
          properties: {
            cwd: { optional: false },
            timeoutMs: { optional: true },
          },
        },
        probeCliHelpSync: {
          kind: "function",
          hasValue: true,
          signatures: [{
            minArgs: 2,
            maxArgs: 3,
            isAsync: false,
            asyncMode: "sync",
            params: [
              { optional: false, rest: false, type: "string" },
              { optional: false, rest: false, type: "readonly string[]" },
              { optional: true, rest: false, type: "ProbeOptions" },
            ],
            returnType: "string | undefined",
          }],
        },
        codexAdapter: {
          kind: "variable",
          hasValue: true,
          properties: {
            kind: { optional: false },
            probeQuota: {
              optional: false,
              signatures: [{
                minArgs: 1,
                maxArgs: 2,
                isAsync: true,
                asyncMode: "async",
                params: [
                  { optional: false, rest: false, type: "Record<string, unknown>" },
                  { optional: true, rest: false, type: "ProbeOptions" },
                ],
                returnType: "Promise<QuotaStatus>",
              }],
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
          params: [
            { name: "command", kind: "pos_or_kw", hasDefault: false },
            { name: "help_args", kind: "pos_or_kw", hasDefault: false },
            { name: "timeout_ms", kind: "kwonly", hasDefault: true },
          ],
          minPosArgs: 2,
          maxPosArgs: 2,
          requiredKwOnlyArgs: [],
          acceptedArgs: ["command", "help_args", "timeout_ms"],
          hasVarArgs: false,
          hasKwargs: false,
        },
        probe_quota: {
          kind: "async_function",
          isAsync: true,
          params: [
            { name: "adapter_or_kind", kind: "pos_or_kw", hasDefault: false },
            { name: "profile", kind: "pos_or_kw", hasDefault: true },
            { name: "options", kind: "pos_or_kw", hasDefault: true },
          ],
          minPosArgs: 1,
          maxPosArgs: 3,
          requiredKwOnlyArgs: [],
          acceptedArgs: ["adapter_or_kind", "options", "profile"],
          hasVarArgs: false,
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
    // Allow additive evolution on feature branches (e.g. adding probeCliHelpAsync) without breaking npm test.
    expect(result.ok).toBe(true)
    expect(result.breaking).toEqual([])

    const tsAdapters = result.surface.typescript["./adapters"]
    expect(tsAdapters).toBeDefined()
    expect(tsAdapters?.probeCliHelpSync).toMatchObject({
      kind: "function",
      hasValue: true,
      signatures: [expect.objectContaining({ isAsync: false, asyncMode: "sync", minArgs: 2, maxArgs: 3 })],
    })
    expect(tsAdapters?.codexAdapter?.properties?.probeQuota).toMatchObject({
      optional: false,
      signatures: [expect.objectContaining({ isAsync: true, asyncMode: "async", minArgs: 1, maxArgs: 2 })],
    })

    const tsContracts = result.surface.typescript["./contracts"]
    expect(tsContracts?.JsonValue?.unionMembers).toContain("boolean")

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
    expect(pyRoot?.Session?.constructor).toMatchObject({
      minPosArgs: 2,
      maxPosArgs: 2,
    })
    expect(pyRoot?.AgentEvent?.unionMembers).toContain("TurnCompleted")
  })
})

describe("compareApiSurfaces pure monotonic compatibility rules", () => {
  it("passes on purely additive TS and Python changes", () => {
    const base = makeBaseSurface()
    const next = cloneSurface(base)

    // Additive TS: add async sibling alongside sync export
    next.typescript["./adapters"]!.probeCliHelpAsync = {
      kind: "function",
      hasValue: true,
      signatures: [{
        minArgs: 2,
        maxArgs: 3,
        isAsync: true,
        asyncMode: "async",
        params: [
          { optional: false, rest: false, type: "string" },
          { optional: false, rest: false, type: "readonly string[]" },
          { optional: true, rest: false, type: "ProbeOptions" },
        ],
        returnType: "Promise<string | undefined>",
      }],
    }
    // Additive TS: add optional parameter (maxArgs increases while minArgs stays the same)
    next.typescript["./adapters"]!.probeCliHelpSync!.signatures![0]!.maxArgs = 4
    next.typescript["./adapters"]!.probeCliHelpSync!.signatures![0]!.params.push({
      optional: true,
      rest: false,
      type: "boolean",
    })
    // Additive TS: add optional interface property
    next.typescript["./adapters"]!.ProbeOptions!.properties!.signal = { optional: true }
    // Additive TS: add new property/method on exported runtime adapter object (concrete value object)
    next.typescript["./adapters"]!.codexAdapter!.properties!.newRuntimeFlag = { optional: false }
    // Additive TS: add union literal member
    ;(next.typescript["./adapters"]!.QuotaStatus!.members as string[]).push('"needs_auth"')
    // Additive TS: add new subpath
    next.typescript["./telemetry"] = {
      emitMetric: {
        kind: "function",
        hasValue: true,
        signatures: [{
          minArgs: 1,
          maxArgs: 1,
          isAsync: false,
          asyncMode: "sync",
          params: [{ optional: false, rest: false, type: "string" }],
          returnType: "void",
        }],
      },
    }
    // Additive Python: add async def sibling and optional parameter with default
    next.python.exogent!.probe_cli_help_async = {
      kind: "async_function",
      isAsync: true,
      params: [
        { name: "command", kind: "pos_or_kw", hasDefault: false },
        { name: "help_args", kind: "pos_or_kw", hasDefault: false },
        { name: "timeout_ms", kind: "kwonly", hasDefault: true },
      ],
      minPosArgs: 2,
      maxPosArgs: 2,
      requiredKwOnlyArgs: [],
      acceptedArgs: ["command", "help_args", "timeout_ms"],
      hasVarArgs: false,
      hasKwargs: false,
    }
    next.python.exogent!.probe_quota!.maxPosArgs = 4
    next.python.exogent!.probe_quota!.params!.push({ name: "signal", kind: "pos_or_kw", hasDefault: true })
    next.python.exogent!.probe_quota!.acceptedArgs!.push("signal")

    const diff = compareApiSurfaces(base, next)
    expect(diff.ok).toBe(true)
    expect(diff.breaking).toEqual([])
    expect(diff.additive.length).toBeGreaterThanOrEqual(8)
  })

  it("fails when deleting probeCliHelpSync or flipping sync to async or mixed", () => {
    const base = makeBaseSurface()

    const deleted = cloneSurface(base)
    delete deleted.typescript["./adapters"]!.probeCliHelpSync
    const delDiff = compareApiSurfaces(base, deleted)
    expect(delDiff.ok).toBe(false)
    expect(delDiff.breaking.some(msg => msg.includes("probeCliHelpSync") && msg.includes("removed"))).toBe(true)

    const flipped = cloneSurface(base)
    flipped.typescript["./adapters"]!.probeCliHelpSync!.signatures![0]!.isAsync = true
    flipped.typescript["./adapters"]!.probeCliHelpSync!.signatures![0]!.asyncMode = "async"
    const flipDiff = compareApiSurfaces(base, flipped)
    expect(flipDiff.ok).toBe(false)
    expect(flipDiff.breaking.some(msg => msg.includes("probeCliHelpSync"))).toBe(true)

    const mixed = cloneSurface(base)
    mixed.typescript["./adapters"]!.codexAdapter!.properties!.probeQuota!.signatures![0]!.asyncMode = "mixed"
    mixed.typescript["./adapters"]!.codexAdapter!.properties!.probeQuota!.signatures![0]!.isAsync = false
    expect(compareApiSurfaces(base, mixed).ok).toBe(false)
  })

  it("fails when increasing minArgs, dropping an optional param, or changing param/return types incompatibly", () => {
    const base = makeBaseSurface()

    const moreRequired = cloneSurface(base)
    moreRequired.typescript["./adapters"]!.probeCliHelpSync!.signatures![0]!.minArgs = 3
    expect(compareApiSurfaces(base, moreRequired).ok).toBe(false)

    const fewerOptional = cloneSurface(base)
    fewerOptional.typescript["./adapters"]!.probeCliHelpSync!.signatures![0]!.maxArgs = 2
    fewerOptional.typescript["./adapters"]!.probeCliHelpSync!.signatures![0]!.params.pop()
    expect(compareApiSurfaces(base, fewerOptional).ok).toBe(false)

    const incompatibleParam = cloneSurface(base)
    incompatibleParam.typescript["./adapters"]!.probeCliHelpSync!.signatures![0]!.params[0]!.type = "number"
    expect(compareApiSurfaces(base, incompatibleParam).ok).toBe(false)

    const incompatibleReturn = cloneSurface(base)
    incompatibleReturn.typescript["./adapters"]!.probeCliHelpSync!.signatures![0]!.returnType = "number"
    expect(compareApiSurfaces(base, incompatibleReturn).ok).toBe(false)
  })

  it("fails when removing an interface property, tightening optional -> required, adding a new required property, or removing a union member", () => {
    const base = makeBaseSurface()

    const propRemoved = cloneSurface(base)
    delete propRemoved.typescript["./adapters"]!.ProbeOptions!.properties!.timeoutMs
    expect(compareApiSurfaces(base, propRemoved).ok).toBe(false)

    const propRequired = cloneSurface(base)
    propRequired.typescript["./adapters"]!.ProbeOptions!.properties!.timeoutMs!.optional = false
    const reqDiff = compareApiSurfaces(base, propRequired)
    expect(reqDiff.ok).toBe(false)
    expect(reqDiff.breaking.some(msg => msg.includes("timeoutMs") && msg.includes("optional to required"))).toBe(true)

    const newRequiredProp = cloneSurface(base)
    newRequiredProp.typescript["./adapters"]!.ProbeOptions!.properties!.mustProvide = { optional: false }
    const newReqDiff = compareApiSurfaces(base, newRequiredProp)
    expect(newReqDiff.ok).toBe(false)
    expect(newReqDiff.breaking.some(msg => msg.includes("mustProvide") && msg.includes("required"))).toBe(true)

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
    methodFlipped.typescript["./adapters"]!.codexAdapter!.properties!.probeQuota!.signatures![0]!.asyncMode = "sync"
    const flipDiff = compareApiSurfaces(base, methodFlipped)
    expect(flipDiff.ok).toBe(false)
    expect(flipDiff.breaking.some(msg => msg.includes("codexAdapter.probeQuota"))).toBe(true)
  })

  it("fails closed on malformed baselines such as {} in both validateApiSurface and compareApiSurfaces", () => {
    const valid = makeBaseSurface()
    expect(validateApiSurface({})).not.toEqual([])
    expect(validateApiSurface({ schemaVersion: 2, typescript: {}, python: {} })).not.toEqual([])

    const diff = compareApiSurfaces({} as unknown as ApiSurface, valid)
    expect(diff.ok).toBe(false)
    expect(diff.breaking.length).toBeGreaterThan(0)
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
    pyNewReqKw.python.exogent!.probe_cli_help_sync!.params![2]!.hasDefault = false
    expect(compareApiSurfaces(base, pyNewReqKw).ok).toBe(false)

    const pyRemovedKwargName = cloneSurface(base)
    pyRemovedKwargName.python.exogent!.probe_quota!.params = [
      { name: "adapter_or_kind", kind: "pos_or_kw", hasDefault: false },
      { name: "profile", kind: "pos_or_kw", hasDefault: true },
    ]
    pyRemovedKwargName.python.exogent!.probe_quota!.maxPosArgs = 2
    pyRemovedKwargName.python.exogent!.probe_quota!.acceptedArgs = ["adapter_or_kind", "profile"]
    expect(compareApiSurfaces(base, pyRemovedKwargName).ok).toBe(false)
  })
})

describe("real TS + Python fixture extraction and P1/P2 edge cases", () => {
  it("extracts real TS and Python fixtures and enforces CLI --update safety", () => {
    const dir = createMinimalFixtureRepo()
    const initial = runCheckApiCompat({ repoRoot: dir, update: true })
    expect(initial.ok).toBe(true)
    expect(initial.updated).toBe(true)

    expect(initial.surface.typescript["./adapters"]?.probeCliHelpSync?.signatures?.[0]).toMatchObject({
      isAsync: false,
      asyncMode: "sync",
      minArgs: 2,
      maxArgs: 3,
    })
    expect(initial.surface.typescript["./adapters"]?.codexAdapter?.properties?.probeQuota?.signatures?.[0]).toMatchObject({
      isAsync: true,
      asyncMode: "async",
      minArgs: 1,
      maxArgs: 2,
    })
    expect(initial.surface.python.exogent?.probe_quota).toMatchObject({
      kind: "async_function",
      isAsync: true,
      minPosArgs: 1,
      maxPosArgs: 3,
    })

    // Purely additive change on both TS and Python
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

    const refused = runCheckApiCompat({ repoRoot: dir, update: true })
    expect(refused.ok).toBe(false)
    expect(refused.updated).toBe(false)
    expect(refused.breaking.some(msg => msg.includes("codexAdapter.probeQuota"))).toBe(true)
    expect(refused.breaking.some(msg => msg.includes("probe_quota"))).toBe(true)
    expect(readFileSync(join(dir, "api-surface.json"), "utf8")).toBe(baselineBefore)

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

  it("P1-1: fails when a runtime export is narrowed to a type-only export (export -> export type)", () => {
    const dir = makeTempRepo()
    writeFiles(dir, {
      "package.json": JSON.stringify({
        name: "type-only-pkg",
        type: "module",
        exports: { "./adapters": { types: "./dist/adapters/index.d.ts", import: "./dist/adapters/index.js" } },
      }),
      "tsconfig.build.json": minimalTsConfig(),
      "src/adapters/probe.ts": `export function stripAnsi(text: string): string { return text }`,
      "src/adapters/index.ts": `export { stripAnsi } from "./probe.js"`,
    })

    const init = runCheckApiCompat({ repoRoot: dir, update: true })
    expect(init.ok).toBe(true)
    expect(init.surface.typescript["./adapters"]?.stripAnsi?.hasValue).toBe(true)

    writeFiles(dir, {
      "src/adapters/index.ts": `export type { stripAnsi } from "./probe.js"`,
    })
    const check = runCheckApiCompat({ repoRoot: dir })
    expect(check.ok).toBe(false)
    expect(check.breaking.some(msg => msg.includes("stripAnsi") && msg.includes("type-only"))).toBe(true)
  })

  it("P1-2 & P2-2: catches overload deletion, param/return mismatch, Promise|T mixed drift, and tuple rest narrowing", () => {
    const dir = makeTempRepo()
    writeFiles(dir, {
      "package.json": JSON.stringify({
        name: "overload-pkg",
        type: "module",
        exports: { ".": { types: "./dist/index.d.ts", import: "./dist/index.js" } },
      }),
      "tsconfig.build.json": minimalTsConfig(),
      "src/index.ts": `
export function format(x: string): string
export function format(x: number): number
export function format(x: string | number): string | number {
  return x
}

export function fetchStatus(): Promise<string> {
  return Promise.resolve("ok")
}

export function tupleRest(...args: [string, number?]): string {
  return args[0]
}
`,
    })

    const init = runCheckApiCompat({ repoRoot: dir, update: true })
    expect(init.ok).toBe(true)
    expect(init.surface.typescript["."]?.format?.signatures?.length).toBe(2)
    expect(init.surface.typescript["."]?.tupleRest?.signatures?.[0]).toMatchObject({
      minArgs: 1,
      maxArgs: 2,
    })

    // Adding a new overload passes as additive
    writeFiles(dir, {
      "src/index.ts": `
export function format(x: string): string
export function format(x: number): number
export function format(x: boolean): boolean
export function format(x: string | number | boolean): string | number | boolean {
  return x
}

export function fetchStatus(): Promise<string> {
  return Promise.resolve("ok")
}

export function tupleRest(...args: [string, number?]): string {
  return args[0]
}
`,
    })
    const addedOverload = runCheckApiCompat({ repoRoot: dir })
    expect(addedOverload.ok).toBe(true)
    expect(addedOverload.additive.some(msg => msg.includes("format"))).toBe(true)

    // Removing the string overload, changing Promise<string> -> Promise<string> | string, and tightening tuple rest MUST FAIL
    writeFiles(dir, {
      "src/index.ts": `
export function format(x: number): number {
  return x
}

export function fetchStatus(): Promise<string> | string {
  return "ok"
}

export function tupleRest(...args: [string, number]): string {
  return args[0]
}
`,
    })
    const broken = runCheckApiCompat({ repoRoot: dir })
    expect(broken.ok).toBe(false)
    expect(broken.breaking.some(msg => msg.includes("format"))).toBe(true)
    expect(broken.breaking.some(msg => msg.includes("fetchStatus"))).toBe(true)
    expect(broken.breaking.some(msg => msg.includes("tupleRest"))).toBe(true)
  })

  it("P1-3: extracts recursive union aliases (JsonValue) and fails when removing a constituent like boolean", () => {
    const dir = makeTempRepo()
    writeFiles(dir, {
      "package.json": JSON.stringify({
        name: "recursive-union-pkg",
        type: "module",
        exports: { ".": { types: "./dist/index.d.ts", import: "./dist/index.js" } },
      }),
      "tsconfig.build.json": minimalTsConfig(),
      "src/index.ts": `
export type JsonValue = null | boolean | number | string | readonly JsonValue[] | { [key: string]: JsonValue }
`,
    })

    const init = runCheckApiCompat({ repoRoot: dir, update: true })
    expect(init.ok).toBe(true)
    expect(init.surface.typescript["."]?.JsonValue?.unionMembers).toContain("boolean")

    writeFiles(dir, {
      "src/index.ts": `
export type JsonValue = null | number | string | readonly JsonValue[] | { [key: string]: JsonValue }
`,
    })
    const check = runCheckApiCompat({ repoRoot: dir })
    expect(check.ok).toBe(false)
    expect(check.breaking.some(msg => msg.includes("JsonValue") && msg.includes("boolean"))).toBe(true)
  })

  it("P1-4 & P2-5: rejects new required fields on TS interfaces and Python TypedDicts (including Required/NotRequired)", () => {
    const dir = makeTempRepo()
    writeFiles(dir, {
      "package.json": JSON.stringify({
        name: "required-fields-pkg",
        type: "module",
        exports: { ".": { types: "./dist/index.d.ts", import: "./dist/index.js" } },
      }),
      "tsconfig.build.json": minimalTsConfig(),
      "src/index.ts": `
export interface Config {
  name: string
  timeoutMs?: number
}
export const runtimeAdapter = {
  kind: "demo",
}
`,
      "python/src/exogent/__init__.py": `
from .contracts import AgentEvent, PartialCfg, StrictCfg

__all__ = ["AgentEvent", "PartialCfg", "StrictCfg"]
`,
      "python/src/exogent/contracts.py": `
from typing import NotRequired, Required, TypedDict, Union

class StrictCfg(TypedDict):
    name: str
    optional_tag: NotRequired[str]

class PartialCfg(TypedDict, total=False):
    must_set: Required[str]
    hint: str

class EventA(TypedDict):
    type: str

class EventB(TypedDict):
    type: str

AgentEvent = Union[EventA, EventB]
`,
    })

    const init = runCheckApiCompat({ repoRoot: dir, update: true })
    expect(init.ok).toBe(true)
    expect(init.surface.python.exogent?.StrictCfg?.fields).toEqual({
      name: { optional: false },
      optional_tag: { optional: true },
    })
    expect(init.surface.python.exogent?.PartialCfg?.fields).toEqual({
      hint: { optional: true },
      must_set: { optional: false },
    })
    expect(init.surface.python.exogent?.AgentEvent?.unionMembers).toEqual(["EventA", "EventB"])

    // Additive: optional TS field, new runtime adapter prop, optional TypedDict field, new union member
    writeFiles(dir, {
      "src/index.ts": `
export interface Config {
  name: string
  timeoutMs?: number
  retries?: number
}
export const runtimeAdapter = {
  kind: "demo",
  extraFeature: true,
}
`,
      "python/src/exogent/contracts.py": `
from typing import NotRequired, Required, TypedDict, Union

class StrictCfg(TypedDict):
    name: str
    optional_tag: NotRequired[str]
    extra_opt: NotRequired[int]

class PartialCfg(TypedDict, total=False):
    must_set: Required[str]
    hint: str
    extra_hint: str

class EventA(TypedDict):
    type: str

class EventB(TypedDict):
    type: str

class EventC(TypedDict):
    type: str

AgentEvent = EventA | EventB | EventC
`,
    })
    expect(runCheckApiCompat({ repoRoot: dir }).ok).toBe(true)

    // Breaking: new required TS interface field, new required TypedDict field, narrowed Python Union
    writeFiles(dir, {
      "src/index.ts": `
export interface Config {
  name: string
  timeoutMs?: number
  newRequired: string
}
export const runtimeAdapter = {
  kind: "demo",
}
`,
      "python/src/exogent/contracts.py": `
from typing import NotRequired, Required, TypedDict, Union

class StrictCfg(TypedDict):
    name: str
    optional_tag: NotRequired[str]
    new_required: str

class PartialCfg(TypedDict, total=False):
    must_set: Required[str]
    hint: str

class EventA(TypedDict):
    type: str

class EventB(TypedDict):
    type: str

AgentEvent = Union[EventA]
`,
    })
    const broken = runCheckApiCompat({ repoRoot: dir })
    expect(broken.ok).toBe(false)
    expect(broken.breaking.some(msg => msg.includes("Config.newRequired") && msg.includes("required"))).toBe(true)
    expect(broken.breaking.some(msg => msg.includes("StrictCfg.new_required") && msg.includes("required"))).toBe(true)
    expect(broken.breaking.some(msg => msg.includes("AgentEvent") && msg.includes("EventB"))).toBe(true)
  })

  it("P1-5 & P2-4 & P2-5: catches Python __init__ regressions, param swaps, pos_or_kw -> posonly with **kw, and __all__ mutations", () => {
    const dir = makeTempRepo()
    writeFiles(dir, {
      "package.json": JSON.stringify({ name: "py-only-pkg", type: "module" }),
      "tsconfig.build.json": minimalTsConfig(),
      "src/placeholder.ts": "export const ok = true\n",
      "python/src/exogent/__init__.py": `
from .session import Session, accept_kw, swap_test

__all__ = ["Session"]
__all__.append("swap_test")
__all__.extend(["accept_kw", "temp_removed"])
__all__.remove("temp_removed")
`,
      "python/src/exogent/session.py": `
class Session:
    def __init__(self, config, candidate):
        self.config = config
        self.candidate = candidate

def swap_test(x, y=None):
    return (x, y)

def accept_kw(x, **kw):
    return (x, kw)
`,
    })

    const init = runCheckApiCompat({ repoRoot: dir, update: true })
    expect(init.ok).toBe(true)
    expect(Object.keys(init.surface.python.exogent ?? {}).sort()).toEqual(["Session", "accept_kw", "swap_test"])
    expect(init.surface.python.exogent?.Session?.constructor).toMatchObject({ minPosArgs: 2, maxPosArgs: 2 })

    // Break __init__ (3rd required arg), swap swap_test(x, y=None) -> (y, x=None), tighten accept_kw(x, **kw) -> (x, /, **kw)
    writeFiles(dir, {
      "python/src/exogent/session.py": `
class Session:
    def __init__(self, config, candidate, required_third):
        self.config = config
        self.candidate = candidate
        self.required_third = required_third

def swap_test(y, x=None):
    return (x, y)

def accept_kw(x, /, **kw):
    return (x, kw)
`,
    })
    const broken = runCheckApiCompat({ repoRoot: dir })
    expect(broken.ok).toBe(false)
    expect(broken.breaking.some(msg => msg.includes("Session.__init__") && msg.includes("minPosArgs"))).toBe(true)
    expect(broken.breaking.some(msg => msg.includes("swap_test") && msg.includes("index 0"))).toBe(true)
    expect(broken.breaking.some(msg => msg.includes("accept_kw") && msg.includes("positional-only"))).toBe(true)

    // Dynamic unsupported __all__ mutation fails closed
    writeFiles(dir, {
      "python/src/exogent/__init__.py": `
__all__ = []
__all__.extend(list_dynamic())
`,
    })
    expect(() => extractPythonApiSurface(dir)).toThrow()
  })

  it("P1-6: fails closed on malformed existing baseline ({}) during both check and --update unless --allow-breaking", () => {
    const dir = createMinimalFixtureRepo()
    writeFiles(dir, { "api-surface.json": "{}\n" })

    const check = runCheckApiCompat({ repoRoot: dir })
    expect(check.ok).toBe(false)
    expect(check.breaking.length).toBeGreaterThan(0)

    const updateRefused = runCheckApiCompat({ repoRoot: dir, update: true })
    expect(updateRefused.ok).toBe(false)
    expect(updateRefused.updated).toBe(false)
    expect(readFileSync(join(dir, "api-surface.json"), "utf8")).toBe("{}\n")

    const updateForced = runCheckApiCompat({ repoRoot: dir, update: true, allowBreaking: true })
    expect(updateForced.ok).toBe(true)
    expect(updateForced.updated).toBe(true)
    expect(runCheckApiCompat({ repoRoot: dir }).ok).toBe(true)
  })

  it("P2-1: fails closed when types/import targets diverge or resolve outside tsconfig.build.json", () => {
    const dir = makeTempRepo()
    writeFiles(dir, {
      "package.json": JSON.stringify({
        name: "mismatched-exports",
        type: "module",
        exports: {
          "./a": { types: "./dist/a.d.ts", import: "./dist/b.js" },
        },
      }),
      "tsconfig.build.json": minimalTsConfig(),
      "src/a.ts": "export const a = 1\n",
      "src/b.ts": "export const b = 2\n",
    })
    expect(() => extractTsApiSurface(dir)).toThrow(/inconsistent targets/i)

    const dirExcluded = makeTempRepo()
    writeFiles(dirExcluded, {
      "package.json": JSON.stringify({
        name: "excluded-export",
        type: "module",
        exports: {
          "./secret": { types: "./dist/secret.d.ts", import: "./dist/secret.js" },
        },
      }),
      "tsconfig.build.json": JSON.stringify({
        compilerOptions: {
          target: "ES2022",
          module: "NodeNext",
          moduleResolution: "NodeNext",
          rootDir: "src",
          outDir: "dist",
          types: [],
          strict: true,
        },
        include: ["src"],
        exclude: ["src/secret.ts"],
      }),
      "src/index.ts": "export const ok = 1\n",
      "src/secret.ts": "export const secret = 2\n",
    })
    expect(() => extractTsApiSurface(dirExcluded)).toThrow(/not included in/i)

    const dirMissing = makeTempRepo()
    writeFiles(dirMissing, {
      "package.json": JSON.stringify({
        name: "broken-pkg",
        type: "module",
        exports: {
          "./missing": { types: "./dist/missing.d.ts", import: "./dist/missing.js" },
        },
      }),
      "tsconfig.build.json": minimalTsConfig(),
      "src/index.ts": "export const ok = 1\n",
    })
    expect(() => extractTsApiSurface(dirMissing)).toThrow(/could not be resolved/i)
  })

  it("P2-3: resolves computed literal method names on exported objects and catches sync/async flips and enum narrowing", () => {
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

const QUOTA_KEY = "probeQuota" as const

export function probeCliHelpSync(command: string, helpArgs: readonly string[]): string | undefined {
  return command + helpArgs.join("")
}

export const codexAdapter = {
  kind: "codex",
  async [QUOTA_KEY](profile: Record<string, unknown>) {
    return profile
  },
  ["listModels"]: async () => [] as string[],
}
`,
    })

    const baselineInit = runCheckApiCompat({ repoRoot: dir, update: true })
    expect(baselineInit.ok).toBe(true)
    expect(Object.keys(baselineInit.surface.typescript)).toEqual(["./adapters"])
    expect(baselineInit.surface.typescript["./adapters"]?.codexAdapter?.properties?.probeQuota?.signatures?.[0]).toMatchObject({
      asyncMode: "async",
      isAsync: true,
    })
    expect(baselineInit.surface.typescript["./adapters"]?.codexAdapter?.properties?.listModels?.signatures?.[0]).toMatchObject({
      asyncMode: "async",
      isAsync: true,
    })

    // Flip probeCliHelpSync to async, flip computed probeQuota to sync, and remove Mode.Safe
    writeFiles(dir, {
      "src/adapters/index.ts": `
export enum Mode {
  Fast = "fast",
}

const QUOTA_KEY = "probeQuota" as const

export async function probeCliHelpSync(command: string, helpArgs: readonly string[]): Promise<string | undefined> {
  return command + helpArgs.join("")
}

export const codexAdapter = {
  kind: "codex",
  [QUOTA_KEY](profile: Record<string, unknown>) {
    return profile
  },
  ["listModels"]: async () => [] as string[],
}
`,
    })

    const check = runCheckApiCompat({ repoRoot: dir })
    expect(check.ok).toBe(false)
    expect(check.breaking.some(msg => msg.includes("Mode") && msg.includes("Safe"))).toBe(true)
    expect(check.breaking.some(msg => msg.includes("probeCliHelpSync"))).toBe(true)
    expect(check.breaking.some(msg => msg.includes("codexAdapter.probeQuota"))).toBe(true)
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

  it("handles callable type aliases with properties, mixed union widening, static computed class members, and Python partial/alias/dataclass fields", () => {
    const dir = makeTempRepo()
    writeFiles(dir, {
      "package.json": JSON.stringify({
        name: "parity-pkg",
        type: "module",
        exports: { ".": { types: "./dist/index.d.ts", import: "./dist/index.js" } },
      }),
      "tsconfig.build.json": minimalTsConfig(),
      "src/index.ts": `
export type Status = "a" | "b"

export type CallableWithProps = {
  (input: string): Promise<number>
  version: string
  reset(): void
}

export interface HostAdapter {
  probeQuota?(profile: Record<string, unknown>): Promise<Status>
}

const STATIC_KEY = "fromJson" as const

export class Driver {
  static [STATIC_KEY](raw: string): Driver {
    return new Driver()
  }
  static ["ping"](): Promise<boolean> {
    return Promise.resolve(true)
  }
}
`,
      "python/src/exogent/__init__.py": `
from .mod import Cfg, PyStatus, bound_probe, probe_alias, probe_fn

__all__ = ["Cfg", "PyStatus", "bound_probe", "probe_alias", "probe_fn"]
`,
      "python/src/exogent/mod.py": `
from dataclasses import dataclass, field
from functools import partial
from typing import Literal

PyStatus = Literal["a", "b"]

async def probe_fn(adapter: str, profile: dict | None = None, options: dict | None = None) -> dict:
    return {"adapter": adapter}

probe_alias = probe_fn
bound_probe = partial(probe_fn, "codex")

@dataclass
class Cfg:
    name: str = field(repr=False)
    tags: list[str] = field(default_factory=list)

    @property
    def label(self) -> str:
        return self.name
`,
    })

    const init = runCheckApiCompat({ repoRoot: dir, update: true })
    expect(init.ok).toBe(true)

    const tsRoot = init.surface.typescript["."]!
    expect(tsRoot.CallableWithProps?.signatures?.[0]).toMatchObject({ asyncMode: "async", minArgs: 1, maxArgs: 1 })
    expect(tsRoot.CallableWithProps?.properties?.version).toEqual({ optional: false })
    expect(tsRoot.CallableWithProps?.properties?.reset?.signatures?.[0]).toMatchObject({ asyncMode: "sync", minArgs: 0, maxArgs: 0 })
    expect(tsRoot.HostAdapter?.properties?.probeQuota?.signatures?.[0]).toMatchObject({ asyncMode: "async", minArgs: 1, maxArgs: 1 })
    expect(tsRoot.Driver?.staticMethods?.fromJson?.signatures?.[0]).toMatchObject({ asyncMode: "sync", minArgs: 1, maxArgs: 1 })
    expect(tsRoot.Driver?.staticMethods?.ping?.signatures?.[0]).toMatchObject({ asyncMode: "async", minArgs: 0, maxArgs: 0 })

    const pyRoot = init.surface.python.exogent!
    expect(pyRoot.probe_alias).toMatchObject({ kind: "async_function", isAsync: true, minPosArgs: 1, maxPosArgs: 3 })
    expect(pyRoot.bound_probe).toMatchObject({ kind: "async_function", isAsync: true, minPosArgs: 0, maxPosArgs: 2 })
    expect(pyRoot.Cfg?.fields).toEqual({
      name: { optional: false },
      tags: { optional: true },
    })
    expect(pyRoot.Cfg?.properties).toEqual(["label"])

    // Additive: widen TS "a" | "b" to "a" | "b" | number AND Python Literal["a", "b"] to Literal["a", "b"] | None
    writeFiles(dir, {
      "src/index.ts": `
export type Status = "a" | "b" | number

export type CallableWithProps = {
  (input: string): Promise<number>
  version: string
  reset(): void
}

export interface HostAdapter {
  probeQuota?(profile: Record<string, unknown>): Promise<Status>
}

const STATIC_KEY = "fromJson" as const

export class Driver {
  static [STATIC_KEY](raw: string): Driver {
    return new Driver()
  }
  static ["ping"](): Promise<boolean> {
    return Promise.resolve(true)
  }
}
`,
      "python/src/exogent/mod.py": `
from dataclasses import dataclass, field
from functools import partial
from typing import Literal

PyStatus = Literal["a", "b"] | None

async def probe_fn(adapter: str, profile: dict | None = None, options: dict | None = None) -> dict:
    return {"adapter": adapter}

probe_alias = probe_fn
bound_probe = partial(probe_fn, "codex")

@dataclass
class Cfg:
    name: str = field(repr=False)
    tags: list[str] = field(default_factory=list)

    @property
    def label(self) -> str:
        return self.name
`,
    })
    const widened = runCheckApiCompat({ repoRoot: dir })
    expect(widened.ok).toBe(true)
    expect(widened.breaking).toEqual([])
    expect(widened.additive.some(msg => msg.includes("Status") && msg.includes("number"))).toBe(true)
    expect(widened.additive.some(msg => msg.includes("PyStatus") && msg.includes("None"))).toBe(true)

    // Breaking: remove static computed method, flip HostAdapter.probeQuota sync, flip probe_alias sync, add required dataclass field
    writeFiles(dir, {
      "src/index.ts": `
export type Status = "a" | "b" | number

export type CallableWithProps = {
  (input: string): number
  version: string
}

export interface HostAdapter {
  probeQuota?(profile: Record<string, unknown>): Status
}

export class Driver {
  static ["ping"](): Promise<boolean> {
    return Promise.resolve(true)
  }
}
`,
      "python/src/exogent/mod.py": `
from dataclasses import dataclass, field
from functools import partial
from typing import Literal

PyStatus = Literal["a", "b"] | None

def probe_fn(adapter: str, profile: dict | None = None, options: dict | None = None) -> dict:
    return {"adapter": adapter}

probe_alias = probe_fn
bound_probe = partial(probe_fn, "codex")

@dataclass
class Cfg:
    name: str = field(repr=False)
    tags: list[str] = field(default_factory=list)
    must_pass: int = field(repr=False)

    @property
    def label(self) -> str:
        return self.name
`,
    })
    const broken = runCheckApiCompat({ repoRoot: dir })
    expect(broken.ok).toBe(false)
    expect(broken.breaking.some(msg => msg.includes("CallableWithProps.reset"))).toBe(true)
    expect(broken.breaking.some(msg => msg.includes("HostAdapter.probeQuota"))).toBe(true)
    expect(broken.breaking.some(msg => msg.includes("Driver.static.fromJson"))).toBe(true)
    expect(broken.breaking.some(msg => msg.includes("probe_alias"))).toBe(true)
    expect(broken.breaking.some(msg => msg.includes("bound_probe"))).toBe(true)
    expect(broken.breaking.some(msg => msg.includes("Cfg.must_pass") && msg.includes("required"))).toBe(true)
  })
})
