import { describe, expect, it, vi } from "vitest"
import { parseAcpRegistryEntry as fromRoot } from "../../src/index.js"
import { parseAcpRegistryEntry as parse } from "../../src/session/index.js"

const metadata = {
  id: "sample-agent", name: "Sample", description: "Test agent", version: "3.12.7",
  license_url: "https://example.invalid/license",
}
const archive = "https://example.invalid/release.tar.gz"
const linux = { platform: "linux", arch: "x64" }
const binary = { "linux-x86_64": { archive, cmd: "./agent" } }
const npx = { package: "@example/agent@3.12.7", args: ["--acp"], env: { EXAMPLE: "1" } }
const uvx = { package: "agent==3.12.7", args: ["serve", "two words"] }
const entry = { ...metadata, distribution: { binary, npx, uvx } }

describe("offline ACP Registry v1", () => {
  it("exports the same parser and distinguishes registry format from agent release", () => {
    expect(fromRoot).toBe(parse)
    expect(parse(entry, { ...linux, registryVersion: "1.0.0" })).toEqual({ command: "./agent", args: [], env: {} })
    const schema = "https://cdn.agentclientprotocol.com/registry/v1/latest/agent.schema.json"
    expect(parse({ ...entry, $schema: schema }, linux).command).toBe("./agent")
    expect(() => parse({ ...entry, $schema: schema.replace("/v1/", "/v2/") }, linux)).toThrow(TypeError)
    for (const registryVersion of ["2.0.0", "0.9.1", "1.", "1.0.0-preview.1", ""]) {
      expect(() => parse(entry, { ...linux, registryVersion })).toThrow(TypeError)
      expect(() => parse({ ...entry, registryVersion }, linux)).toThrow(TypeError)
    }
  })

  it.each([
    ["darwin", "arm64", "darwin-aarch64"], ["darwin", "x64", "darwin-x86_64"],
    ["linux", "aarch64", "linux-aarch64"], ["linux", "x86_64", "linux-x86_64"],
    ["linux", "arm64", "linux-aarch64-musl"], ["linux", "x64", "linux-x86_64-musl"],
    ["windows", "arm64", "windows-aarch64"], ["win32", "x64", "windows-x86_64"],
  ])("resolves %s/%s to exactly %s and snapshots argv/env", (platform, arch, target) => {
    const spec = { archive, sha256: "aB".repeat(32), cmd: "./" + target, args: ["agent", "stdio"], env: { KEY: "a b" } }
    const manifest = { ...metadata, distribution: { binary: { ...binary, [target]: spec } } }
    const launch = parse(manifest, { platform, arch, ...(target.endsWith("musl") && { libc: "musl" }) })
    spec.args.push("later")
    spec.env.KEY = "changed"
    expect(launch).toEqual({ command: "./" + target, args: ["agent", "stdio"], env: { KEY: "a b" } })
  })

  it("requires explicit package runner selection and never silently substitutes another target", () => {
    const packages = { ...metadata, distribution: { npx, uvx } }
    expect(() => parse(packages)).toThrow()
    expect(() => parse(packages, linux)).toThrow(RangeError)
    expect(() => parse(entry, { platform: "win32", arch: "arm64" })).toThrow(RangeError)
    expect(() => parse(entry, { ...linux, libc: "musl" })).toThrow(RangeError)
    expect(() => parse(entry, { platform: "linux", arch: "riscv64" })).toThrow(TypeError)
    expect(parse(entry, { distribution: "npx" })).toEqual({
      command: "npx", args: [npx.package, "--acp"], env: { EXAMPLE: "1" },
    })
    expect(parse(packages, { distribution: "uvx" })).toEqual({
      command: "uvx", args: [uvx.package, "serve", "two words"], env: {},
    })
  })

  it("only resolves the stable channel without any network access", () => {
    const fetch = vi.spyOn(globalThis, "fetch")
    try {
      const preview = { version: "4.0.0-preview.1", distribution: { npx: { package: "other" } } }
      expect(parse({ ...entry, preview }, { distribution: "npx" }).args[0]).toBe(npx.package)
      expect(fetch).not.toHaveBeenCalled()
    } finally {
      fetch.mockRestore()
    }
  })

  it("requires a valid license URL except for the v1 schema exemption", () => {
    const { license_url, ...withoutLicense } = entry
    expect(() => parse(withoutLicense, linux)).toThrow(TypeError)
    expect(() => parse({ ...withoutLicense, license_url: "invalid" }, linux)).toThrow(TypeError)
    expect(parse({ ...withoutLicense, id: "dimcode" }, linux).command).toBe("./agent")
    expect(() => parse({ ...withoutLicense, id: "dimcode", license_url: false }, linux)).toThrow(TypeError)
  })

  it("rejects malformed entries, including unselected distributions and launches", () => {
    for (const bad of [
      null, [], 0, {}, { ...entry, id: "Bad Agent" }, { ...entry, name: " " }, { ...entry, version: "1" },
      { ...entry, version: "0.1.0-rc.1" }, { ...entry, description: 1 }, { ...entry, authors: [1] },
      { ...entry, website: "not a URL" }, { ...entry, preview: { version: "1.2.3" } },
      ...[null, [], {}, { zip: {} }, { binary: {} }, { binary: { linux: { archive, cmd: "example" } } },
        { binary, npx: { package: "-y" } }, { binary, uvx: { package: "" } }, { binary, npx: null },
        { binary, uvx: { package: "a", env: { KEY: false } } }, { binary, npx: { ...npx, command: "other" } },
      ].map(distribution => ({ ...metadata, distribution })),
    ]) expect(() => parse(bad, linux)).toThrow(TypeError)
    for (const invalid of [
      { archive: undefined }, { archive: "invalid" }, { cmd: "" }, { cmd: "a\0b" }, { cmd: ["x"] },
      { cmd: "npx" }, { cmd: "./uvx" }, { cmd: "C:\\bin\\NPX.CMD" }, { sha256: "xyz" },
      { args: "--acp" }, { args: [1] }, { args: ["\0"] }, { env: [] }, { env: { a: 1 } },
      { env: { "a=b": "b" } }, { env: { a: "b\0c" } }, { unexpected: "value" },
    ]) {
      const target = { ...binary["linux-x86_64"], ...invalid }
      expect(() => parse({ ...metadata, distribution: { binary: { "linux-x86_64": target } } }, linux))
        .toThrow(TypeError)
    }
  })
})
