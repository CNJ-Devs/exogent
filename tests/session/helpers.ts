import { mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { Ajv2020 } from "ajv/dist/2020.js"
import { expect, onTestFinished } from "vitest"
import { schemaUrls, type AgentEvent, type TurnInput } from "../../src/contracts/index.js"
import { createSession, type CreateSessionOptions, type SessionTransport } from "../../src/session/index.js"

const validate = new Ajv2020({ strict: true }).compile(JSON.parse(readFileSync(schemaUrls.agentEvent, "utf8")))

export const native = { executionMode: "session", trustProfile: "host-workspace" } as const
export const turn = { turnId: "caller-turn", prompt: "hello 🌍\nnext line" }

interface Frame {
  id?: number | string
  method?: string
  params?: Record<string, unknown>
  result?: unknown
  error?: unknown
}

export function fixture(kind: string, overrides: Partial<CreateSessionOptions> = {},
  factory: (input: CreateSessionOptions) => SessionTransport = input => createSession(kind, input)) {
  const dir = mkdtempSync(join(tmpdir(), "exogent-rpc-"))
  const path = join(dir, "trace")
  const pids: number[] = []
  const session = factory({
    cwd: process.cwd(), options: native, timeoutMs: 3_000,
    profile: { command: process.execPath, commandArgs: [fileURLToPath(new URL("./fake-server.mjs", import.meta.url))] },
    spawnTransport(spec, launch) {
      const child = launch(spec)
      if (child.pid) pids.push(child.pid)
      return child
    },
    ...overrides, envOverrides: { TRACE: path, ...overrides.envOverrides },
  })
  onTestFinished(async () => {
    try {
      await session.close()
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
  const iterator = session[Symbol.asyncIterator]()
  const trace = (): Frame[] => readFileSync(path, "utf8").trim().split("\n").map(line => JSON.parse(line))
  async function next(): Promise<AgentEvent> {
    const value = await iterator.next()
    expect(value.done).toBe(false)
    expect(validate(value.value), JSON.stringify(validate.errors)).toBe(true)
    return value.value
  }
  async function run(submission: TurnInput = turn) {
    await session.sendTurn(submission)
    const events: AgentEvent[] = []
    for (;;) {
      const event = await next()
      expect(event.turnId).toBe(submission.turnId)
      events.push(event)
      if (event.type === "turn_completed" || event.type === "error") return events
    }
  }
  return { session, iterator, trace, run, next, pids }
}
