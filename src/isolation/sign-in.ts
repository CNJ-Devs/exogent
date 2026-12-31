import { getBuiltinAdapter, type AdapterProfile, type OneshotCliAdapter } from "../adapters/index.js"
import { UnsupportedCapabilityError } from "../core/index.js"
import { isolatedProfile } from "./profile.js"
import type { IsolatedAppConfig, IsolatedSignInSpec } from "./types.js"

const commands = new Map([
  ["codex", ["login"]], ["claude", ["auth", "login"]], ["opencode", ["auth", "login"]],
  ["antigravity", ["login"]], ["cursor", ["login"]],
])

/** Describe an interactive launch without writing files or starting a process. Prepare a new profile before use. */
export function createIsolatedSignInSpec(adapterOrKind: string | OneshotCliAdapter, isolation: IsolatedAppConfig,
  profile: AdapterProfile = {}): IsolatedSignInSpec {
  const adapter = typeof adapterOrKind === "string" ? getBuiltinAdapter(adapterOrKind) : adapterOrKind
  const args = profile.signInArgs ?? commands.get(adapter.kind)
  if (profile.command === "" || (profile.command === undefined && !adapter.command && !adapter.resolveCommand) || !args) {
    throw new UnsupportedCapabilityError("signIn")
  }
  const prepared = isolatedProfile(isolation, adapter.kind, profile.env, false)
  const command = profile.command ?? adapter.resolveCommand?.(profile, prepared.env) ?? adapter.command
  if (!command) throw new UnsupportedCapabilityError("signIn")
  return { command, args: [...profile.commandArgs ?? [], ...args], ...prepared, cwd: prepared.profileDir }
}
