# ADR-0016: Shared Contracts Owned by `@trading-model/contracts` and Manifest-Checked Dependencies

**Status:** Accepted
**Date:** 2026-10
**Related:** [ADR-0007](./0007-common-package-split.md) (common split), [ADR-0010](./0010-clean-architecture-migration.md) (DDD layout), [ADR-0015](./0015-hexagonal-layering-completion.md) (hard-migration convention)
**Verified by:** `bun run deps:check`, `bun run arch:check` (public entry points, issue #1210)

## Context

The package splits of ADR-0007/0010 left shared contracts in `validation`, forcing type-only consumers to depend on it, and Jest mappers listed nearly all packages, so an undeclared or inverted internal import passed silently.

## Decision

1. **`@trading-model/contracts` owns every shared, runtime-free contract.** Types and enums used by more than one package live there, not in `validation` or `common`:

   | Moved to `contracts` | From |
   | --- | --- |
   | `message-types` | `validation/domain/contracts/message.types` |
   | `service-registry-types` | `validation/domain/contracts/service-registry.types` |
   | `dlq-types` | `validation/domain/contracts/dlq.types` |
   | `signed-request` (merged: `HttpRoute`, `SignedRequest`, `Signature`, `Timestamp`, `SignedRequestAuth`) | `validation/domain/contracts/signed-request.types` |
   | `delivery-mode` | `common/config/delivery-mode.types` (needed by `message-types`; `contracts` cannot depend on `common`) |

   The four shims are deleted; consumers import the owning `contracts` module directly. `validation` keeps Zod schemas, env validation and DTOs only. `validation/src/domain/contracts/` no longer exists.

2. **Hard migration, no shims** (same convention as ADR-0007/0015): 83 files across 12 workspaces were re-routed; the tests covering the shims were dropped (already covered in `contracts/tests/unit`), the others moved with their subject.

3. **Test helpers live with their consumer.** `mock-common.ts` was inlined into `message-manager/tests/helpers/broker.helper.ts`; a package never exposes its `tests/` to another workspace.

4. **Manifests are the single source of truth for internal dependencies**, enforced by:
   - `bun run deps:check` (knip, CI `lint` job and `pre-push`): every import is declared, src imports in `dependencies` (`knip --strict`), no declared-but-unused dependency. `bun run arch:check` (dependency-cruiser): no self-import by package name, and a package never imports one later in the build order of `AGENTS.md`, so the package graph has no cycle.
   - `scripts/jest-workspace-mapper.cjs`: every Jest config builds its `@trading-model/*` mapping from its own manifest (own package + declared deps + their transitive runtime deps), so an undeclared package no longer resolves in tests.

   Unused declarations removed: `validation` from `address-manager`, `broker-message` and `crypto`; `contracts` from `server-utils`; `crypto` from `message-manager`; `common` from `admin-interface` (and `http` moved to its `devDependencies`).

## Consequences

- One owner per contract; violations fail in CI and on push.

### Amendment (issue #1210): explicit public entry points

A package's `exports` lists each public subpath (`"./logger": "./dist/logger.js"`), never `"./*"`. Importing `@trading-model/<pkg>/(adapters|application|infrastructure|domain)/...` is an `arch:check` finding. A type that a consumer's declaration emit needs must have its module listed too (TS2883). Its `tests/` is never exported. `knip.json` ignores `exports`/`types` on `packages/*/src/**` (knip does not follow inter-workspace imports to `src`), so an unused public entry is caught only by `arch:check` (a `src` file no service `main`/`bin` reaches).
