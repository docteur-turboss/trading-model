# ADR-0037: Generated TypeDoc HTML Is Not Versioned

**Status:** Accepted
**Date:** 2026-11
**Related:** [ADR-0029](./0029-orphan-subsystems-retired-and-reachability-gate.md)
**Verified by:** `bun run adr:check`

## Context

Committed TypeDoc HTML under `docs/architecture/code/` drifted from its sources, showed false content in searches, and nothing regenerated it (issue #375).

## Decision

1. `docs/architecture/code/` is no longer tracked and is listed in `.gitignore`.
2. `bun run docs:generate` still builds it locally from the sources; nothing publishes it.
3. No CI artifact or GitHub Pages for now: add one in a new ADR if the HTML must be browsable online.

## Alternatives Considered

| Alternative | Reason for Rejection |
| --- | --- |
| Regenerate and add a gate failing on diff | 600 files of churn on every doc change, TypeDoc output not byte-stable across versions |
| Publish in CI (artifact or Pages) | No consumer today; can be added later |
