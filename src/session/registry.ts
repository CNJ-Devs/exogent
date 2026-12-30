import { isObject } from "../core/errors.js"
import { launchSpec } from "./launch.js"
import type { SessionLaunchSpec } from "./types.js"

export interface AcpRegistryOptions {
  /** Version of the enclosing registry. An agent's own version describes its release. */
  registryVersion?: string
  /** Package runners require explicit selection, even when no matching binary exists. */
  distribution?: "binary" | "npx" | "uvx"
  /** Binary selection requires platform and arch. Both Node and registry names are accepted. */
  platform?: string
  arch?: string
  libc?: "glibc" | "musl"
}

function invalid(field: string): never {
  throw new TypeError("Invalid ACP Registry " + field)
}

function identifier(value: unknown, pattern: RegExp, field: string) {
  if (typeof value !== "string" || !pattern.test(value)) invalid(field)
  return value
}

function record(value: unknown, fields: string[], name: string) {
  if (!isObject(value) || !Object.keys(value).length || Object.keys(value).some(key => !fields.includes(key))) {
    invalid(name)
  }
  return value
}

function uri(value: unknown, field: string) {
  if (typeof value !== "string" || !URL.canParse(value) || /[\s\0]/.test(value)) invalid(field)
}

const targets = [
  "darwin-aarch64", "darwin-x86_64", "linux-aarch64", "linux-x86_64",
  "linux-aarch64-musl", "linux-x86_64-musl", "windows-aarch64", "windows-x86_64",
]

function binaryTarget({ platform, arch, libc }: AcpRegistryOptions) {
  const os = platform === "win32" ? "windows" : platform
  const cpu = arch === "arm64" ? "aarch64" : arch === "x64" ? "x86_64" : arch
  if (libc !== undefined && (os !== "linux" || (libc !== "glibc" && libc !== "musl"))) invalid("libc")
  if (cpu !== "aarch64" && cpu !== "x86_64") invalid("architecture")
  const target = os + "-" + cpu + (libc === "musl" ? "-musl" : "")
  if (!targets.includes(target)) invalid("binary target")
  return target
}

function distributions(value: unknown) {
  const distribution = record(value, ["binary", "npx", "uvx"], "distribution")
  const launches = new Map<string, Required<SessionLaunchSpec>>()
  if ("binary" in distribution) {
    for (const [target, raw] of Object.entries(record(distribution.binary, targets, "binary targets"))) {
      const spec = record(raw, ["archive", "sha256", "cmd", "args", "env"], "binary")
      uri(spec.archive, "archive")
      if ("sha256" in spec) identifier(spec.sha256, /^[a-f\d]{64}$/i, "sha256")
      const launch = launchSpec(spec.cmd, spec.args, spec.env)
      // A package runner disguised as a binary must not bypass the caller's distribution choice.
      if (/(?:^|[\\/])(?:npx|uvx)(?:\.(?:exe|cmd|bat|ps1))?$/i.test(launch.command.trim())) invalid("binary command")
      launches.set(target, launch)
    }
  }
  for (const runner of ["npx", "uvx"]) {
    if (!(runner in distribution)) continue
    const spec = record(distribution[runner], ["package", "args", "env"], runner)
    const pkg = identifier(spec.package, /^(?!-)[^\s\0]+$/, "package")
    const launch = launchSpec(runner, spec.args, spec.env)
    launches.set(runner, { ...launch, args: [pkg, ...launch.args] })
  }
  return launches
}

/** Resolve stable agent.json data only. The caller supplies the target and provisions any binary archive. */
export function parseAcpRegistryEntry(entry: unknown, options: AcpRegistryOptions = {}): Required<SessionLaunchSpec> {
  if (!isObject(entry)) invalid("entry")
  for (const version of [options.registryVersion, entry.registryVersion, entry.schemaVersion]) {
    if (version !== undefined) identifier(version, /^1\.\d+\.\d+$/, "version")
  }
  if ("$schema" in entry) {
    const schema = identifier(entry.$schema, /\S/, "schema")
    const major = /(?:^|\/)registry\/v([^/]+)\//.exec(schema)?.[1]
    if (major !== undefined && major !== "1") invalid("version")
  }
  identifier(entry.id, /^[a-z][a-z\d-]*$/, "agent ID")
  identifier(entry.version, /^\d+\.\d+\.\d+$/, "agent version")
  for (const field of ["name", "description"]) identifier(entry[field], /\S/, field)
  // The v1 agent schema exempts only DimCode from the license URL requirement.
  if (entry.id !== "dimcode" || "license_url" in entry) uri(entry.license_url, "license_url")
  for (const field of ["repository", "website"]) if (field in entry) uri(entry[field], field)
  for (const field of ["license", "icon"]) if (field in entry && typeof entry[field] !== "string") invalid(field)
  if ("authors" in entry && (!Array.isArray(entry.authors) || entry.authors.some(a => typeof a !== "string"))) {
    invalid("authors")
  }
  if ("preview" in entry) {
    const preview = record(entry.preview, ["version", "distribution"], "preview")
    identifier(preview.version, /^\d+\.\d+\.\d+(-preview\.\d+)?$/, "preview version")
    distributions(preview.distribution)
  }
  const launches = distributions(entry.distribution)
  const distribution = Object.hasOwn(options, "distribution") ? options.distribution : "binary"
  if (distribution !== "binary" && distribution !== "npx" && distribution !== "uvx") invalid("distribution choice")
  const launch = launches.get(distribution === "binary" ? binaryTarget(options) : distribution)
  if (!launch) throw new RangeError("Requested ACP Registry distribution unavailable")
  return launch
}
