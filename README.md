# exogent

Streaming contracts, process-group reliability primitives, isolated app trust profiles, bidirectional session routers, and normalized CLI adapters for driving external coding agents (**App → Agents**).

## What it does

- **Contracts (`exogent/contracts`)** — Language-agnostic Layer 0 JSON Schemas (`schemas/`) and TypeScript types for `ExogentSession`, turns, `AgentEvent` streams, normalized error codes, `ExecutionMode`, and `TrustProfile`.
- **Core verification (`exogent/core`)** — Capability assertions, flag precedence/deduplication, CLI error normalization, and envelope output verification.
- **Process reliability (`exogent/process`)** — Process-group spawning and teardown (`spawnProcessGroup`, `stopProcessGroup`), PID start-time fingerprinting (`captureProcessStartTime`, `probeProcessAlive`), and state-file watching.
- **Isolation (`exogent/isolation`)** — Declarative `isolated-app` trust profiles with symlink-safe app-owned config directories, allowlisted environments, scoped MCP server mounting, and explicit sign-in hooks.
- **Bidirectional sessions (`exogent/session`)** — Native Claude Code stream-json, Codex App Server and ACP v1, fail-closed permission request handling, and capability-aware `auto` execution routing.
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
| `exogent/adapters` | Workspace `preflight`, dynamic `listModels`, subscription `probeQuota`, passive `parsePassiveQuotaObservation`, adapter registry and per-agent subpaths (`./adapters/{codex,claude,antigravity,opencode,cursor,custom}`) |
| `exogent/testing` | `loadGoldenFixtures` conformance vectors |

Call `preflight(adapterOrKind, { cwd, profile })` before dispatch to check a local workspace without launching a CLI.
Session creation leaves this check to the caller. A passing check still leaves the final trust decision to the CLI.

## Claude Code sessions

Use `createSession("claude", input)` with `executionMode: "session"` or request interactive capabilities in `auto`.
The native route uses Claude Code directly. An optional `acpBridge` can take over during preflight if it meets every requirement.
Once a user frame is sent, the router never resubmits it. Persist `session.binding` to pin the original route and profile on resume.
The portable `session.identity` remains available even when the OS cannot supply a process fingerprint.

Call `steer(text)` while a tool is running. Claude reads the added user message when the tool finishes and continues the same turn with a single result.
Use `cancel()` for immediate interruption. Claude's `priority: "now"` would abort tools and start another turn.
An interrupted turn emits a nonretryable `cancelled` error. Call `close()` to release the process after the last turn.

## Python

Install with `python3 -m pip install ./python` on Python 3.10 or newer. The asyncio runtime uses only the standard library. Install and authenticate the agent CLI separately.

```python
import asyncio
from exogent import create_session

async def ask(prompt):
    config = {
        "cwd": ".",
        "profile": {},
        "options": {"executionMode": "session", "trustProfile": "host-workspace"},
    }
    async with create_session("claude", config) as session:
        await session.send_turn({"turnId": "first", "prompt": prompt})
        async for event in session:
            if event["type"] in ("turn_completed", "error"):
                return event, session.binding

result, binding = asyncio.run(ask("Summarize this workspace."))
```

Keep one event iterator for multiple turns. Pass the saved binding as `config["resume"]` to reopen the same route and profile. Tool requests default to denial unless `onPermissionRequest` grants access.

Run the shared conformance suite from the repository root with `python3 -m unittest discover -s python/tests -v`.

## TypeScript development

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
