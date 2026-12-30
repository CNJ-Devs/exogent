/** Node enumerates inherited keys and copies host coverage settings even into replacement environments. */
export function replacementEnvironment<T extends NodeJS.ProcessEnv>(env: T): T {
  Object.setPrototypeOf(env, null)
  if (!Object.hasOwn(env, "NODE_V8_COVERAGE")) {
    Object.defineProperty(env, "NODE_V8_COVERAGE", { value: undefined, writable: true, configurable: true })
  }
  return env
}
