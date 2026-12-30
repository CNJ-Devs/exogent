import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"

const consumer = mkdtempSync(join(tmpdir(), "exogent-consumer-"))
const options = {
  cwd: consumer,
  env: { ...process.env, npm_config_cache: join(consumer, "cache"), npm_config_update_notifier: "false" },
}

function npm(args, cwd = consumer) {
  const config = { ...options, cwd, encoding: "utf8" }
  if (process.env.npm_execpath) return execFileSync(process.execPath, [process.env.npm_execpath, ...args], config)
  return execFileSync("npm", args, { ...config, shell: process.platform === "win32" })
}

try {
  // npm resolves the SDK's required Zod peer even with an empty offline cache.
  const packages = JSON.parse(npm([
    "pack", "--json", "--offline", "--ignore-scripts", "--pack-destination", consumer,
    ".", "./node_modules/@agentclientprotocol/sdk", "./node_modules/zod",
  ], process.cwd()))
  const [packed] = packages
  assert(packed.files.every(({ path }) => /^(dist\/|schemas\/|fixtures\/|package\.json$|LICENSE|README)/.test(path)))
  writeFileSync(join(consumer, "package.json"), '{"private":true,"type":"module"}')
  npm(["install", "--ignore-scripts", "--offline", "--no-fund", "--no-audit", "--no-save",
    ...packages.map(({ filename }) => "./" + filename)])

  const fixture = name => readFileSync(join(consumer, "node_modules/exogent/fixtures", name + ".json"), "utf8")
  writeFileSync(join(consumer, "consumer.mts"), `
    import assert from "node:assert/strict"
    import { readFileSync } from "node:fs"
    import { schemaUrls, executionModes, trustProfiles, exogentErrorCodes, type ExogentSession } from "exogent/contracts"
    import { assertCapabilities, verifyCliOutput } from "exogent/core"
    import { spawnProcessGroup, stopProcessGroup, probeProcessAlive, watchStateFile } from "exogent/process"
    import { createAcpSession, type SessionTransport } from "exogent/session"
    import { loadGoldenFixtures, type GoldenFixtures } from "exogent/testing"

    const fixtures: GoldenFixtures = {
      session: ${fixture("session")}, sessionOptions: ${fixture("session-options")}, turn: ${fixture("turn")},
      events: ${fixture("events")}, cliErrors: ${fixture("cli-errors")}, cliOutputs: ${fixture("cli-outputs")}
    }
    assert.deepEqual(loadGoldenFixtures(), fixtures)
    const capabilities: ExogentSession["capabilities"] = fixtures.session.capabilities
    assertCapabilities(capabilities, fixtures.turn)
    assert(verifyCliOutput({ exitCode: 0, envelope: { result: "ok" } }).ok)
    for (const fn of [spawnProcessGroup, stopProcessGroup, probeProcessAlive, watchStateFile]) assert.equal(typeof fn, "function")
    const session: SessionTransport = createAcpSession({
      profile: {}, cwd: process.cwd(), options: { executionMode: "session", trustProfile: "host-workspace" },
    })
    assert.equal(session.route?.transport, "acp-v1")
    await session.close()
    const read = (url: URL) => JSON.parse(readFileSync(url, "utf8"))
    for (const url of Object.values(schemaUrls)) assert(read(url).$schema)
    const options = read(schemaUrls.sessionOptions).$defs
    assert.deepEqual(executionModes, options.ExecutionMode.enum)
    assert.deepEqual(trustProfiles, options.TrustProfile.enum)
    assert.deepEqual(exogentErrorCodes, read(schemaUrls.agentEvent).$defs.ExogentErrorCode.enum)
  `)
  execFileSync(process.execPath, [
    resolve("node_modules/typescript/bin/tsc"), "--strict", "--exactOptionalPropertyTypes", "--module", "NodeNext",
    "--target", "es2022", "--lib", "es2022", "--types", "node", "--typeRoots", resolve("node_modules/@types"), "consumer.mts",
  ], { ...options, stdio: "inherit" })
  execFileSync(process.execPath, ["consumer.mjs"], { ...options, stdio: "inherit" })
  process.stdout.write(`Installed ${packed.filename} offline and verified 5 typed ESM subpaths.\n`)
} finally {
  rmSync(consumer, { recursive: true, force: true })
}
