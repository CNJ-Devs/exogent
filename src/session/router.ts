import { createHash } from "node:crypto"
import { join, resolve } from "node:path"
import { scopedServers, sessionEnvironment } from "../adapters/child.js"
import { createAdapterRegistry, createOneshotSession, type OneshotCliAdapter } from "../adapters/index.js"
import { mergeProbeEnv } from "../adapters/probe.js"
import type { AdapterCapabilities } from "../contracts/index.js"
import { isObject } from "../core/errors.js"
import { assertCapabilities, UnsupportedCapabilityError } from "../core/index.js"
import { acp } from "./acp.js"
import { claude } from "./claude-stream.js"
import { codex } from "./codex-app-server.js"
import { launchSpec } from "./launch.js"
import { createNativeSession, requirements, type NativeCandidate } from "./runtime.js"
import type { CreateSessionOptions, SessionLaunchSpec, SessionRoute, SessionTransport } from "./types.js"

const adapters = createAdapterRegistry()
const nativeAcp = new Set(["antigravity", "opencode", "cursor"])

function oneshot(adapter: OneshotCliAdapter, input: CreateSessionOptions, route: SessionRoute, scope: string): SessionTransport {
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
    route,
    get identity() { return session.identity },
    get process() { return session.process },
    get binding() {
      const sessionId = session.identity?.nativeSessionId
      if (sessionId) return { ...route, scope, sessionId }
    },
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

function scopeKey(input: CreateSessionOptions, route: SessionRoute, launch: SessionLaunchSpec) {
  const { profileId, profile, isolation, envOverrides, options } = input
  const sandbox = profile.sandbox ?? input.sandbox
  const scope = [route, profileId, input.cwd, options.trustProfile, isolation, profile,
    route.transport === claude.transport ? [sandbox, profile.model ?? input.model] : sandbox ?? "workspace-write",
    envOverrides, options.attachMcpServers ?? [], launch]
  // Object key order may change in storage. An explicit env deletion must remain distinct from omission.
  const data = JSON.stringify(scope, (_, value) => isObject(value)
    ? Object.fromEntries(Object.keys(value).sort().map(key => [key, value[key]])) : value ?? null)
  return createHash("sha256").update(data).digest("hex")
}

interface NativeChoice {
  protocol: NativeCandidate["protocol"]
  source: SessionRoute["source"]
  defaultArgs?: readonly string[]
}

function nativeChoices(agentId: string, input: CreateSessionOptions) {
  const choices: NativeChoice[] = []
  const { transport, launch, acpBridge, sessionId, resume } = input
  const selected = transport ?? resume?.transport
  if (agentId === "claude") {
    const override = launch && (transport === claude.transport || resume?.source === "launch")
    choices.push({ protocol: claude, source: override ? "launch" : "profile" })
  }
  // A saved protocol alone cannot distinguish an App Server override from an alternate ACP launch.
  const appLaunch = launch && (transport === codex.transport
    || (resume?.transport === codex.transport && resume.source === "launch"))
  if (agentId === "codex" || (appLaunch && agentId !== "claude")) {
    // Ephemeral is a thread/start setting. A persisted thread cannot be resumed as ephemeral.
    const protocol = sessionId ? { ...codex, capabilities: Object.freeze({ ...codex.capabilities, ephemeral: false }) } : codex
    choices.push({ protocol, source: appLaunch ? "launch" : "profile", defaultArgs: ["app-server", "--stdio"] })
  }
  if (launch && (agentId !== "claude" || selected === acp.transport)) choices.push({ protocol: acp, source: "launch" })
  else if (nativeAcp.has(agentId)) choices.push({ protocol: acp, source: "profile", defaultArgs: ["acp"] })
  else if (selected === acp.transport && input.profile.command && !acpBridge && agentId !== "claude") {
    choices.push({ protocol: acp, source: "profile" })
  }
  if (acpBridge) choices.push({ protocol: acp, source: "acpBridge" })
  return choices.filter(choice => (selected === undefined || choice.protocol.transport === selected)
    && (!resume || resume.source === choice.source))
}

function snapshot(input: CreateSessionOptions, agentId: string): CreateSessionOptions {
  const { signal, spawnTransport, onPermissionRequest, onQuotaObservation, isTransportAvailable, ...data } = input
  const config = { ...input, ...structuredClone(data), cwd: resolve(input.cwd) }
  const { resume, sessionId, transport } = config
  for (const spec of [config.launch, config.acpBridge]) {
    if (spec !== undefined && !isObject(spec)) throw new TypeError("Invalid session launch")
  }
  if (transport !== undefined && transport !== "oneshot" && transport !== "acp-v1"
    && transport !== "codex-app-server" && transport !== claude.transport) {
    throw new UnsupportedCapabilityError("transport")
  }
  if (resume !== undefined) {
    if (!resume || resume.agentId !== agentId || typeof resume.sessionId !== "string" || !resume.transport
      || (sessionId !== undefined && sessionId !== resume.sessionId)
      || (transport !== undefined && transport !== resume.transport)) throw new UnsupportedCapabilityError("resume")
    config.sessionId = resume.sessionId
  }
  if (config.sessionId !== undefined && !config.sessionId.trim()) throw new TypeError("Missing session ID")
  return config
}

export function createSession(adapterOrKind: OneshotCliAdapter | string, input: CreateSessionOptions): SessionTransport {
  const agentId = typeof adapterOrKind === "string" ? adapterOrKind : adapterOrKind.kind
  if (!agentId.trim()) throw new TypeError("Missing agent ID")
  const adapter = typeof adapterOrKind === "string" ? adapters.get(agentId) : adapterOrKind
  const config = snapshot(input, agentId)
  const { options, profile, resume, sessionId, isTransportAvailable } = config
  const mode = options.executionMode
  if (mode !== "session" && mode !== "oneshot" && mode !== "auto") throw new UnsupportedCapabilityError(mode)
  const explicit = config.transport ?? resume?.transport
  const required = requirements(config)
  const interactive = (["interactivePermission", "midTurnSteer", "nativeCancel"] as const).find(key => required[key])
  const pinned = explicit !== undefined || sessionId !== undefined
  let unsupported: UnsupportedCapabilityError | undefined

  function eligible(route: SessionRoute, capabilities: AdapterCapabilities, launch: SessionLaunchSpec) {
    const scope = scopeKey(config, route, launch)
    if (resume && (resume.source !== route.source || resume.scope !== scope)) throw new UnsupportedCapabilityError("resume")
    try {
      assertCapabilities(capabilities, { ...required, executionMode: route.transport === "oneshot" ? "oneshot" : "session" })
    } catch (reason) {
      if (!(reason instanceof UnsupportedCapabilityError)) throw reason
      unsupported = reason
      return
    }
    if (isTransportAvailable) {
      const available = isTransportAvailable(route)
      if (typeof available !== "boolean") throw new TypeError("Expected a preflight availability decision")
      if (!available) {
        unsupported = new UnsupportedCapabilityError(route.transport)
        return
      }
    }
    unsupported = undefined
    return scope
  }

  const onlyOneshot = mode === "oneshot" || explicit === "oneshot"
  if (interactive && onlyOneshot) throw new UnsupportedCapabilityError(interactive)
  const canAttach = !options.attachMcpServers?.length || adapter?.supportsMcp
  const resolveProfileCommand = (): string | undefined => {
    if (profile.command !== undefined) return profile.command
    if (!adapter) return undefined
    // Never probe the host PATH to rewrite the command when a custom spawnTransport owns execution.
    if (config.spawnTransport || !adapter.resolveCommand) return adapter.command
    const isolation = config.isolation
    const hasPathKey = (keys: unknown) => Array.isArray(keys)
      && keys.some(key => typeof key === "string" && key.toUpperCase() === "PATH")
    const inheritsHostPath = isolation === undefined
      || isolation.baseEnvKeys === undefined
      || hasPathKey(isolation.baseEnvKeys)
      || hasPathKey(isolation.envAllowlist)
    const env = mergeProbeEnv(
      process.env,
      { ...isolation?.envOverrides, ...profile.env, ...config.envOverrides },
      !inheritsHostPath,
    )
    return adapter.resolveCommand(profile, env)
  }
  const resolvedCommand = resolveProfileCommand()
  const hasOneshot = !!(adapter?.capabilities.oneshot && resolvedCommand)
  if (mode !== "session" && (explicit === undefined || explicit === "oneshot") && !interactive && adapter
    && canAttach && resolvedCommand) {
    const route = Object.freeze({ agentId, transport: "oneshot", source: "profile" } as const)
    const capabilities = adapter.capabilitiesFor?.(profile, sessionId, { skipCliProbe: true }) ?? adapter.capabilities
    const scope = eligible(route, capabilities, { command: resolvedCommand })
    if (scope) return oneshot(adapter, config, route, scope)
    if (pinned) throw unsupported ?? new UnsupportedCapabilityError("oneshot")
  }
  if (onlyOneshot) throw unsupported ?? new UnsupportedCapabilityError(canAttach ? "oneshot" : "attachMcpServers")

  const choices = nativeChoices(agentId, config)
  const servers = scopedServers(options, !!config.isolation)
  function next(): NativeCandidate | undefined {
    while (choices.length) {
      const { protocol, source, defaultArgs } = choices.shift()!
      const route = Object.freeze({ agentId, transport: protocol.transport, source })
      const override = source === "profile" ? undefined : config[source]
      const launch = override ? launchSpec(override.command, override.args, override.env)
        : launchSpec(resolvedCommand, [...profile.commandArgs ?? [], ...defaultArgs ?? []])
      const managed = protocol.transport === claude.transport ? [] : protocol.mcpArgs?.(servers) ?? []
      if (!override && agentId === "antigravity" && config.isolation) {
        managed.push("--app-data-dir", join(config.isolation.profileDir, "antigravity"))
      }
      const args = [...launch.args, ...managed, ...(override ? [] : profile.extraArgs ?? [])]
      const scope = eligible(route, protocol.capabilities, { ...launch, args })
      if (scope) {
        // Only caller-supplied arguments are subject to the unmanaged configuration guard.
        const environment = sessionEnvironment(agentId, { ...config, profile: {
          ...profile, env: { ...launch.env, ...profile.env }, extraArgs: [...launch.args, ...profile.extraArgs ?? []],
        } }, config.cwd)
        const capabilities = hasOneshot ? protocol.capabilities : Object.freeze({ ...protocol.capabilities, oneshot: false })
        return {
          route, protocol: { ...protocol, capabilities }, scope,
          prepare: () => ({ command: launch.command, args, cwd: config.cwd, ...environment.prepare() }),
        }
      }
      if (pinned) break
    }
    if (unsupported) throw unsupported
  }
  const first = next()
  if (!first) throw new UnsupportedCapabilityError(explicit ?? interactive ?? "session")
  return createNativeSession(config, first, pinned ? undefined : next)
}

export function createAcpSession(input: CreateSessionOptions & { agentId?: string }): SessionTransport {
  if (input.transport !== undefined && input.transport !== acp.transport) throw new UnsupportedCapabilityError(input.transport)
  const agentId = input.agentId ?? input.resume?.agentId ?? (input.launch ? "custom" : "antigravity")
  return createSession(agentId, { ...input, transport: "acp-v1" })
}

export function createCodexAppServerSession(input: CreateSessionOptions): SessionTransport {
  if (input.transport !== undefined && input.transport !== codex.transport) throw new UnsupportedCapabilityError(input.transport)
  return createSession("codex", { ...input, transport: "codex-app-server" })
}

export function createClaudeStreamSession(input: CreateSessionOptions): SessionTransport {
  if (input.transport !== undefined && input.transport !== claude.transport) throw new UnsupportedCapabilityError(input.transport)
  return createSession("claude", { ...input, transport: claude.transport })
}
