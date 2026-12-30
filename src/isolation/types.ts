/** The application owns this private directory and coordinates access to it across launches. */
export interface IsolatedAppConfig {
  profileDir: string
  envAllowlist?: readonly string[]
  /** Narrow the baseline. Use envAllowlist for additional host variables. */
  baseEnvKeys?: readonly string[]
  envOverrides?: Readonly<Record<string, string | undefined>>
  disableGlobalMcp?: true
  allowHostAuthFallback?: false
  /** Cursor on macOS uses a fixed Keychain identity. Set only when the caller provides a separate OS Keychain. */
  isolatedKeychain?: true
}

export interface IsolatedProfile {
  profileDir: string
  /** Complete replacement environment. Merging it into process.env would restore host credentials. */
  env: Record<string, string>
}

export interface IsolatedSignInSpec extends IsolatedProfile {
  command: string
  args: string[]
  cwd: string
}
