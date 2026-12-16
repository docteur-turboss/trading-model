# ADR-0016: Shared Contracts Owned by `@trading-model/contracts` and Manifest-Checked Dependencies

**Status:** Accepted
**Date:** 2026-10
**Related:** ADR-0007 (deleted) (common split), ADR-0010 (deleted) (DDD layout), [ADR-0015](./0015-hexagonal-layering-completion.md) (hard-migration convention)
**Verified by:** `bun run deps:check`, `bun run arch:check` (public entry points, issue #1210)

## Context

The package splits of ADR-0007/0010 left shared contracts outside `contracts`, and Jest mappers listed nearly all packages, so an undeclared or inverted internal import passed silently.

## Decision

1. **`@trading-model/contracts` owns every shared, runtime-free contract.** Types and enums used by more than one package live there.

2. **Manifests are the single source of truth for internal dependencies**, enforced by:
   - `bun run deps:check` (knip, CI `lint` job and `pre-push`): every import is declared, src imports in `dependencies` (`knip --strict`), no declared-but-unused dependency. `bun run arch:check` (dependency-cruiser): no self-import by package name, and a package never imports one later in the build order of `AGENTS.md`, so the package graph has no cycle.
   - `scripts/jest-workspace-mapper.cjs`: every Jest config builds its `@trading-model/*` mapping from its own manifest (own package + declared deps + their transitive runtime deps), so an undeclared package no longer resolves in tests.

## Consequences

- One owner per contract; violations fail in CI and on push.

### Amendment (issue #1210): explicit public entry points

A package's `exports` lists each public subpath (`"./logger": "./dist/logger.js"`), never `"./*"`. Importing `@trading-model/<pkg>/(adapters|application|infrastructure|domain)/...` is an `arch:check` finding. A type that a consumer's declaration emit needs must have its module listed too (TS2883). Its `tests/` is never exported. `knip.json` ignores `exports`/`types` on `packages/*/src/**` (knip does not follow inter-workspace imports to `src`), so an unused public entry is caught only by `arch:check` (a `src` file no service `main`/`bin` reaches).
