# ADR-0012: Dead Code Removal via Reachability Analysis and Runtime Entrypoint Fix

**Status:** Accepted
**Date:** 2026-10
**Related:** [ADR-0010](./0010-clean-architecture-migration.md) (layering conventions relied on by the cleanup), ADR-0002 (deleted), ADR-0003 (deleted), ADR-0008 (deleted) (decisions whose never-wired implementations are removed here)
**Verified by:** `bun run reach:check`, `services/audit-logger/tests/unit/app/index.spec.ts`

## Context

Incremental feature development left code never reachable from the real runtime entrypoints: transports, persistence layers and client stacks designed (sometimes in earlier ADRs) but never wired. It carried full test suites and hid which subsystems were operational.

A static **reachability analysis**, rooted at the Docker `CMD` entrypoint of every service and resolving dynamic imports and `@trading-model/*` subpath exports, found 197 of 998 `src` files (19.7 %) unreachable; this changeset brings it to about 0.

The analysis also surfaced a **critical bug**: `message-manager`'s Dockerfile executes `dist/application/index.js`, but `src/application/index.ts` only exported a factory (`createBrokerModule`) with no side effects at load time — the process started, exported a function, and exited. No HTTPS server was ever bound, the container healthcheck could never pass, and Docker kept restarting it. The real bootstrap lived in `src/infrastructure/app/index.ts`, referenced only by tests.

A known limitation of static import analysis is **ambient module augmentation**: `services/financial-scraper/src/types/axios.d.ts` augments the axios types (`config.weight`) and is used by `config/http.ts`, but has no import edge and is invisible to the analysis. It is deliberately **kept** and tracked as a known false-positive class for `.d.ts` files.

## Decision

Remove all code proven unreachable from the runtime entrypoints, and fix the `message-manager` entrypoint by moving the bootstrap to the conventional location. The reachability analysis is **reproducible**: it can be re-run on any commit (same entrypoint roots, same dynamic-import and subpath-export resolution) to detect regressions — new dead code, or entrypoints drifting away from the bootstrap.

### Removals by subsystem

| Subsystem | Decision | Rationale |
| --------- | -------- | --------- |
| **message-manager**: Redis Streams, WAL, Mongo archive, WSS server, ACL Redis, DLQ HTTP client (~126 files) | Remove | The operational broker was HTTP-only (`POST /message`, `POST /subscribe`) with an in-memory dispatcher and inline retry; the rest was bound to no runtime route. |
| **discovery-server**: WebSocket server, Redis cached registry and its invalidation, health monitor, token-service (32 files) | Remove | The operational discovery is HTTP (`/register`, `/heartbeat`) backed by a plain Redis instance-store. |
| **broker-message**: WSS client stack | Remove | The operational broker SDK is HTTP. |
| **jobs**: worker WS client stack (15 files) | Remove | Never instantiated (the server side: see the correction below). |
| **http**: error-tracking stack (12 files) | Remove | Never mounted; error handling is done by the existing middleware chain. |
| **address-manager**: load-balancing strategies, `cache-invalidation-handler`, `shared/monitoring` barrel | Remove | No runtime consumer. |
| **common**: WebSocket, cache, retry and other utilities and barrels | Remove | No runtime consumer outside their own tests. |
| **audit-logger**, **financial-scraper** (unused MySQL `book-ticker` / `order-book-snapshot` schemas), misc | Remove | Unreferenced modules. **Exception:** `services/financial-scraper/src/types/axios.d.ts` is **kept** (ambient augmentation). |
| **trader-trainer** GA re-export shims, **dlq-service** lock and decision modules, **validation** `distributed-lock.types`, **admin-interface** `filter-bar.tsx` | Remove | Referenced only by their own tests, or by nothing. |

> **Correction (2026-10-31, [ADR-0029](./0029-orphan-subsystems-retired-and-reachability-gate.md)):** the WebSocket server side of the worker protocol, kept here as operational, was instantiated, not operational: no service submitted a job and no worker ever connected. ADR-0029 removed it with the whole `@trading-model/jobs` package.

### Entrypoint fix (message-manager)

- Move the real bootstrap (`createBootstrap` + `createServer` + mounting `ADDRESS_MANAGER_ROUTES` / `MESSAGE_MANAGER_ROUTES`) from `src/infrastructure/app/index.ts` into `src/application/index.ts`.
- Move the broker factory from `src/application/index.ts` to `src/application/broker-module.ts`.
- Delete `src/infrastructure/app/`.

This restores the **"application/index.ts = runtime entrypoint"** convention already followed by 5 of the 8 services, and requires **no Dockerfile or `package.json` `main` change** — the `CMD` target (`dist/application/index.js`) now actually boots an HTTPS server and the healthcheck passes.

## Alternatives Considered

| Alternative | Reason for Rejection |
| ----------- | -------------------- |
| Keep dead code behind feature flags | Flags that are never toggled are dead code too; the code carried tests and docs drift without any consumer to validate it |
| Mark unreachable code with `@dead` annotations / coverage-only exclusion | Keeps the maintenance and cognitive load; build surface stays 20 % larger than reality |
| Keep planned subsystems (Mongo persistence, DLQ HTTP client, WSS) "ready to wire" | Unwired code rots: no runtime consumer means no signal when dependencies or protocols change; reintroduction conditions are documented below instead |
| Minimal fix: change the message-manager `CMD` to point at `infrastructure/app` | Works, but contradicts the entrypoint convention of the majority of services and leaves the misleading "application/index.ts is the entrypoint" assumption in place |

## Consequences

- Reintroducing a removed subsystem means rewriting it; Git history is the recovery path.

## Conditions for Reintroduction

Removed subsystems may be re-wired (from git history or rewritten) when one of the following conditions holds:

| Subsystem | Reintroduce when |
| --------- | ---------------- |
| Message persistence (Mongo archive / WAL) | Sustained DLQ volume exceeds the practical limit of the local `FileDlqRepository` JSONL file (growth, multi-node deployment of message-manager, or a requirement to replay messages across restarts of different hosts) |
| DLQ HTTP client | The DLQ service is deployed as a central, cross-host dead-letter sink rather than per-instance files |
| WSS transport (broker, discovery, jobs workers) | A concrete requirement for server-initiated push / real-time updates arrives (e.g. streaming subscriptions with sub-second latency); polling/webhook proves insufficient |
| Redis Streams messaging | A requirement for durable, back-pressured, multi-consumer fan-out beyond what the HTTP broker provides |
| Load-balancing strategies (address-manager) | Measured hot-spots on address selection (uneven request distribution with real throughput impact) that the current selection cannot address |
| Error-tracking stack (`http`) | A requirement for in-process error buffering/reporting to an external tracker is confirmed; otherwise use structured logs + external APM |
| Distributed lock (dlq-service / validation) | Multi-instance coordination of DLQ consumers becomes necessary (more than one dlq-service replica processing the same queue) |
| GA re-export shims (trader-trainer) | External consumers (other repos, notebooks) adopt the shim surface as a public API |

Any reintroduction must wire the subsystem into a **runtime entrypoint** (route, scheduled job, or bootstrap side effect) — not merely into tests — and must be covered by the reachability analysis without appearing as dead code.
