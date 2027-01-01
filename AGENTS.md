# Exogent Agent Instructions

Exogent drives external coding agents on behalf of an application. Keep protocol translation, process reliability, and normalized events, errors, and raw usage independent of the caller's domain.

Callers own persistence, coordination, business policy, and host interfaces. Expose serializable process identities and let callers supply isolation through the spawn transport. Keep sandbox implementation outside the library. Keep runtime dependencies minimal and pure, and leave logging and standard output to the caller.

## Adapter & Testing Invariants

- Preserve backward compatibility across all published ESM subpath exports (`package.json` `exports`) and Python `exogent` public symbols: within a minor/patch release line, extend capabilities additively (e.g., adding `*Async` siblings alongside `*Sync` APIs or adding optional parameters/fields) rather than deleting, renaming, narrowing, or flipping sync/async signatures for a single downstream caller; breaking public API changes require an explicit breaking-change Issue and human approval.
- Resolve multi-version CLI behavior and available models through cached binary-fingerprinted capability probing and dynamic discovery rather than hardcoded model catalogs or semver tables; fail closed whenever a probed CLI lacks a requested sandbox or permission capability instead of silently downgrading to a more permissive mode.
- Keep shared probing and healthcheck layers provider-agnostic; confine CLI flag parsing, permission mapping, model-list parsing, and credential fallbacks strictly to each provider's own adapter module.
- Keep adapter unit tests hermetic by injecting help snapshots or isolating `PATH` so test outcomes never depend on CLI binaries installed on the host.

## Documentation & Governance Rules (`ofidd`)

This repository follows [OFIDD](https://github.com/CNJ-Devs/ofidd). When writing changes, updating docs, comments, or code anchors, managing Issues, preparing PR evidence, or checking for drift, load and follow the `ofidd` skill as the sole authoritative rule source. If it is not installed locally, install it (e.g., `npx skills add CNJ-Devs/ofidd`) or read the canonical specification under `skills/ofidd/` at the link above.

## Verification Checks (`trust-gates`)

Before opening or updating a PR and after subsequent edits, verify the latest `HEAD` with the zero-copy [`trust-gates`](https://github.com/CNJ-Devs/trust-gates) runner pinned in [`.trust-gates/config.json`](.trust-gates/config.json). Gate changes require explicit human authorization.

- Local uncommitted edits (ratchet against `HEAD`): `node <trust-gates-skill-dir>/scripts/run-gates.mjs --repo .`
- Branch verification before PR (ratchet across all branch commits; add `--human-approved` only for explicitly human-authorized gate changes): `node <trust-gates-skill-dir>/scripts/run-gates.mjs --repo . --branch --base "$(git merge-base main HEAD)"`

## White-Box Alignment & Review (`truth-lines`)

For non-trivial changes in this repository, use the [`truth-lines`](https://github.com/CNJ-Devs/truth-lines) companion skill for pre-code alignment (when applicable) and post-green independent white-box review alongside the deterministic checks above. If it is not installed locally, install it (e.g., `npx skills add CNJ-Devs/truth-lines`) or consult the link above; if unavailable or offline, fall back directly to the `ofidd` skill's `write` playbook.
