# ADR-0029: Orphan Subsystems Retired (audit-logger Job Scheduler, `@trading-model/jobs`) and Reachability Made a Gate

**Status:** Accepted
**Date:** 2026-10
**Amended by:** [ADR-0073](./0073-message-bus-as-a-redis-streams-library.md) (issue #1241): dlq-service and message-manager, whose `src` this ADR reached, are removed; DLQ auto-retry went with dlq-service
**Related:** [ADR-0012](./0012-dead-code-removal-and-entrypoint-fix.md) (import-reachability removal; its jobs row is corrected here), [ADR-0013](./0013-config-gated-dead-code-removal.md) (dead code that import reachability cannot see), [ADR-0018](./0018-temporary-frontend-removal.md) (frontend removal that orphaned the admin DTOs), [ADR-0027](./0027-audit-chain-verification-and-anchoring.md) (the audit-logger CLI rooted here)
**Verified by:** `bun run reach:check`, `bun run config:check`, `bun run api:check`, `packages/messaging-client/tests/unit/bus/bus.spec.ts`, `packages/messaging-client/tests/unit/create-service-address-manager.spec.ts`, `services/audit-logger/tests/unit/app/index.spec.ts`, `services/audit-logger/tests/unit/app/server.spec.ts`

## Context

The 2026-09-13 architecture audit asked for a formal decision on every orphan subsystem (short-term roadmap item CT8): "~40-50 % dead code per service cannot stay in a no man's land; each subsystem must be removed or wired." Expected result: a removal ADR or a wiring ticket for each one. Done criterion: the orphan share measured by a later audit goes down verifiably.

`scripts/reachability.mjs` (entry points: each service's `main`; edges: static and dynamic imports, `require`, `new Worker`) measured 30 % of the monorepo unreachable at the audit date (17,107 / 57,427 lines), 1 % (501 / 45,097) before this ADR and 0 % after it. Earlier orphans were removed or wired by ADR-0007, ADR-0012, ADR-0013, ADR-0019, ADR-0023 and ADR-0026. Per-workspace table: `git show d6dd89526:docs/adr/0029-orphan-subsystems-retired-and-reachability-gate.md`.

### What was left without a decision

1. **audit-logger job scheduler + worker protocol + `@trading-model/jobs`.** `config/container.ts` built a `JobScheduler` (priority queue, back-pressure, ACK deadlines, orphan detection and re-allocation, Mongo collection `audit_jobs`) and a `WorkerProtocol` WebSocket server on the HTTPS server. Import reachability counted all of it as live. At runtime it did nothing:
   - `JobScheduler.submit()` had no caller: no route, no bus subscription, no internal producer;
   - no service implemented a worker: the client stack was removed by ADR-0012, and no workspace opened a WebSocket to audit-logger.

   ADR-0012 calls this server side "operational". It was instantiated, not operational: a server with no peer and a queue with no producer, the class ADR-0013 describes. Its metrics stayed constant, and it added a WebSocket upgrade path on the service's HTTPS server, six environment variables and about 2,100 lines with their tests.
2. **`@trading-model/validation/adapters/inbound/admin`** (9 files, 379 lines): request/response DTOs of the removed `admin-interface`. ADR-0018 removed the frontend but not them.
3. **`@trading-model/http/adapters/inbound/validate-schema.ts`**: superseded by the route registry of ADR-0021, imported only by its own spec.
4. **`services/audit-logger/src/application/chain-cli.ts`**: a false positive. It is the operator CLI of ADR-0027 (`runbook-audit-chain-broken.md`), run with `node dist/application/chain-cli.js`, but it was nobody's `main`.
5. **No gate.** `reach:report` only reported. Nothing stopped the ratio from climbing back, and the script itself was not versioned.

## Decision

### 1. Remove the job scheduler and the worker protocol

Removed from audit-logger: the scheduler, the worker protocol, the job persistence, their ports, the metrics `audit_job_count`, `audit_backpressure_ratio`, `audit_worker_count`, `audit_orphan_jobs_total`, and their six environment variables. `GET /health` now returns `{ status, timestamp }`.

Removed with it: the whole `@trading-model/jobs` package and its contracts, primitives and error code (file list: `git show 73e9f877`).

The `audit_jobs` collection is no longer created. Earlier versions created it at every startup (index creation) and only read it (recovery of non-terminal jobs). No version ever wrote to it: since audit-logger was added (2026-06-10), `submit()` never had a caller, and the `job-scheduler` and `crypto-worker` services removed on 2026-07-01 never contacted audit-logger. Versions v2.1.0 to v3.4.2 dropped it at startup when it was empty (`dropRetiredCollections`) and kept it, with a warning, when it held documents. That step has since been removed (issue #3500): on a database that never started such a version, drop it by hand.

### 2. Remove the other residues

- `packages/validation/src/adapters/inbound/admin/` and its export subpath, with `tests/admin-contracts.spec.ts`. These tests carried most of the package's coverage, so `validateEnv` and `RedisEnvSchema`, which run in every service, are now tested.
- `packages/runtime-http/src/adapters/inbound/validate-schema.ts` and its spec.

### 3. Operator CLIs are entry points

A service declares the CLIs operators run in the `bin` field of its `package.json`. The reachability script roots `bin` targets like `main`. audit-logger declares `"audit-chain": "./dist/application/chain-cli.js"`.

### 4. Reachability is a gate

`bun run reach:check` (`node scripts/reachability.mjs --max-lines 0`) fails when any `src` line is unreachable from a `main` or `bin`, or when a spec only exercises unreachable code (it inflates coverage without guarding anything that runs). It runs in pre-push and in the CI `lint` job. The threshold is the baseline of this ADR, 0 lines. It may only go down: new code reaches an entry point in the change that adds it, or does not land.

### 5. Configuration that no deployment turns on is a gate too

The import graph cannot see the class ADR-0013 described, and point 1 above belonged to it. `bun run config:check` (`scripts/config-flags-check.mjs`, pre-push and CI `lint`) implements the guard ADR-0013 recommended. It lists the variables read by the code (Zod env schemas, `process.env.X`, `env.X` / `ENV.X`) and looks them up in the deployment profiles (`.env.example`, `docker-compose.yml`, `deploy/`, the deploy workflow). It fails on:

- an optional variable that no profile sets: the code behind it never runs;
- a switch whose default is `false` that no profile turns on (`true`/`1`, including kustomize patches);
- a required variable that no profile sets: the service cannot start;
- a variable read from a parsed env that no schema declares: Zod drops unknown keys, so it is always undefined;
- a variable read by the code that has no table row in `docs/deployment/ENV.md` (a line starting with `` | `NAME` | ``; added 2026-11-04, issue #355: 24 variables were missing from that reference).

Exceptions go in `ALLOWED_UNSET`, each with a reason. There are none.

Its first run found nine variables. Reviewing them found two address-manager config fields that no code fills either (`redisCacheUrl`, `pems`); the check does not see those, since no variable is involved. Decisions:

| Variable | What it gated | Decision |
| -------- | ------------- | -------- |
| `ADDRESS_MANAGER_URLS` | Failover across several discovery URLs (multi-region) | Removed: one discovery Service load-balances every replica. `MULTI_REGION.md` now says the platform is single-region |
| `PUBLIC_IP`, `LOCAL_DISCOVERY_URL`, `PREFERRED_NETWORK_INTERFACE`, `METRICS_INTERVAL_MS`, `MAX_CALL_RECORDS` | address-manager options read from the env but declared by no schema, so always undefined; four of them were read by nothing | Removed |
| `DLQ_AUTH_HMAC_SECRET_PATH` | Reading the DLQ HMAC secret from a file | Removed: the secret comes from `DLQ_AUTH_HMAC_SECRET` (Secret in K8s) |
| `LOG_DIR` | Writing logs to files | Removed: services log to stdout (compose `x-logging`, promtail). The redaction specs now assert on stdout, the path that runs |
| `DLQ_AUTO_RETRY_ENABLED` | Automatic replay of dead letters and the Redis worker loop that also releases stale claims | **Retired** with dlq-service (ADR-0073, issue #1241). It was off since ADR-0073 (default `false`, no profile set it); dead letters are replayed by hand with the audit-logger `dlq-cli`, and the bus consumer reclaims stale entries itself (`packages/broker-message/tests/unit/bus/bus.spec.ts`) |
| `redisCacheUrl` (config, no variable) | `RedisServiceCache`: addresses and circuit state shared by the replicas | **Wired**: filled from `REDIS_SENTINELS` / `REDIS_URL` via `redisConnectionFromEnv`, in every service that uses address-manager: audit-logger, financial-scraper and trader-trainer got `RedisEnvSchema`, the sentinels in their ConfigMap and egress 6379/26379. **Retired later (issue #506):** the cache is in memory per process, the three services that reached Redis only through it (audit-logger, financial-scraper, trader-trainer) lost `REDIS_*` and their 6379/26379 egress |
| `pems` (config, no variable) | An alias of `tls` | Removed |

### 6. A route nobody calls fails `api:check`

`bun run api:check` maps each service-to-service route to its caller (`CALLERS` in `scripts/api-contract.mjs`) and finds the call in the caller's sources: a route without a caller, or whose caller stopped calling it, fails. A broker callback (`POST /message`) is proven by the owner's subscription (`intents(`), since message-manager only delivers to subscribers. No workspace may open a WebSocket server (`WebSocketServer`, `upgrade` handler), the shape of point 1. Exceptions go in `AWAITING_CALLER` with their reason.

Its first run found two routes without a client:

| Route | Decision |
| ----- | -------- |
| financial-scraper `POST /message` | Removed: the scraper publishes and subscribes to nothing, so message-manager never delivered to it. It no longer mounts the broker callback |
| trader-trainer `GET /models/:symbol/:version/weights` | Kept in `AWAITING_CALLER`: closed (`MODEL_DOWNLOAD_CALLERS` empty) until an executor consumes the models, as ADR-0022 decided; route removed since (ADR-0089) |

## Alternatives Considered

| Alternative | Reason for Rejection |
| ----------- | -------------------- |
| Wire the scheduler (ticket): give it a producer and a worker | No workload needs distributed job execution. Training runs inside trader-trainer, collection inside financial-scraper's collector, and neither needs an external queue. Wiring it would mean writing the worker client ADR-0012 removed, plus a producer, for no requirement |
| Keep the scheduler "ready" in audit-logger | The ADR-0012 and ADR-0013 reasoning applies: unexercised code rots, and here it also opened a WebSocket path and published constant metrics that looked like signals |
| Move `@trading-model/jobs` out of audit-logger but keep the package | A package with no consumer is the same orphan one level down |
| A percentage threshold (e.g. 5 %) | 1 % of the monorepo is about 450 lines, a whole subsystem. A line count at the baseline catches the first orphan file |
| Keep `reach:report` report-only and rely on future audits | The done criterion of CT8 is a verifiable decrease; without a gate the ratio could only be measured after it had climbed back |

## Consequences

### Negative

- Reintroducing a job system is a rewrite (git history: `git show 73e9f877:packages/jobs`).
- The gates are static: `api:check` proves the caller contains the call, not that it runs (E2E and DB specs cover that).
- `config:check` matches variable names in the profile text. Naming a variable without a useful value passes, except for `false`-default switches.
- A file reached only through a computed path (`require(variable)`) fails the gate; it must be declared as an entry point or loaded through a literal path.

## Conditions for Reintroduction

A job scheduler comes back through a new ADR when a workload needs execution outside the service that produces it (long backtests, parallel training across hosts) and running it in-process or as a K8s Job is shown insufficient. It must arrive with its producer and its worker in the same change, and pass `reach:check`.
