# exogent

Streaming contracts, process-group reliability primitives, isolated app trust profiles, bidirectional session routers, and normalized CLI adapters for driving external coding agents (**App → Agents**).

## What it does

- **Contracts (`exogent/contracts`)** — Language-agnostic Layer 0 JSON Schemas (`schemas/`) and TypeScript types for `ExogentSession`, turns, `AgentEvent` streams, normalized error codes, `ExecutionMode`, and `TrustProfile`.
- **Core verification (`exogent/core`)** — Capability assertions, flag precedence/deduplication, CLI error normalization, and envelope output verification.
- **Process reliability (`exogent/process`)** — Process-group spawning and teardown (`spawnProcessGroup`, `stopProcessGroup`), PID start-time fingerprinting (`captureProcessStartTime`, `probeProcessAlive`), and state-file watching.
- **Isolation (`exogent/isolation`)** — Declarative `isolated-app` trust profiles with symlink-safe app-owned config directories, allowlisted environments, scoped MCP server mounting, and explicit sign-in hooks.
- **Bidirectional sessions (`exogent/session`)** — Native session transports (Codex App Server and ACP v1), fail-closed permission request handling, and capability-aware `auto` execution routing.
- **CLI adapters (`exogent/adapters`)** — Normalized invocation, streaming output parsing, health checks, and usage extraction for Codex, Claude Code, Antigravity, OpenCode, Cursor, and custom CLI profiles.
- **Golden fixtures (`exogent/testing`)** — Cross-language conformance vectors (`fixtures/`) shared by downstream runtimes.

Task persistence, multi-agent coordination, OS sandbox engines, and host UI panels stay outside `exogent`.

## Subpath Exports

| Subpath | Role |
| :--- | :--- |
| `exogent/contracts` | Layer 0 TypeScript types, error codes, and `schemaUrls` |
| `exogent/core` | `assertCapabilities`, `deduplicateFlags`, `classifyCliError`, `verifyCliOutput` |
| `exogent/process` | `spawnProcessGroup`, `stopProcessGroup`, `probeProcessAlive`, `watchStateFile` |
| `exogent/isolation` | `isolated-app` profile setup, env allowlisting, scoped MCP mounting, sign-in specs |
| `exogent/session` | Stateful bidirectional session creation and `auto` execution-mode routing |
| `exogent/adapters` | Workspace `preflight`, adapter registry and per-agent subpaths (`./adapters/{codex,claude,antigravity,opencode,cursor,custom}`) |
| `exogent/testing` | `loadGoldenFixtures` conformance vectors |

Call `preflight(adapterOrKind, { cwd, profile })` before dispatch to check a local workspace without launching a CLI.
Session creation leaves this check to the caller. A passing check still leaves the final trust decision to the CLI.

## Development

Requires Node.js `>= 20.19`:

```sh
npm ci
npm run typecheck
npm run check:contracts
npm test
npm run smoke
```

## License

[MIT](LICENSE)
