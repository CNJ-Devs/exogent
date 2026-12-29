# Exogent Agent Instructions

Shared Agent-First outbound driving foundation for external coding agent executors (ACP, Codex, Antigravity, Claude, and CLI harnesses).

## Documentation & Governance Rules (`ofidd`)

This repository follows [OFIDD](https://github.com/CNJ-Devs/ofidd). When writing changes, updating docs, comments, or code anchors, managing Issues, preparing PR evidence, or checking for drift, load and follow the `ofidd` skill as the sole authoritative rule source. If it is not installed locally, install it (e.g., `npx skills add CNJ-Devs/ofidd`) or read the canonical specification under `skills/ofidd/` at the link above.

## Verification Checks (`trust-gates`)

Before opening or updating a PR—and after any subsequent edits before merge—run deterministic verification on the latest `HEAD` via the zero-copy [`trust-gates`](https://github.com/CNJ-Devs/trust-gates) runner pinned in [`.trust-gates/config.json`](.trust-gates/config.json) (currently configured with a Day-0 empty gate list until source code and tests land):

- Local uncommitted edits (ratchet against `HEAD`): `node <trust-gates-skill-dir>/scripts/run-gates.mjs --repo .`
- Branch verification before PR (ratchet across all branch commits; add `--human-approved` only for explicitly human-authorized gate changes): `node <trust-gates-skill-dir>/scripts/run-gates.mjs --repo . --branch --base "$(git merge-base main HEAD)"`

## White-Box Alignment & Review (`truth-lines`)

For non-trivial changes in this repository, use the [`truth-lines`](https://github.com/CNJ-Devs/truth-lines) companion skill for pre-code alignment (when applicable) and post-green independent white-box review alongside the deterministic checks above. If it is not installed locally, install it (e.g., `npx skills add CNJ-Devs/truth-lines`) or consult the link above; if unavailable or offline, fall back directly to the `ofidd` skill's `write` playbook.
