import { isObject } from "../core/errors.js"
import type { SessionLaunchSpec } from "./types.js"

function text(value: unknown): value is string {
  return typeof value === "string" && !value.includes("\0")
}

export function launchSpec(command: unknown, args: unknown = [], env: unknown = {}): Required<SessionLaunchSpec> {
  if (!text(command) || !command.trim()) throw new TypeError("Invalid launch command")
  if (!Array.isArray(args) || ![...args].every(text)) throw new TypeError("Invalid launch arguments")
  if (!isObject(env) || Object.entries(env).some(([key, value]) =>
    !key || /[=\0]/.test(key) || !text(value))) throw new TypeError("Invalid launch environment")
  return { command, args: [...args], env: { ...env } as Record<string, string> }
}
