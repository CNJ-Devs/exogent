import { exec, execFile, execFileSync, execSync, fork, spawn, spawnSync } from "node:child_process"
import { accessSync, lstatSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest"
import { codexAdapter, customAdapter, preflight } from "../../src/adapters/index.js"
import { kinds } from "./helpers.js"

vi.mock("node:child_process")
vi.mock("node:fs", async importOriginal => {
  const fs = await importOriginal<typeof import("node:fs")>()
  return {
    ...fs,
    accessSync: vi.fn(fs.accessSync),
    // TMPDIR can itself be inside a checkout. Only expose markers created by the fixture.
    lstatSync: vi.fn((...args: Parameters<typeof fs.lstatSync>) =>
      String(args[0]).startsWith(prefix) ? fs.lstatSync(...args) : undefined),
  }
})

const prefix = join(realpathSync.native(tmpdir()), "exogent-preflight-")

beforeEach(() => { vi.clearAllMocks() })

afterEach(() => {
  for (const launch of [exec, execFile, execFileSync, execSync, fork, spawn, spawnSync]) {
    expect(launch).not.toHaveBeenCalled()
  }
})

function workspace() {
  const cwd = mkdtempSync(prefix)
  onTestFinished(() => rmSync(cwd, { recursive: true, force: true }))
  return cwd
}

const skip = "--skip-git-repo-check"

describe("workspace preflight", () => {
  it.each(kinds)("rejects missing and non-directory cwd before %s options can take effect", kind => {
    const root = workspace()
    const file = join(root, "private-file")
    writeFileSync(file, "")
    for (const cwd of ["", join(root, "private-missing"), file, join(file, "child"), root + "\0"]) {
      const result = preflight(kind, { cwd, profile: { extraArgs: [skip] } })
      expect(result).toMatchObject({
        ok: false, error: { code: "process_failed", retryable: false, message: expect.stringMatching(/directory|workspace|cwd/i) },
      })
      expect(JSON.stringify(result)).not.toContain("exogent-preflight-")
    }
  })

  it("fails closed without echoing access errors from cwd or its ancestors", () => {
    const cwd = workspace()
    const deny = () => { throw Object.assign(new Error("private " + cwd), { code: "EACCES" }) }
    vi.mocked(accessSync).mockImplementationOnce(deny)
    vi.mocked(lstatSync).mockImplementationOnce(deny)
    const denied = preflight("codex", { cwd, profile: { extraArgs: [skip] } })
    expect(lstatSync).not.toHaveBeenCalled()
    for (const result of [denied, preflight("codex", { cwd })]) {
      expect(result).toMatchObject({ ok: false, error: { code: "permission_denied", retryable: false } })
      expect(JSON.stringify(result)).not.toContain("private")
    }
  })

  it("calls the adapter hook only for a valid directory and returns its verdict", () => {
    const cwd = workspace()
    const verdict = { ok: false, error: { code: "permission_denied", message: "Choose another workspace.", retryable: false } } as const
    const check = vi.fn(() => verdict)
    const adapter = { ...customAdapter, preflight: check }
    expect(preflight(adapter, { cwd: join(cwd, "missing") }).ok).toBe(false)
    expect(check).not.toHaveBeenCalled()
    expect(preflight(adapter, { cwd })).toEqual(verdict)
    expect(check).toHaveBeenCalledOnce()
  })

  it("requires a Git workspace only for Codex", () => {
    const cwd = workspace()
    for (const kind of kinds) {
      const result = preflight(kind, { cwd })
      if (kind === "codex") {
        expect(result).toMatchObject({
          ok: false, error: { code: "permission_denied", retryable: false, message: expect.stringMatching(/git/i) },
        })
        expect(JSON.stringify(result)).not.toContain("exogent-preflight-")
      } else expect(result).toEqual({ ok: true })
    }
  })

  it.each(["directory", "file"])("accepts a .git %s at the root and from nested packages", type => {
    const cwd = workspace()
    const marker = join(cwd, ".git")
    if (type === "directory") mkdirSync(marker)
    else writeFileSync(marker, "gitdir: ../repo/.git/worktrees/linked\n")
    const nested = join(cwd, "packages", "app")
    mkdirSync(nested, { recursive: true })
    expect(preflight(codexAdapter, { cwd })).toEqual({ ok: true })
    expect(preflight(codexAdapter, { cwd: nested })).toEqual({ ok: true })
  })

  it("walks physical ancestors when a directory link enters or leaves a repository", () => {
    const root = workspace()
    const repo = join(root, "repo")
    const nested = join(repo, "pkg")
    const outside = join(root, "outside")
    mkdirSync(nested, { recursive: true })
    mkdirSync(join(repo, ".git"))
    mkdirSync(outside)
    symlinkSync(nested, join(root, "into"), "junction")
    symlinkSync(outside, join(repo, "out"), "junction")
    expect(preflight("codex", { cwd: join(root, "into") }).ok).toBe(true)
    expect(preflight("codex", { cwd: join(repo, "out") }).ok).toBe(false)
  })

  it("honors only an explicit Codex option and leaves the profile unchanged", () => {
    const cwd = workspace()
    const profile = Object.freeze({ extraArgs: Object.freeze(["--json", skip, "--", "tail"]) })
    expect(preflight("codex", { cwd, profile })).toEqual({ ok: true })
    expect(lstatSync).not.toHaveBeenCalled()
    for (const extraArgs of [["--", skip], [skip + "=false"], ["--model", skip], ["-c", skip], ["--config=x=" + skip]]) {
      expect(preflight("codex", { cwd, profile: { extraArgs } }).ok).toBe(false)
    }
    expect(preflight("codex", { cwd, profile: { commandArgs: [skip] } }).ok).toBe(false)
    expect(preflight("codex", { cwd, profile: { extraArgs: [skip, "--model"] } }).ok).toBe(false)
  })
})
