import { createOneshotSession, getBuiltinAdapter, type OneshotCliAdapter } from "../adapters/index.js"
import { assertCapabilities, UnsupportedCapabilityError } from "../core/index.js"
import { createAcpSession } from "./acp.js"
import { createCodexAppServerSession } from "./codex-app-server.js"
import { requirements } from "./runtime.js"
import type { CreateSessionOptions, SessionTransport } from "./types.js"

function oneshot(adapter: OneshotCliAdapter, input: CreateSessionOptions): SessionTransport {
  const session = createOneshotSession(adapter, input)
  assertCapabilities(session.capabilities, requirements(input))
  const { signal } = input
  const sendTurn = session.sendTurn.bind(session)
  const cancel = session.cancel.bind(session)
  let closed = false
  function abort() { void close() }
  async function close() {
    closed = true
    signal?.removeEventListener("abort", abort)
    await cancel()
  }
  session.sendTurn = async turn => {
    if (closed || signal?.aborted) throw new Error("Session is closed")
    await sendTurn(turn)
    if (signal?.aborted) await close()
    else signal?.addEventListener("abort", abort, { once: true })
  }
  session.cancel = close
  return Object.assign(session, { close })
}

export function createSession(adapterOrKind: OneshotCliAdapter | string, input: CreateSessionOptions): SessionTransport {
  const adapter = typeof adapterOrKind === "string" ? getBuiltinAdapter(adapterOrKind) : adapterOrKind
  const { executionMode } = input.options
  const required = requirements(input)
  const interactive = required.interactivePermission || required.midTurnSteer || required.nativeCancel
  if (executionMode === "oneshot" || (executionMode === "auto" && !interactive)) {
    try {
      return oneshot(adapter, input)
    } catch (reason) {
      if (executionMode !== "auto" || !(reason instanceof UnsupportedCapabilityError)
        || (adapter.kind !== "codex" && adapter.kind !== "antigravity")) throw reason
    }
  }
  if (executionMode !== "session" && executionMode !== "auto") throw new UnsupportedCapabilityError(executionMode)
  const config = { ...input, profile: { command: adapter.command, ...input.profile } }
  if (adapter.kind === "codex") return createCodexAppServerSession(config)
  if (adapter.kind === "antigravity") return createAcpSession(config)
  if (executionMode === "auto") return oneshot(adapter, input)
  throw new UnsupportedCapabilityError("session")
}
