import { readFileSync } from "node:fs"
import type { AgentEvent, ExogentErrorCode, JsonValue, SessionDescriptor, SessionOptions, TurnInput } from "../contracts/index.js"
import type { CliOutput } from "../core/index.js"

export interface GoldenFixtures {
  session: SessionDescriptor
  sessionOptions: SessionOptions
  turn: TurnInput
  events: AgentEvent[]
  cliErrors: { input: JsonValue; code: ExogentErrorCode; retryable: boolean }[]
  cliOutputs: { input: CliOutput; expected: "ok" | ExogentErrorCode }[]
}

/** Fresh copies keep mutations in one consumer's conformance tests local to that test. */
export function loadGoldenFixtures(): GoldenFixtures {
  function load(name: string) {
    return JSON.parse(readFileSync(new URL(`../../fixtures/${name}.json`, import.meta.url), "utf8"))
  }
  return {
    session: load("session"),
    sessionOptions: load("session-options"),
    turn: load("turn"),
    events: load("events"),
    cliErrors: load("cli-errors"),
    cliOutputs: load("cli-outputs"),
  }
}
