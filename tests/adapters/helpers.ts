import { fileURLToPath } from "node:url"
import type { AgentEvent, ExogentSession, TurnInput } from "../../src/contracts/index.js"
import { createOneshotSession, getBuiltinAdapter, type AdapterProfile, type CreateSessionInput } from "../../src/adapters/index.js"

export const fake: AdapterProfile = {
  command: process.execPath,
  commandArgs: [fileURLToPath(new URL("./fake-cli.mjs", import.meta.url))],
}
export const turn = { turnId: "t1", prompt: "explain 🌍\nnext line" }
export const options = { executionMode: "auto", trustProfile: "host-workspace" } as const
export const kinds = ["codex", "claude", "antigravity", "opencode", "cursor", "custom"] as const

export function session(kind: string, input: Partial<CreateSessionInput> = {}) {
  return createOneshotSession(getBuiltinAdapter(kind), { cwd: process.cwd(), profile: fake, options, ...input })
}

export async function collect(stream: ExogentSession): Promise<AgentEvent[]> {
  const events: AgentEvent[] = []
  for await (const event of stream) events.push(event)
  return events
}

export async function run(kind: string, input: Partial<CreateSessionInput>, request: TurnInput = turn) {
  const stream = session(kind, input)
  await stream.sendTurn(request)
  return collect(stream)
}

export function lines(...records: unknown[]): string {
  return records.map(record => JSON.stringify(record)).join("\r\n")
}
