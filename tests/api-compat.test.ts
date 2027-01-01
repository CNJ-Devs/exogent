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
  type PyFunctionSignature,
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
      declaration: true,
      lib: ["ES2022"],
      types: [],
      strict: true,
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
    typescriptConditions: {
      "./adapters": ["import", "types"],
    },
    typescript: {
      "./adapters": {
        QuotaStatus: { kind: "type", hasValue: false, members: ['"ok"', '"unavailable"'] },
        ProbeOptions: {
          kind: "interface",
          hasValue: false,
          properties: {
            cwd: { optional: false, readonly: false, type: "string" },
            timeoutMs: { optional: true, readonly: false, type: "number | undefined" },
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
            kind: { optional: false, readonly: true, type: "string" },
            probeQuota: {
              optional: false,
              readonly: false,
              type: "((profile: Record<string, unknown>, options?: ProbeOptions) => Promise<QuotaStatus>) | undefined",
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
          execMode: "sync",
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
          execMode: "async",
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
  it("matches committed api-surface.json with zero breaking diffs and preserves minimum key TS and Python contracts", () => {
    const result = runCheckApiCompat({ repoRoot: REPO_ROOT })
    // Allow purely additive evolution (new exports or extra optional args) without forcing immediate baseline churn.
    expect(result.ok).toBe(true)
    expect(result.breaking).toEqual([])

    const tsAdapters = result.surface.typescript["./adapters"]
    expect(tsAdapters).toBeDefined()
    const probeSig = tsAdapters?.probeCliHelpSync?.signatures?.[0]
    expect(tsAdapters?.probeCliHelpSync?.kind).toBe("function")
    expect(tsAdapters?.probeCliHelpSync?.hasValue).toBe(true)
    expect(probeSig?.asyncMode).toBe("sync")
    expect(probeSig?.isAsync).toBe(false)
    expect(probeSig?.minArgs).toBeLessThanOrEqual(2)
    expect(probeSig?.maxArgs === null || (probeSig?.maxArgs ?? 0) >= 3).toBe(true)

    const quotaSig = tsAdapters?.codexAdapter?.properties?.probeQuota?.signatures?.[0]
    expect(quotaSig?.asyncMode).toBe("async")
    expect(quotaSig?.isAsync).toBe(true)
    expect(quotaSig?.minArgs).toBeLessThanOrEqual(1)
    expect(quotaSig?.maxArgs === null || (quotaSig?.maxArgs ?? 0) >= 2).toBe(true)

    const tsContracts = result.surface.typescript["./contracts"]
    expect(tsContracts?.JsonValue?.unionMembers).toContain("boolean")

    const pyRoot = result.surface.python.exogent
    expect(pyRoot).toBeDefined()
    expect(pyRoot?.probe_quota?.kind).toBe("async_function")
    expect(pyRoot?.probe_quota?.execMode).toBe("async")
    expect(pyRoot?.probe_quota?.isAsync).toBe(true)
    expect(pyRoot?.probe_quota?.minPosArgs).toBeLessThanOrEqual(1)
    expect(pyRoot?.probe_quota?.maxPosArgs === null || (pyRoot?.probe_quota?.maxPosArgs ?? 0) >= 3).toBe(true)

    expect(pyRoot?.probe_cli_help_sync?.kind).toBe("function")
    expect(pyRoot?.probe_cli_help_sync?.execMode).toBe("sync")
    expect(pyRoot?.probe_cli_help_sync?.isAsync).toBe(false)
    expect(pyRoot?.probe_cli_help_sync?.minPosArgs).toBeLessThanOrEqual(2)
    expect(pyRoot?.probe_cli_help_sync?.maxPosArgs === null || (pyRoot?.probe_cli_help_sync?.maxPosArgs ?? 0) >= 2).toBe(true)

    const sessionCtor = pyRoot?.Session?.constructor as PyFunctionSignature | undefined
    expect(sessionCtor?.minPosArgs).toBeLessThanOrEqual(2)
    expect(sessionCtor?.maxPosArgs === null || (sessionCtor?.maxPosArgs ?? 0) >= 2).toBe(true)
    expect(pyRoot?.Session?.methods?.__aiter__?.execMode).toBe("async_generator")
    expect(pyRoot?.Session?.methods?.__aenter__?.execMode).toBe("async")
    expect(pyRoot?.Session?.methods?.__aexit__?.execMode).toBe("async")
    expect(pyRoot?.Session?.properties?.route?.execMode).toBe("sync")
    expect(pyRoot?.AgentEvent?.unionMembers).toContain("TurnCompleted")
  })
})

describe("compareApiSurfaces pure monotonic compatibility rules", () => {
  it("passes on purely additive TS and Python changes", () => {
    const base = makeBaseSurface()
    const next = cloneSurface(base)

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
    next.typescript["./adapters"]!.probeCliHelpSync!.signatures![0]!.maxArgs = 4
    next.typescript["./adapters"]!.probeCliHelpSync!.signatures![0]!.params.push({
      optional: true,
      rest: false,
      type: "boolean",
    })
    next.typescript["./adapters"]!.ProbeOptions!.properties!.signal = {
      optional: true,
      readonly: false,
      type: "AbortSignal | undefined",
    }
    next.typescript["./adapters"]!.codexAdapter!.properties!.newRuntimeFlag = {
      optional: false,
      readonly: false,
      type: "boolean",
    }
    ;(next.typescript["./adapters"]!.QuotaStatus!.members as string[]).push('"needs_auth"')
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
    next.typescriptConditions["./telemetry"] = ["import", "types"]

    next.python.exogent!.probe_cli_help_async = {
      kind: "async_function",
      execMode: "async",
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
    moreRequired.typescript["./adapters"]!.probeCliHelpSync!.signatures![0]!.params[2]!.optional = false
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

  it("fails when removing an interface property, flipping optionality either way, turning writable -> readonly, adding a required property, or removing a union member", () => {
    const base = makeBaseSurface()

    const propRemoved = cloneSurface(base)
    delete propRemoved.typescript["./adapters"]!.ProbeOptions!.properties!.timeoutMs
    expect(compareApiSurfaces(base, propRemoved).ok).toBe(false)

    const propRequired = cloneSurface(base)
    propRequired.typescript["./adapters"]!.ProbeOptions!.properties!.timeoutMs!.optional = false
    const reqDiff = compareApiSurfaces(base, propRequired)
    expect(reqDiff.ok).toBe(false)
    expect(reqDiff.breaking.some(msg => msg.includes("timeoutMs") && msg.includes("optional to required"))).toBe(true)

    const propOptional = cloneSurface(base)
    propOptional.typescript["./adapters"]!.ProbeOptions!.properties!.cwd!.optional = true
    const optDiff = compareApiSurfaces(base, propOptional)
    expect(optDiff.ok).toBe(false)
    expect(optDiff.breaking.some(msg => msg.includes("cwd") && msg.includes("required to optional"))).toBe(true)

    const propReadonly = cloneSurface(base)
    propReadonly.typescript["./adapters"]!.ProbeOptions!.properties!.timeoutMs!.readonly = true
    const roDiff = compareApiSurfaces(base, propReadonly)
    expect(roDiff.ok).toBe(false)
    expect(roDiff.breaking.some(msg => msg.includes("timeoutMs") && msg.includes("writable to readonly"))).toBe(true)

    const newRequiredProp = cloneSurface(base)
    newRequiredProp.typescript["./adapters"]!.ProbeOptions!.properties!.mustProvide = {
      optional: false,
      readonly: false,
      type: "string",
    }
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

  it("P1-1 (R2): fails closed on malformed top-level AND malformed nested signatures ({minArgs,maxArgs}, isAsync:'no', arity mismatch)", () => {
    const valid = makeBaseSurface()
    expect(validateApiSurface({})).not.toEqual([])
    expect(validateApiSurface({ schemaVersion: 2, typescript: {}, typescriptConditions: {}, python: {} })).not.toEqual([])
    expect(compareApiSurfaces({} as unknown as ApiSurface, valid).ok).toBe(false)

    const truncatedSig = cloneSurface(valid)
    ;(truncatedSig.typescript["./adapters"]!.probeCliHelpSync!.signatures as unknown[]) = [{ minArgs: 1, maxArgs: 1 }]
    expect(validateApiSurface(truncatedSig)).not.toEqual([])
    expect(compareApiSurfaces(truncatedSig, valid).ok).toBe(false)

    const badIsAsync = cloneSurface(valid)
    ;(badIsAsync.typescript["./adapters"]!.probeCliHelpSync!.signatures![0] as unknown as Record<string, unknown>).isAsync = "no"
    expect(validateApiSurface(badIsAsync)).not.toEqual([])
    expect(compareApiSurfaces(badIsAsync, valid).ok).toBe(false)

    const inconsistentAsync = cloneSurface(valid)
    inconsistentAsync.typescript["./adapters"]!.probeCliHelpSync!.signatures![0]!.isAsync = true
    expect(validateApiSurface(inconsistentAsync)).not.toEqual([])

    const badArity = cloneSurface(valid)
    badArity.typescript["./adapters"]!.probeCliHelpSync!.signatures![0]!.minArgs = 0
    expect(validateApiSurface(badArity)).not.toEqual([])

    const dir = createMinimalFixtureRepo()
    expect(runCheckApiCompat({ repoRoot: dir, update: true }).ok).toBe(true)
    const raw = JSON.parse(readFileSync(join(dir, "api-surface.json"), "utf8")) as ApiSurface
    ;(raw.typescript["./adapters"]!.probeCliHelpSync!.signatures as unknown[]) = [{ minArgs: 2, maxArgs: 3 }]
    const corruptedText = JSON.stringify(raw, null, 2) + "\n"
    writeFileSync(join(dir, "api-surface.json"), corruptedText, "utf8")

    expect(runCheckApiCompat({ repoRoot: dir }).ok).toBe(false)
    const updateRefused = runCheckApiCompat({ repoRoot: dir, update: true })
    expect(updateRefused.ok).toBe(false)
    expect(updateRefused.updated).toBe(false)
    expect(readFileSync(join(dir, "api-surface.json"), "utf8")).toBe(corruptedText)

    const updateAllowed = runCheckApiCompat({ repoRoot: dir, update: true, allowBreaking: true })
    expect(updateAllowed.ok).toBe(true)
    expect(updateAllowed.updated).toBe(true)
  })

  it("fails on Python breaking changes (deleted export, def <-> async def, narrowed args, new required kw-only)", () => {
    const base = makeBaseSurface()

    const pyDeleted = cloneSurface(base)
    delete pyDeleted.python.exogent!.probe_quota
    expect(compareApiSurfaces(base, pyDeleted).ok).toBe(false)

    const pyFlipped = cloneSurface(base)
    pyFlipped.python.exogent!.probe_quota!.kind = "function"
    pyFlipped.python.exogent!.probe_quota!.execMode = "sync"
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

describe("real TS + Python fixture extraction and Round 1–3 regression suite", () => {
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
      execMode: "async",
      isAsync: true,
      minPosArgs: 1,
      maxPosArgs: 3,
    })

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

  it("P1-1 (R3): catches replacing concrete implementations with ambient `export declare` declarations", () => {
    const dir = makeTempRepo()
    writeFiles(dir, {
      "package.json": JSON.stringify({
        name: "ambient-pkg",
        type: "module",
        exports: { "./adapters": { types: "./dist/adapters/index.d.ts", import: "./dist/adapters/index.js" } },
      }),
      "tsconfig.build.json": minimalTsConfig(),
      "src/adapters/index.ts": `
export function createAdapterRegistry(): Map<string, string> {
  return new Map()
}
export const defaultName = "codex"
`,
    })

    const init = runCheckApiCompat({ repoRoot: dir, update: true })
    expect(init.ok).toBe(true)
    expect(init.surface.typescript["./adapters"]?.createAdapterRegistry?.hasValue).toBe(true)
    expect(init.surface.typescript["./adapters"]?.defaultName?.hasValue).toBe(true)

    writeFiles(dir, {
      "src/adapters/index.ts": `
export declare function createAdapterRegistry(): Map<string, string>
export declare const defaultName: string
`,
    })
    const check = runCheckApiCompat({ repoRoot: dir })
    expect(check.ok).toBe(false)
    expect(check.breaking.some(msg => msg.includes("createAdapterRegistry") && msg.includes("runtime value"))).toBe(true)
    expect(check.breaking.some(msg => msg.includes("defaultName") && msg.includes("runtime value"))).toBe(true)
  })

  it("P1-2 (R3) & P2-1 (R3): rejects nested browser-only conditions, null-blocked node conditions, missing './' prefix, and noEmit/emitDeclarationOnly", () => {
    // Nested browser-only import condition fails Node ESM resolution
    const dirBrowserOnly = makeTempRepo()
    writeFiles(dirBrowserOnly, {
      "package.json": JSON.stringify({
        name: "browser-only-pkg",
        type: "module",
        exports: {
          "./adapters/cursor": {
            types: "./dist/adapters/cursor.d.ts",
            browser: { import: "./dist/adapters/cursor.js" },
          },
        },
      }),
      "tsconfig.build.json": minimalTsConfig(),
      "src/adapters/cursor.ts": "export const cursorAdapter = { kind: 'cursor' }\n",
    })
    expect(() => extractTsApiSurface(dirBrowserOnly)).toThrow(/Node ESM runtime target/i)

    // Explicit `"node": null` before `"import"` blocks Node ESM resolution
    const dirNodeNull = makeTempRepo()
    writeFiles(dirNodeNull, {
      "package.json": JSON.stringify({
        name: "node-null-pkg",
        type: "module",
        exports: {
          "./adapters/cursor": {
            types: "./dist/adapters/cursor.d.ts",
            node: null,
            import: "./dist/adapters/cursor.js",
          },
        },
      }),
      "tsconfig.build.json": minimalTsConfig(),
      "src/adapters/cursor.ts": "export const cursorAdapter = { kind: 'cursor' }\n",
    })
    expect(() => extractTsApiSurface(dirNodeNull)).toThrow(/Node ESM runtime target/i)

    // Missing leading "./" in package target syntax
    const dirNoDotSlash = makeTempRepo()
    writeFiles(dirNoDotSlash, {
      "package.json": JSON.stringify({
        name: "no-dot-slash-pkg",
        type: "module",
        exports: {
          "./adapters/cursor": {
            types: "./dist/adapters/cursor.d.ts",
            import: "dist/adapters/cursor.js",
          },
        },
      }),
      "tsconfig.build.json": minimalTsConfig(),
      "src/adapters/cursor.ts": "export const cursorAdapter = { kind: 'cursor' }\n",
    })
    expect(() => extractTsApiSurface(dirNoDotSlash)).toThrow(/starting with "\.\/"/i)

    // Nested active Node ESM condition preserves full ancestry (`node.import`)
    const dirNestedNode = makeTempRepo()
    writeFiles(dirNestedNode, {
      "package.json": JSON.stringify({
        name: "nested-node-pkg",
        type: "module",
        exports: {
          "./adapters/cursor": {
            types: "./dist/adapters/cursor.d.ts",
            node: { import: "./dist/adapters/cursor.js" },
          },
        },
      }),
      "tsconfig.build.json": minimalTsConfig(),
      "src/adapters/cursor.ts": "export const cursorAdapter = { kind: 'cursor' }\n",
    })
    const nestedSurface = extractApiSurface(dirNestedNode)
    expect(nestedSurface.typescriptConditions["./adapters/cursor"]).toEqual(["node.import", "types"])

    // P2-1 (R3): `noEmit: true` in tsconfig.build.json emits zero files -> fails closed
    const dirNoEmit = makeTempRepo()
    writeFiles(dirNoEmit, {
      "package.json": JSON.stringify({
        name: "no-emit-pkg",
        type: "module",
        exports: { ".": { types: "./dist/index.d.ts", import: "./dist/index.js" } },
      }),
      "tsconfig.build.json": JSON.stringify({
        compilerOptions: {
          target: "ES2022",
          module: "NodeNext",
          moduleResolution: "NodeNext",
          rootDir: "src",
          outDir: "dist",
          declaration: true,
          noEmit: true,
          types: [],
        },
        include: ["src"],
      }),
      "src/index.ts": "export const x = 1\n",
    })
    expect(() => extractTsApiSurface(dirNoEmit)).toThrow(/does not match any/i)

    // P2-1 (R3): `emitDeclarationOnly: true` emits no runtime JS -> fails closed
    const dirDeclOnly = makeTempRepo()
    writeFiles(dirDeclOnly, {
      "package.json": JSON.stringify({
        name: "decl-only-pkg",
        type: "module",
        exports: { ".": { types: "./dist/index.d.ts", import: "./dist/index.js" } },
      }),
      "tsconfig.build.json": JSON.stringify({
        compilerOptions: {
          target: "ES2022",
          module: "NodeNext",
          moduleResolution: "NodeNext",
          rootDir: "src",
          outDir: "dist",
          declaration: true,
          emitDeclarationOnly: true,
          types: [],
        },
        include: ["src"],
      }),
      "src/index.ts": "export const x = 1\n",
    })
    expect(() => extractTsApiSurface(dirDeclOnly)).toThrow(/does not match any runtime JavaScript file/i)
  })

  it("P1-3 (R3) & P1-4 (R3): catches required -> optional output regressions and writable -> readonly mutability regressions", () => {
    const dir = makeTempRepo()
    writeFiles(dir, {
      "package.json": JSON.stringify({
        name: "opt-ro-pkg",
        type: "module",
        exports: { ".": { types: "./dist/index.d.ts", import: "./dist/index.js" } },
      }),
      "tsconfig.build.json": minimalTsConfig(),
      "src/index.ts": `
export interface ListModelsResult {
  supported: boolean
  models: readonly string[]
  readonly adapter: string
}

export interface ProbeCliHelpOptions {
  timeoutMs?: number | undefined
}
`,
    })

    const init = runCheckApiCompat({ repoRoot: dir, update: true })
    expect(init.ok).toBe(true)
    expect(init.surface.typescript["."]?.ListModelsResult?.properties?.models).toMatchObject({
      optional: false,
      readonly: false,
    })
    expect(init.surface.typescript["."]?.ListModelsResult?.properties?.adapter).toMatchObject({
      optional: false,
      readonly: true,
    })
    expect(init.surface.typescript["."]?.ProbeCliHelpOptions?.properties?.timeoutMs).toMatchObject({
      optional: true,
      readonly: false,
    })

    // Additive: relaxing `readonly adapter: string` -> `adapter: string` (readonly: true -> false) passes!
    writeFiles(dir, {
      "src/index.ts": `
export interface ListModelsResult {
  supported: boolean
  models: readonly string[]
  adapter: string
}

export interface ProbeCliHelpOptions {
  timeoutMs?: number | undefined
}
`,
    })
    expect(runCheckApiCompat({ repoRoot: dir }).ok).toBe(true)

    // Breaking: `models` required -> optional (TS2532 for readers) AND `timeoutMs` writable -> readonly (TS2540 for writers)
    writeFiles(dir, {
      "src/index.ts": `
export interface ListModelsResult {
  supported: boolean
  models?: readonly string[]
  readonly adapter: string
}

export interface ProbeCliHelpOptions {
  readonly timeoutMs?: number | undefined
}
`,
    })
    const broken = runCheckApiCompat({ repoRoot: dir })
    expect(broken.ok).toBe(false)
    expect(broken.breaking.some(msg => msg.includes("ListModelsResult.models") && msg.includes("required to optional"))).toBe(true)
    expect(broken.breaking.some(msg => msg.includes("ProbeCliHelpOptions.timeoutMs") && msg.includes("writable to readonly"))).toBe(true)
  })

  it("P1-5 (R3) & P1-6 (R3): catches Python dunder protocol removal (__aiter__/__aenter__/__aexit__), async-generator flips, and async @property regressions", () => {
    const dir = makeTempRepo()
    writeFiles(dir, {
      "package.json": JSON.stringify({ name: "py-proto-pkg", type: "module" }),
      "tsconfig.build.json": minimalTsConfig(),
      "src/placeholder.ts": "export const ok = true\n",
      "python/src/exogent/__init__.py": `
from .session import Session, probe_quota, sync_helper

__all__ = ["Session", "probe_quota", "sync_helper"]
`,
      "python/src/exogent/session.py": `
class Session:
    def __init__(self, config):
        self.config = config

    @property
    def route(self):
        return {"transport": "acp"}

    async def __aiter__(self):
        yield {"type": "turn_started"}

    async def __aenter__(self):
        return self

    async def __aexit__(self, *exc):
        return None

async def probe_quota(adapter_or_kind, profile=None, options=None):
    return {"status": "ok"}

def sync_helper(x):
    return x
`,
    })

    const init = runCheckApiCompat({ repoRoot: dir, update: true })
    expect(init.ok).toBe(true)
    expect(init.surface.python.exogent?.Session?.methods?.__aiter__?.execMode).toBe("async_generator")
    expect(init.surface.python.exogent?.Session?.methods?.__aenter__?.execMode).toBe("async")
    expect(init.surface.python.exogent?.Session?.methods?.__aexit__?.execMode).toBe("async")
    expect(init.surface.python.exogent?.Session?.properties?.route).toEqual({ execMode: "sync" })
    expect(init.surface.python.exogent?.probe_quota?.execMode).toBe("async")
    expect(init.surface.python.exogent?.sync_helper?.execMode).toBe("sync")

    // Mutate:
    // 1) Rename Session.__aiter__ -> _events_iter (removes async iteration protocol)
    // 2) Flip Session.route @property from def -> async def
    // 3) Flip probe_quota from coroutine -> async generator (yield)
    // 4) Flip sync_helper from sync -> generator (yield)
    writeFiles(dir, {
      "python/src/exogent/session.py": `
class Session:
    def __init__(self, config):
        self.config = config

    @property
    async def route(self):
        return {"transport": "acp"}

    async def _events_iter(self):
        yield {"type": "turn_started"}

    async def __aenter__(self):
        return self

    async def __aexit__(self, *exc):
        return None

async def probe_quota(adapter_or_kind, profile=None, options=None):
    yield {"status": "ok"}

def sync_helper(x):
    yield x
`,
    })
    const broken = runCheckApiCompat({ repoRoot: dir })
    expect(broken.ok).toBe(false)
    expect(broken.breaking.some(msg => msg.includes("Session.__aiter__") && msg.includes("removed"))).toBe(true)
    expect(broken.breaking.some(msg => msg.includes("Session.route") && msg.includes("execution mode"))).toBe(true)
    expect(broken.breaking.some(msg => msg.includes("probe_quota") && msg.includes("async_generator"))).toBe(true)
    expect(broken.breaking.some(msg => msg.includes("sync_helper") && msg.includes("generator"))).toBe(true)
  })

  it("P1-1 (R4): rejects Node 22 active blockers (node-addons: null, module-sync: null), empty array (node: []), and numeric condition keys ('0': null)", () => {
    const cases: Array<{ name: string; entry: Record<string, unknown>; pattern: RegExp }> = [
      {
        name: "node-addons-null",
        entry: { types: "./dist/cursor.d.ts", "node-addons": null, import: "./dist/cursor.js" },
        pattern: /Node ESM runtime target/i,
      },
      {
        name: "module-sync-null",
        entry: { types: "./dist/cursor.d.ts", "module-sync": null, import: "./dist/cursor.js" },
        pattern: /Node ESM runtime target/i,
      },
      {
        name: "node-empty-array",
        entry: { types: "./dist/cursor.d.ts", node: [], import: "./dist/cursor.js" },
        pattern: /Node ESM runtime target/i,
      },
      {
        name: "numeric-condition-key",
        entry: { types: "./dist/cursor.d.ts", "0": null, import: "./dist/cursor.js" },
        pattern: /numeric condition key/i,
      },
    ]

    for (const tc of cases) {
      const dir = makeTempRepo()
      writeFiles(dir, {
        "package.json": JSON.stringify({
          name: tc.name,
          type: "module",
          exports: { "./cursor": tc.entry },
        }),
        "tsconfig.build.json": minimalTsConfig(),
        "src/cursor.ts": "export const cursorAdapter = { kind: 'cursor' }\n",
      })
      expect(() => extractTsApiSurface(dir), tc.name).toThrow(tc.pattern)
    }
  })

  it("P1-2 (R4) & P1-3 (R4): catches Python MRO method disabling (__aiter__ = None), missing receiver (__aenter__()), and uncallable @property getters (route(self, key))", () => {
    const dir = makeTempRepo()
    writeFiles(dir, {
      "package.json": JSON.stringify({ name: "py-r4-pkg", type: "module" }),
      "tsconfig.build.json": minimalTsConfig(),
      "src/placeholder.ts": "export const ok = true\n",
      "python/src/exogent/__init__.py": `
from .session import OneshotSession, Session

__all__ = ["OneshotSession", "Session"]
`,
      "python/src/exogent/session.py": `
class Session:
    def __init__(self, config):
        self.config = config

    @property
    def route(self):
        return {"transport": "acp"}

    async def __aiter__(self):
        yield {"type": "turn_started"}

    async def __aenter__(self):
        return self

    async def __aexit__(self, *exc):
        return None

class OneshotSession(Session):
    pass
`,
    })

    const init = runCheckApiCompat({ repoRoot: dir, update: true })
    expect(init.ok).toBe(true)
    expect(init.surface.python.exogent?.OneshotSession?.methods?.__aiter__?.execMode).toBe("async_generator")

    // Reproduce all three R4 P1 mutations simultaneously:
    // 1) OneshotSession disables inherited __aiter__ via `__aiter__ = None`
    // 2) Session.__aenter__ drops receiver `self` -> `async def __aenter__()`
    // 3) Session.route @property requires an extra arg -> `def route(self, key)`
    writeFiles(dir, {
      "python/src/exogent/session.py": `
class Session:
    def __init__(self, config):
        self.config = config

    @property
    def route(self, key):
        return {"transport": key}

    async def __aiter__(self):
        yield {"type": "turn_started"}

    async def __aenter__():
        return None

    async def __aexit__(self, *exc):
        return None

class OneshotSession(Session):
    __aiter__ = None
`,
    })
    const broken = runCheckApiCompat({ repoRoot: dir })
    expect(broken.ok).toBe(false)
    expect(broken.breaking.some(msg => msg.includes("OneshotSession.__aiter__") && msg.includes("removed"))).toBe(true)
    expect(broken.breaking.some(msg => msg.includes("Session.__aenter__") && msg.includes("receiver"))).toBe(true)
    expect(broken.breaking.some(msg => msg.includes("Session.route") && msg.includes("attribute access"))).toBe(true)

    // P1-1 (R5): `@property def __aiter__(self): return None` shadows inherited protocol method
    writeFiles(dir, {
      "python/src/exogent/session.py": `
class Session:
    def __init__(self, config):
        self.config = config

    @property
    def route(self):
        return {"transport": "acp"}

    async def __aiter__(self):
        yield {"type": "turn_started"}

    async def __aenter__(self):
        return self

    async def __aexit__(self, *exc):
        return None

class OneshotSession(Session):
    @property
    def __aiter__(self):
        return None
`,
    })
    const propShadow = runCheckApiCompat({ repoRoot: dir })
    expect(propShadow.ok).toBe(false)
    expect(propShadow.breaking.some(msg => msg.includes("OneshotSession.__aiter__") && msg.includes("removed"))).toBe(true)

    // P1-2 (R5): destructuring assignment `__aiter__, steer = None, None` shadows inherited protocol method
    writeFiles(dir, {
      "python/src/exogent/session.py": `
class Session:
    def __init__(self, config):
        self.config = config

    @property
    def route(self):
        return {"transport": "acp"}

    async def __aiter__(self):
        yield {"type": "turn_started"}

    async def __aenter__(self):
        return self

    async def __aexit__(self, *exc):
        return None

class OneshotSession(Session):
    __aiter__, steer = None, None
`,
    })
    const tupleShadow = runCheckApiCompat({ repoRoot: dir })
    expect(tupleShadow.ok).toBe(false)
    expect(tupleShadow.breaking.some(msg => msg.includes("OneshotSession.__aiter__") && msg.includes("removed"))).toBe(true)
  })

  it("P1-1 (R1) & P1-2 (R2) & P2-7 (R2): catches direct and namespace type-only re-exports and handles self-referential namespaces without stack overflow", () => {
    const dir = makeTempRepo()
    writeFiles(dir, {
      "package.json": JSON.stringify({
        name: "ns-pkg",
        type: "module",
        exports: { ".": { types: "./dist/index.d.ts", import: "./dist/index.js" } },
      }),
      "tsconfig.build.json": minimalTsConfig(),
      "src/types.ts": `export const x = 1\nexport function stripAnsi(text: string): string { return text }\n`,
      "src/probe.ts": `export * from "./types.js"\n`,
      "src/index.ts": `
export { stripAnsi } from "./types.js"
export * as ns from "./probe.js"
export * as self from "./index.js"
`,
    })

    const init = runCheckApiCompat({ repoRoot: dir, update: true })
    expect(init.ok).toBe(true)
    expect(init.surface.typescript["."]?.stripAnsi?.hasValue).toBe(true)
    expect((init.surface.typescript["."]?.ns?.members as Record<string, { hasValue: boolean }>)?.x?.hasValue).toBe(true)
    expect(init.surface.typescript["."]?.self?.cycle).toBe(true)

    writeFiles(dir, {
      "src/probe.ts": `export type * from "./types.js"\n`,
      "src/index.ts": `
export type { stripAnsi } from "./types.js"
export * as ns from "./probe.js"
export * as self from "./index.js"
`,
    })
    const check = runCheckApiCompat({ repoRoot: dir })
    expect(check.ok).toBe(false)
    expect(check.breaking.some(msg => msg.includes("stripAnsi") && msg.includes("type-only"))).toBe(true)
    expect(check.breaking.some(msg => msg.includes("ns.x") && msg.includes("type-only"))).toBe(true)
  })

  it("P1-3 (R2): catches interface property type narrowing and generic constraint narrowing while allowing literal-union property extension", () => {
    const dir = makeTempRepo()
    writeFiles(dir, {
      "package.json": JSON.stringify({
        name: "prop-generic-pkg",
        type: "module",
        exports: { ".": { types: "./dist/index.d.ts", import: "./dist/index.js" } },
      }),
      "tsconfig.build.json": minimalTsConfig(),
      "src/index.ts": `
export interface ProbeCliHelpOptions {
  timeoutMs?: number | undefined
  outputFormat?: "json" | "stream-json"
}

export function gen<T>(x: T): T {
  return x
}
`,
    })

    const init = runCheckApiCompat({ repoRoot: dir, update: true })
    expect(init.ok).toBe(true)
    expect(init.surface.typescript["."]?.ProbeCliHelpOptions?.properties?.timeoutMs?.type).toBe("number | undefined")
    expect(init.surface.typescript["."]?.gen?.signatures?.[0]?.typeParams).toEqual([
      { name: "T", constraint: null, default: null },
    ])

    writeFiles(dir, {
      "src/index.ts": `
export interface ProbeCliHelpOptions {
  timeoutMs?: number | undefined
  outputFormat?: "json" | "stream-json" | "ndjson"
}

export function gen<U>(x: U): U {
  return x
}
`,
    })
    expect(runCheckApiCompat({ repoRoot: dir }).ok).toBe(true)

    writeFiles(dir, {
      "src/index.ts": `
export interface ProbeCliHelpOptions {
  timeoutMs?: 1000 | undefined
  outputFormat?: "json" | "stream-json"
}

export function gen<T extends string>(x: T): T {
  return x
}
`,
    })
    const broken = runCheckApiCompat({ repoRoot: dir })
    expect(broken.ok).toBe(false)
    expect(broken.breaking.some(msg => msg.includes("ProbeCliHelpOptions.timeoutMs"))).toBe(true)
    expect(broken.breaking.some(msg => msg.includes("gen"))).toBe(true)
  })

  it("P1-4 (R2): catches new required properties added to initially empty {} or callable type aliases", () => {
    const dir = makeTempRepo()
    writeFiles(dir, {
      "package.json": JSON.stringify({
        name: "empty-callable-pkg",
        type: "module",
        exports: { ".": { types: "./dist/index.d.ts", import: "./dist/index.js" } },
      }),
      "tsconfig.build.json": minimalTsConfig(),
      "src/index.ts": `
export type Empty = {}
export type Fn = () => void
`,
    })

    expect(runCheckApiCompat({ repoRoot: dir, update: true }).ok).toBe(true)

    writeFiles(dir, {
      "src/index.ts": `
export type Empty = { hint?: string }
export type Fn = { (): void; hint?: string }
`,
    })
    expect(runCheckApiCompat({ repoRoot: dir }).ok).toBe(true)

    writeFiles(dir, {
      "src/index.ts": `
export type Empty = { required: string }
export type Fn = { (): void; required: string }
`,
    })
    const broken = runCheckApiCompat({ repoRoot: dir })
    expect(broken.ok).toBe(false)
    expect(broken.breaking.some(msg => msg.includes("Empty.required") && msg.includes("required"))).toBe(true)
    expect(broken.breaking.some(msg => msg.includes("Fn.required") && msg.includes("required"))).toBe(true)
  })

  it("P1-5 (R2) & P2-1 (R2) & P2-2 (R2): enforces Promise vs PromiseLike direction, tuple trailing rest elements, and primitive supertype param widening", () => {
    const dir = makeTempRepo()
    writeFiles(dir, {
      "package.json": JSON.stringify({
        name: "sig-variance-pkg",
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

export function fetchPromise(): Promise<number> {
  return Promise.resolve(1)
}

export function fetchPromiseLike(): PromiseLike<number> {
  return Promise.resolve(1)
}

export function acceptLiteral(mode: "a" | "b"): string {
  return mode
}

export function tupleTail(...args: [...string[], number]): void {
  void args
}

export function tupleBounds(...args: [string, number?]): string {
  return args[0]
}
`,
    })

    const init = runCheckApiCompat({ repoRoot: dir, update: true })
    expect(init.ok).toBe(true)
    expect(init.surface.typescript["."]?.tupleBounds?.signatures?.[0]).toMatchObject({ minArgs: 1, maxArgs: 2 })

    writeFiles(dir, {
      "src/index.ts": `
export function format(x: string): string
export function format(x: number): number
export function format(x: boolean): boolean
export function format(x: string | number | boolean): string | number | boolean {
  return x
}

export function fetchPromise(): Promise<number> {
  return Promise.resolve(1)
}

export function fetchPromiseLike(): Promise<number> {
  return Promise.resolve(1)
}

export function acceptLiteral(mode: string): string {
  return mode
}

export function tupleTail(...args: [...string[], number | boolean]): void {
  void args
}

export function tupleBounds(...args: [string, number?]): string {
  return args[0]
}
`,
    })
    const compat = runCheckApiCompat({ repoRoot: dir })
    expect(compat.ok).toBe(true)
    expect(compat.breaking).toEqual([])

    writeFiles(dir, {
      "src/index.ts": `
export function format(x: number): number {
  return x
}

export function fetchPromise(): PromiseLike<number> {
  return Promise.resolve(1)
}

export function fetchPromiseLike(): PromiseLike<number> {
  return Promise.resolve(1)
}

export function acceptLiteral(mode: "a" | "b"): string {
  return mode
}

export function tupleTail(...args: [...string[], boolean]): void {
  void args
}

export function tupleBounds(...args: [string, number]): string {
  return args[0]
}
`,
    })
    const broken = runCheckApiCompat({ repoRoot: dir })
    expect(broken.ok).toBe(false)
    expect(broken.breaking.some(msg => msg.includes("format"))).toBe(true)
    expect(broken.breaking.some(msg => msg.includes("fetchPromise") && !msg.includes("fetchPromiseLike"))).toBe(true)
    expect(broken.breaking.some(msg => msg.includes("tupleTail"))).toBe(true)
    expect(broken.breaking.some(msg => msg.includes("tupleBounds"))).toBe(true)
  })

  it("P1-6 (R2): validates actual emitted compiler output extensions and runtime export conditions", () => {
    const dirTypesOnly = makeTempRepo()
    writeFiles(dirTypesOnly, {
      "package.json": JSON.stringify({
        name: "types-only",
        type: "module",
        exports: {
          "./adapters": { types: "./dist/adapters/index.d.ts" },
        },
      }),
      "tsconfig.build.json": minimalTsConfig(),
      "src/adapters/index.ts": "export const x = 1\n",
    })
    expect(() => extractTsApiSurface(dirTypesOnly)).toThrow(/Node ESM runtime target/i)

    const dirBadMjs = makeTempRepo()
    writeFiles(dirBadMjs, {
      "package.json": JSON.stringify({
        name: "bad-mjs",
        type: "module",
        exports: {
          "./adapters": { types: "./dist/adapters/index.d.ts", import: "./dist/adapters/index.mjs" },
        },
      }),
      "tsconfig.build.json": minimalTsConfig(),
      "src/adapters/index.ts": "export const x = 1\n",
    })
    expect(() => extractTsApiSurface(dirBadMjs)).toThrow(/does not match any runtime JavaScript file emitted/i)

    const dirBadCjs = makeTempRepo()
    writeFiles(dirBadCjs, {
      "package.json": JSON.stringify({
        name: "bad-cjs",
        type: "module",
        exports: {
          "./adapters": { default: "./dist/adapters/index.cjs" },
        },
      }),
      "tsconfig.build.json": minimalTsConfig(),
      "src/adapters/index.ts": "export const x = 1\n",
    })
    expect(() => extractTsApiSurface(dirBadCjs)).toThrow(/does not match any runtime JavaScript file emitted/i)

    const dirMismatch = makeTempRepo()
    writeFiles(dirMismatch, {
      "package.json": JSON.stringify({
        name: "mismatched-exports",
        type: "module",
        exports: { "./a": { types: "./dist/a.d.ts", import: "./dist/b.js" } },
      }),
      "tsconfig.build.json": minimalTsConfig(),
      "src/a.ts": "export const a = 1\n",
      "src/b.ts": "export const b = 2\n",
    })
    expect(() => extractTsApiSurface(dirMismatch)).toThrow(/inconsistent targets/i)

    const dirCondRemoved = makeTempRepo()
    writeFiles(dirCondRemoved, {
      "package.json": JSON.stringify({
        name: "multi-cond",
        type: "module",
        exports: {
          ".": { types: "./dist/index.d.ts", import: "./dist/index.js", default: "./dist/index.js" },
        },
      }),
      "tsconfig.build.json": minimalTsConfig(),
      "src/index.ts": "export const ok = 1\n",
    })
    expect(runCheckApiCompat({ repoRoot: dirCondRemoved, update: true }).ok).toBe(true)

    writeFiles(dirCondRemoved, {
      "package.json": JSON.stringify({
        name: "multi-cond",
        type: "module",
        exports: {
          ".": { types: "./dist/index.d.ts", default: "./dist/index.js" },
        },
      }),
    })
    const removedCond = runCheckApiCompat({ repoRoot: dirCondRemoved })
    expect(removedCond.ok).toBe(false)
    expect(removedCond.breaking.some(msg => msg.includes('"import"') && msg.includes("removed"))).toBe(true)
  })

  it("P1-7 (R2) & P2-4 (R2) & P2-5 (R2): resolves Python C3 MRO __init__, exact param-kind rules, and fails closed on nested __all__ mutations", () => {
    const dir = makeTempRepo()
    writeFiles(dir, {
      "package.json": JSON.stringify({ name: "py-mro-pkg", type: "module" }),
      "tsconfig.build.json": minimalTsConfig(),
      "src/placeholder.ts": "export const ok = true\n",
      "python/src/exogent/__init__.py": `
from .mod import C, kw_to_pos, posonly_with_kw

__all__ = ["C", "kw_to_pos", "posonly_with_kw"]
`,
      "python/src/exogent/mod.py": `
class _A:
    def __init__(self, x):
        self.x = x

class _B:
    def __init__(self):
        pass

class C(_A, _B):
    pass

def kw_to_pos(*, x):
    return x

def posonly_with_kw(x, /, **kw):
    return (x, kw)
`,
    })

    const init = runCheckApiCompat({ repoRoot: dir, update: true })
    expect(init.ok).toBe(true)
    expect(init.surface.python.exogent?.C?.constructor).toMatchObject({ minPosArgs: 1, maxPosArgs: 1 })

    writeFiles(dir, {
      "python/src/exogent/mod.py": `
class _A:
    def __init__(self, x):
        self.x = x

class _B:
    def __init__(self):
        pass

class C(_A, _B):
    pass

def kw_to_pos(x):
    return x

def posonly_with_kw(x, /, **kw):
    return (x, kw)
`,
    })
    const relaxedKw = runCheckApiCompat({ repoRoot: dir })
    expect(relaxedKw.ok).toBe(true)
    expect(relaxedKw.breaking).toEqual([])

    writeFiles(dir, {
      "python/src/exogent/mod.py": `
class _A:
    def __init__(self, x, y):
        self.x = x
        self.y = y

class _B:
    def __init__(self):
        pass

class C(_A, _B):
    pass

def kw_to_pos(x):
    return x

def posonly_with_kw(x, **kw):
    return (x, kw)
`,
    })
    const broken = runCheckApiCompat({ repoRoot: dir })
    expect(broken.ok).toBe(false)
    expect(broken.breaking.some(msg => msg.includes("C.__init__"))).toBe(true)
    expect(broken.breaking.some(msg => msg.includes("posonly_with_kw") && msg.includes("**kwargs"))).toBe(true)

    writeFiles(dir, {
      "python/src/exogent/__init__.py": `
from .mod import C

__all__ = ["C"]
if True:
    __all__.remove("C")
`,
    })
    expect(() => extractPythonApiSurface(dir)).toThrow(/conditional or nested/i)
  })

  it("P2-3 (R2): widening a discriminated object union with a non-object branch (number) passes as additive without false removals", () => {
    const dir = makeTempRepo()
    writeFiles(dir, {
      "package.json": JSON.stringify({
        name: "disc-union-pkg",
        type: "module",
        exports: { ".": { types: "./dist/index.d.ts", import: "./dist/index.js" } },
      }),
      "tsconfig.build.json": minimalTsConfig(),
      "src/index.ts": `
export type Event =
  | { type: "a"; x: string }
  | { type: "b"; y: number }
`,
    })

    expect(runCheckApiCompat({ repoRoot: dir, update: true }).ok).toBe(true)

    writeFiles(dir, {
      "src/index.ts": `
export type Event =
  | { type: "a"; x: string }
  | { type: "b"; y: number }
  | number
`,
    })
    const widened = runCheckApiCompat({ repoRoot: dir })
    expect(widened.ok).toBe(true)
    expect(widened.breaking).toEqual([])
    expect(widened.additive.some(msg => msg.includes("Event") && msg.includes("number"))).toBe(true)

    expect(runCheckApiCompat({ repoRoot: dir, update: true }).ok).toBe(true)
    writeFiles(dir, {
      "src/index.ts": `
export type Event =
  | { type: "a"; x: string }
  | { type: "b"; y: number }
`,
    })
    const narrowed = runCheckApiCompat({ repoRoot: dir })
    expect(narrowed.ok).toBe(false)
    expect(narrowed.breaking.some(msg => msg.includes("Event") && msg.includes("number"))).toBe(true)
  })

  it("P2-6 (R2): preserves computed ['__proto__']() and ['']() method names safely and catches their removal", () => {
    const dir = makeTempRepo()
    writeFiles(dir, {
      "package.json": JSON.stringify({
        name: "proto-empty-key-pkg",
        type: "module",
        exports: { ".": { types: "./dist/index.d.ts", import: "./dist/index.js" } },
      }),
      "tsconfig.build.json": minimalTsConfig(),
      "src/index.ts": `
export const tricky = {
  ["__proto__"](): number {
    return 1
  },
  [""](): string {
    return ""
  },
}
`,
    })

    const init = runCheckApiCompat({ repoRoot: dir, update: true })
    expect(init.ok).toBe(true)
    const props = init.surface.typescript["."]?.tricky?.properties ?? {}
    expect(Object.hasOwn(props, "__proto__")).toBe(true)
    expect(Object.hasOwn(props, "")).toBe(true)

    writeFiles(dir, {
      "src/index.ts": `
export const tricky = {}
`,
    })
    const broken = runCheckApiCompat({ repoRoot: dir })
    expect(broken.ok).toBe(false)
    expect(broken.breaking.some(msg => msg.includes("tricky.__proto__") && msg.includes("removed"))).toBe(true)
    expect(broken.breaking.some(msg => msg.includes("tricky.:") && msg.includes("removed"))).toBe(true)
  })

  it("P1-3 (R1): extracts recursive union aliases (JsonValue) and fails when removing boolean", () => {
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

  it("P1-4 & P2-5 (R1): rejects new required fields on TS interfaces and Python TypedDicts (including Required/NotRequired)", () => {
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
    expect(tsRoot.CallableWithProps?.properties?.version).toMatchObject({ optional: false, readonly: false, type: "string" })
    expect(tsRoot.CallableWithProps?.properties?.reset?.signatures?.[0]).toMatchObject({ asyncMode: "sync", minArgs: 0, maxArgs: 0 })
    expect(tsRoot.HostAdapter?.properties?.probeQuota?.signatures?.[0]).toMatchObject({ asyncMode: "async", minArgs: 1, maxArgs: 1 })
    expect(tsRoot.Driver?.staticMethods?.fromJson?.signatures?.[0]).toMatchObject({ asyncMode: "sync", minArgs: 1, maxArgs: 1 })
    expect(tsRoot.Driver?.staticMethods?.ping?.signatures?.[0]).toMatchObject({ asyncMode: "async", minArgs: 0, maxArgs: 0 })

    const pyRoot = init.surface.python.exogent!
    expect(pyRoot.probe_alias).toMatchObject({ kind: "async_function", execMode: "async", isAsync: true, minPosArgs: 1, maxPosArgs: 3 })
    expect(pyRoot.bound_probe).toMatchObject({ kind: "async_function", execMode: "async", isAsync: true, minPosArgs: 0, maxPosArgs: 2 })
    expect(pyRoot.Cfg?.fields).toEqual({
      name: { optional: false },
      tags: { optional: true },
    })
    expect(pyRoot.Cfg?.properties).toEqual({ label: { execMode: "sync" } })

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

  it("extracts Python modules cleanly via extractPythonApiSurface and extractApiSurface", () => {
    const dir = createMinimalFixtureRepo()
    const py = extractPythonApiSurface(dir)
    expect(py.exogent?.probe_quota?.isAsync).toBe(true)
    expect(py["exogent.adapters"]?.probe_cli_help_sync?.isAsync).toBe(false)

    const full = extractApiSurface(dir)
    expect(full.schemaVersion).toBe(1)
    expect(Object.keys(full.typescript)).toEqual(["./adapters"])
    expect(full.typescriptConditions).toEqual({ "./adapters": ["import", "types"] })
    expect(Object.keys(full.python)).toEqual(["exogent", "exogent.adapters"])
  })
})
