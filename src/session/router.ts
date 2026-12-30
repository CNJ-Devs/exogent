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
  // The original oneshot stream cannot end until it has accepted its first submission.
  let wake!: (submitted: boolean) => void
  const started = new Promise<boolean>(resolve => { wake = resolve })
  let closing: Promise<void> | undefined
  function abort() { void close().catch(() => {}) }
  function close() {
    signal?.removeEventListener("abort", abort)
    closing ??= Promise.resolve().then(() => session.cancel()).finally(() => wake(false))
    return closing
  }
  if (signal?.aborted) abort()
  else signal?.addEventListener("abort", abort, { once: true })
  const transport: SessionTransport = {
    capabilities: session.capabilities,
    async sendTurn(turn) {
      if (closing) throw new Error("Session is closed")
      await session.sendTurn(turn)
      wake(true)
    },
    cancel: close,
    close,
    async *[Symbol.asyncIterator]() {
      try {
        if (await started) yield* session
      } finally {
        await close()
      }
    },
  }
  return Object.defineProperty(transport, "handle", { enumerable: true, get: () => session.handle })
}

export function createSession(adapterOrKind: OneshotCliAdapter | string, input: CreateSessionOptions): SessionTransport {
  const adapter = typeof adapterOrKind === "string" ? getBuiltinAdapter(adapterOrKind) : adapterOrKind
  const { executionMode } = input.options
  const required = requirements(input)
  const interactive = (["interactivePermission", "midTurnSteer", "nativeCancel"] as const).find(key => required[key])
  const native = adapter.kind === "codex" ? createCodexAppServerSession
    : adapter.kind === "antigravity" ? createAcpSession : undefined
  if (executionMode === "session" && !native) throw new UnsupportedCapabilityError("session")
  if (interactive && (executionMode === "oneshot" || !native)) throw new UnsupportedCapabilityError(interactive)
  if (executionMode === "oneshot" || (executionMode === "auto" && !interactive)) {
    try {
      return oneshot(adapter, input)
    } catch (reason) {
      if (executionMode !== "auto" || !native || !(reason instanceof UnsupportedCapabilityError)) throw reason
    }
  }
  if (!native || (executionMode !== "session" && executionMode !== "auto")) {
    throw new UnsupportedCapabilityError(executionMode)
  }
  return native({ ...input, profile: { command: adapter.command, ...input.profile } })
}
