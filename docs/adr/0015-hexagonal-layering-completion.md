# ADR-0015: Hexagonal Layering Completion Across Services

**Status:** Accepted
**Date:** 2026-10
**Related:** ADR-0010 (deleted) (target layout, now Implemented), ADR-0007 (deleted) (common split, now Implemented), ADR-0012 (deleted) (hard-migration convention)
**Verified by:** `bun run arch:check`

## Context

After ADR-0010 (deleted), the domain layer was still missing or impure in most backend services.

## Decision

Complete the ADR-0010 migration in every backend service, by **direct migration** (no compatibility re-exports), one phase at a time, each validated by lint, typecheck and the workspace test suites (coverage thresholds included).

### Layer rules applied

| Layer | May depend on | Must not depend on |
| ----- | ------------- | ------------------ |
| `domain/` | primitives, contracts, other `domain/` code | adapters, infrastructure, application (own or another package's), IO/framework libraries (ioredis, express, prom-client, node:fs …), `@trading-model/persistence` |
| `application/` | `domain/`, ports, `config/` read-only settings, `@trading-model/contracts/logger-registry` | its own `adapters/` and `infrastructure/`, another package's `adapters/`/`infrastructure/` layers, IO libraries |
| `adapters/` | `domain/`, `application/`, `config/metrics` | the rest of `config/` (injected as parameters) |
| `config/container.ts` | everything | — (composition root: the only place concrete adapters are bound to ports) |

### Conventions established

- **Ports live in `domain/ports/`** (or next to the engine they serve, e.g. `domain/genetic-algorithm/ga-telemetry.ts`) and default to a no-op implementation when they are purely observational (metrics, telemetry).
- **Logging** in domain/application code goes through `getLogger()` from `@trading-model/contracts/logger-registry`, never through `@trading-model/runtime-http/logger`.
- **Runtime settings** are injected as plain objects (`TrainingSettings`). When configuration may change after wiring, the container exposes them as **getters reading `ENV` on access**.
- **Metrics** reach the domain only through ports or hooks (`GaTelemetry`, `MarketDataBuffer.onDataAdded`); the Prometheus collectors stay in `config/metrics.ts` / `infrastructure/monitoring/`.
- **Reclassify before abstracting**: a file that builds HTTP responses is an inbound adapter, a file that queries a database is an outbound adapter, whatever folder it lived in. Ports are introduced only for the orchestration that genuinely belongs to the application layer.
- Entry points are `src/application/index.ts` in every service.

## Consequences

- More files (ports, containers) and one level of indirection in the wiring.
- Domain and application code is unit-testable with in-memory port implementations, without `jest.mock` on infrastructure paths.

## Composition Root and Startup (decided 2026-10-22)

Two conventions coexisted: `src/application/{index,server,container}.ts` as exempt composition roots (previous standard), and ADR-0010's "wiring belongs in `src/config/container.ts`".

**Decision:** split the two responsibilities.

- **Dependency wiring** (instantiating adapters, binding them to ports, building use cases) lives **only** in `src/config/container.ts`.
- **Startup** (bootstrap, telemetry, mounting routes, readiness checks, bus subscriptions, opening/closing connections, starting/stopping loops) lives **only** in `src/application/index.ts` and `src/application/server.ts`, the only `application/` files allowed to touch adapters/infrastructure. They get their collaborators from the container. `application/container.ts` is no longer a recognised exception (no service had one).
- Containers receive environment values as parameters instead of importing `ENV`, so tests can import them without environment validation.

`bun run arch:check` enforces the application boundary of this convention; see [Enforcement](#enforcement).

## Enforcement

`bun run arch:check` (dependency-cruiser, rules in `.dependency-cruiser.cjs`; `.husky/pre-push` and the CI `lint` job) fails, over `packages/*/src` and `services/*/src`, on:

- a **runtime import cycle** (a cycle made only of `import type` / `export type` edges is allowed);
- a **layer violation** (services only, type imports included): an `application/` file importing `adapters/` or `infrastructure/` (`application/index.ts`, `server.ts` and `telemetry.ts` are the startup files and are exempt; a dynamic `import()` is a composition root's and is allowed); a `domain/` file importing `adapters/`, `infrastructure/`, `application/`, `config/` or `express`, `ioredis`, `mysql2`, `prom-client`; an `adapters/` file importing `config/` (`config/metrics` excepted): what it needs is a parameter.

There is no baseline: a finding is fixed in the change that adds it.

## Amendment (2026-11-15, issue #1212): library packages are flat

The hexagonal layout applies to services only. Shared library packages have one folder or file per subject, without `domain/ application/ adapters/ infrastructure/`; the `layers` rule skips `packages/`, the cycle rule still covers it.
