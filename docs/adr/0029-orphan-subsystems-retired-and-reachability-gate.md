# ADR-0029: Dead Code Is a Gate — Reachability, Configuration and Callers

**Status:** Accepted
**Date:** 2026-10
**Verified by:** `bun run arch:check`, `bun run config:check`, `bun run api:check`

## Context

The 2026-09-13 audit measured 30 % of the monorepo unreachable from any service entry point: subsystems designed but never wired (WebSocket transports, a job scheduler with no producer, DTOs of a removed frontend), carried with full tests and docs. Import reachability alone missed code that is imported but never turned on: a client behind `WS_URL`, which no deployment set, and a server with no peer. The removals are done; git history keeps their lists. This ADR keeps the gates that stop the ratio from climbing back.

## Decision

1. **Every `src` file is reachable from a service entry point.** Entry points are each service's `main` and the targets of its `bin` field (operator CLIs such as audit-logger `chain-cli` and `dlq-cli`). `bun run arch:check` (dependency-cruiser rule `no-unreachable`, `.dependency-cruiser.cjs`) fails on any unreachable file; a `new Worker(path)` target is listed there. New code reaches an entry point in the change that adds it. With no unreachable file, no spec can exercise only dead code.
2. **Configuration that no deployment turns on is dead code.** `bun run config:check` (`scripts/config-flags-check.mjs`) lists the variables `src` reads (Zod env schemas, `process.env.X`, `env.X` / `ENV.X`) and looks them up in the deployment profiles (`.env.example`, `docker-compose.yml`, `deploy/`, the deploy workflow). It fails on an optional variable or a `false`-default switch that no profile sets, a required variable no profile sets, a variable read from a parsed env that no schema declares (Zod drops it), a variable with no row in `docs/deployment/ENV.md`, and a compose `${X:?}` with no `X=` line in `.env.example`. Exceptions go in `ALLOWED_UNSET`, each with a reason.
3. **A route nobody calls is dead code.** `bun run api:check` maps each service-to-service route to its caller (`CALLERS` in `scripts/api-contract.mjs`) and finds the call in the caller's sources; a route without a caller fails. Exceptions go in `AWAITING_CALLER` with their reason. No workspace may open a WebSocket server (`WebSocketServer`, `upgrade` handler): no client in the repository uses one.

## Alternatives Considered

| Alternative | Reason for Rejection |
| ----------- | -------------------- |
| Keep unwired subsystems "ready", behind a flag | Unexercised code rots: no consumer means no signal when dependencies or protocols change |
| A percentage threshold (e.g. 5 %) | 1 % of the monorepo is a whole subsystem; zero catches the first orphan file |
| A report only, checked by later audits | The ratio could only be measured after it had climbed back |

## Consequences

- The gates are static: `api:check` proves the caller contains the call, not that it runs (E2E and DB specs cover that).
- `config:check` matches variable names in the profile text: naming a variable without a useful value passes, except for `false`-default switches.
- A file reached only through a computed path (`require(variable)`) fails the gate: declare it as an entry point or load it through a literal path.
- A removed subsystem comes back as a rewrite, wired to an entry point in the same change.
