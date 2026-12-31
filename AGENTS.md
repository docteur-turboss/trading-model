# AGENTS.md

## Quick commands

```bash
bun install --frozen-lockfile   # Install all workspace deps from bun.lock
bun run build                   # Build all 6 shared packages in topological order
bun run build:ts                # Build everything (packages + all 8 services)
bun run test                    # Run all workspace tests
bun run --filter <name> test    # Run a single workspace's tests
bun run lint                    # Biome check across the whole monorepo
bun run typecheck:tests         # tsc --noEmit of src + tests of every package and service, plus tests/contract and tests/e2e (tsconfig.test.json; needs bun run build first); stops at the first failing workspace; one workspace: `bunx tsc -p <dir>/tsconfig.test.json`
bun run deps:check              # knip (knip.json): every import declared, src imports in `dependencies` (`--strict`), no unused dependency, export or type (ADR-0016; ignored: `ts-node` via ts-jest, `k6` load-test runtime, `@types/express-serve-static-core` module augmentation)
bun run api:check               # Documented routes reach real routes + every service-to-service route has a caller, every `METHOD /v<n>/...` call of `services/admin-interface/src` is in `PUBLIC_ROUTES` (ADR-0100), no WebSocket server (ADR-0029)
bun run api:write               # Generate the OpenAPI into docs/services/openapi/ (git-ignored, ADR-0021)
bun run contracts:check          # Bus message JSON Schema snapshot (docs/services/events/schemas.json) up to date; contracts:write regenerates, contracts:compat compares with the last release tag (ADR-0061)
bun run test:contract           # Cross-service contracts, real code on both sides: messages (publisher → bus → subscriber, in process)
bun run arch:check              # dependency-cruiser (.dependency-cruiser.cjs): no runtime import cycle, every src file reachable from a service main/bin, layer rules (ADR-0015), no deep or self package import, packages in build order (ADR-0016, ADR-0029)
bun run compose-ports:check   # Gate: fails when a docker-compose*.yml publishes a port without host 127.0.0.1 (short or long form); the E2E job also checks `docker ps` after start (issue #844); also fails when `tests/load/docker-compose.isolate.yml` does not list exactly the services of `docker-compose.yml` (+ `binance-stub`, issue #3772)
bun run config:check            # Gate: fails on an env var no deployment sets that gates code, read but never parsed, or with no row in `docs/deployment/ENV.md`, or a compose `${X:?}` with no uncommented `X=` line (may be empty) in `.env.example` (ADR-0029)
bun run test:coverage           # All tests with coverage
bun run test:db                 # Specs against real Redis/MySQL (Testcontainers, needs Docker)
bun run docs:generate           # TypeDoc HTML into docs/architecture/code/ (git-ignored, local only: ADR-0037)
bun run release                 # Bump versions, print the release notes (scripts/release.mjs); no commit, tag or push
bun run release:publish         # Same, then commit on release/vX.Y.Z and push that branch (on development); then PR to main and `bun run release:tag` (docs/contributing/release.md)
bun run release:test            # Version/base cases of release.mjs (--prerelease <id>: vX.Y.Z-<id>.N from the last stable tag) on a throwaway git repo
# The tag triggers the "Release" workflow: release-candidate digests, no CI replay (docs/contributing/release.md)
```

## Monorepo layout

- `packages/` — 6 shared libraries under `@trading-model/*` scope: `primitives`, `contracts`, `model-runtime`, `persistence`, `runtime-http`, `messaging-client`
- `services/` — 8 microservices (flat npm names, no scope). Every `src` file must be reachable from a service `main` or `bin` (operator CLIs such as audit-logger `chain-cli` go in `bin`): `arch:check` (ADR-0029). `admin-interface`: owner only, ADR-0100 (step issues #5200 to #5240)
- All linked via bun workspaces (`packages/*` and `services/*`)
- **No cyclic dependencies**: `primitives` (zero deps) and `contracts` are the foundations — never import `@trading-model/runtime-http` or any higher package from them

## Build order (dependency chain)

Packages must be built in this order before services:

1. `@trading-model/primitives` (zero dependencies — branded types, domain primitives)
2. `@trading-model/contracts` (depends on primitives; owner of every shared contract — events and their payload schemas, message envelope, DLQ, order intent — plus http-status/headers, logger-registry; see ADR-0016)
3. `@trading-model/runtime-http` (depends on primitives + contracts; middleware, http client, logging, TLS paths, SPIFFE identity; no domain client)
4. `@trading-model/persistence` (depends on primitives + contracts; Redis stores, MySQL env config `mysql-env`)
5. `@trading-model/model-runtime` (depends on primitives + contracts + runtime-http; forward pass, feature codec, portfolio simulator ADR-0066, seeded `makePRNG`, scraper/trainer clients and signal history `model-api/` + `signals/`, used by trader-trainer, model-evaluator, decision-consumer, risk-execution, ADR-0016)
6. `@trading-model/messaging-client` (depends on primitives + contracts + runtime-http + persistence; message bus over Redis Streams, ADR-0073)
Services can then be built in any order. The root `bun run build` builds the packages above. Use `bun run build:ts` for a full build of everything.

## Testing conventions

- All tests use `**/?(*.)+(spec).ts` pattern
- Jest configs use `ts-jest` preset; their `@trading-model/*` `moduleNameMapper` is generated from the workspace manifest by `scripts/jest-workspace-mapper.cjs` (declared deps + transitive runtime deps → package `src`) — packages don't need to be pre-built, and undeclared internal packages don't resolve
- **Type-checked specs:** ts-jest runs with `diagnostics: false`, so `bun run typecheck:tests` (CI `typecheck` job, pre-push) is what fails a spec that calls `src` with a stale signature. Each workspace has a `tsconfig.test.json` (extends `tsconfig.json`, `noEmit`, `include` `src` + `tests`, `types` `node` + `jest`). Type mocks with `jest.fn<(...args: any[]) => any>()` or `jest.Mocked<Port>`, never a bare `jest.fn()` imported from `@jest/globals` (its parameters are `never`)
- **Coverage thresholds:** 80% (statements/functions/lines/branches) for all workspaces; branch-only exceptions: `messaging-client` 75%
- E2E tests: `testTimeout: 30000`, `forceExit: true`, `detectOpenHandles: true`. Run them against the compose stack with the overlay `tests/e2e/docker-compose.e2e.yml` (Binance stub, 10s scrape): `market-data-flow.e2e.spec.ts` asserts data reaches MySQL and the trainer. Services only accept SPIFFE mTLS clients, so assertions run inside the stack (`docker exec`); external calls go through the `edge-proxy` (host port 8449, `externalRequest`)
- DB tests: `tests/db/**/*.db.spec.ts` run against real databases started by Testcontainers (images read from `docker-compose.yml`). Opt a workspace in with a `jest.db.config.js` built by `scripts/jest-db-config.cjs` (`dbJestConfig(base, { databases })`), add `DB_SPEC_IGNORE` to its default `testPathIgnorePatterns`, and a `test:db` script. Connection strings: `TEST_REDIS_URL`, `TEST_MYSQL_URI` (+ `TEST_MYSQL_ROOT_URI`). Not part of `bun run test` / pre-push. `bun run test:db:coverage` collects their coverage
## Alerting

- K8s monitoring: charts prometheus (Prometheus, Alertmanager, kube-state-metrics; no Prometheus Operator, issue #4699), grafana and prometheus-blackbox-exporter (values `deploy/k8s/infra/*-values.yaml`, then `overlays/<env>/{monitoring,grafana}-values.yaml`), rendered by `release.sh render`. Rules: `deploy/k8s/infra/config/alerting.yml` (mounted by compose, ConfigMap `prometheus-rules` in K8s; a change rolls Prometheus, no reloader); Alertmanager: `deploy/k8s/infra/config/alertmanager.yml` (same, Secret `alertmanager-config`); dashboards: `deploy/k8s/infra/dashboards/*.json`. `scripts/observability-gate.mjs` fails when a rule reads a metric nobody emits, when a receiver has an inline credential, when a dashboard query reads a metric nobody emits, when a Grafana datasource points to no compose service / K8s Service, or when a `probe_*` rule has no blackbox job in an environment
- Only a rule whose expression computes (ratio, quantile, `absent`, an `or` guard, a recording rule it reads) needs a case in `tests/alerts/alerting.test.yml` (`bash tests/alerts/run.sh`: promtool, local or from the compose Prometheus image); a plain threshold on one metric needs none. A new runbook section is optional. Aggregate before dividing (`sum by (job)`), guard numerators that may not exist (`or denominator * 0`), `sum by (job, le)` for quantiles
- Receivers read files only (Secret `alertmanager-credentials` from `deploy.yml`; compose `ALERTMANAGER_CREDENTIALS_DIR`). `Watchdog` always fires and goes to the dead man's switch (`DEADMAN_URL`). See `docs/operations/ALERTING.md`
- Infrastructure metrics (ADR-0056): kube-state-metrics (own namespace, Role only), node-exporter (DaemonSet in `trading-model-node`), kubelet/cAdvisor (ClusterRole `prometheus-nodes`: `nodes/metrics`, never `nodes/proxy`), and one exporter sidecar per database pod (port `metrics`, Prometheus only), read-only users `exporter` (MySQL, `db-migrate-user`; Redis ACL, `redis.sh`). Keys `MYSQL_EXPORTER_PASSWORD` / `REDIS_EXPORTER_PASSWORD` required by `deploy.yml`; compose needs `MYSQL_EXPORTER_PASSWORD`. Runbook `runbook-infrastructure.md`

## Git hooks (Husky) & commit format

- **`pre-push`** runs the steps listed in `.husky/pre-push` (must all pass to push)
- **`commit-msg`** enforces gitmoji format via commitlint: `:emoji:(scope): subject`, scope from `scripts/gitmoji-scopes.mjs` (`docs/contributing/workflow.md#5-commit`)

## Linting (Biome)

- Biome (`biome.json`) handles lint, format, import order and naming convention; test files get relaxed rules via `overrides`. Conventions no tool checks: `docs/standards/architecture-standards.md#code-conventions`

## TypeScript

- **No root tsconfig.json** — the root `tsconfig.base.json` only holds the `compilerOptions` shared by all workspaces (no `include`, never passed to `tsc -p`); each workspace `tsconfig.json` extends it and keeps its own module, paths, outDir, rootDir and include
- Packages use `commonjs` module; most services use `Node16` module (`moduleResolution: node16`)
- Several services use `experimentalDecorators` + `emitDecoratorMetadata`

## Databases & migrations

- **MySQL TLS** (issue #767): cert-manager Issuer + Certificate `mysql-tls` (`deploy/k8s/infra/mysql-tls.yaml`), clients verify the host name (`DB_SSL_CA`, `MYSQL_HOME` + ConfigMap `mysql-client-tls`); `require_secure_transport=ON`; every network client has a Certificate `mysql-client-<user>` (CN = MySQL user, `REQUIRE ISSUER / SUBJECT` set by `db-migrate-user`) whose Secret it mounts at `/etc/mysql-tls` (`DB_SSL_CERT`/`DB_SSL_KEY`, `ssl-cert` in `my.cnf`): a new MySQL client = a Certificate + a user bound to it. Runbook `docs/deployment/MYSQL_TLS.md`; cert-manager is a cluster prerequisite
- **Redis TLS** (issue #930, ADR-0047): same cert-manager chain (`deploy/k8s/infra/redis-tls.yaml`); TLS only (`port 0`, 6380), clients set `REDIS_TLS_MODE=required` (chart values), verify the name `redis` (`REDIS_TLS_CA`, `REDIS_TLS_SERVERNAME`), authenticate by ACL password; a new Redis client mounts `ca.crt` of `redis-tls`. Runbook `docs/deployment/REDIS_TLS.md`
- **MySQL** for financial-scraper (market data: candles, trade bars, tickers; `signals` of every dimension) and audit-logger (same database, tables `audit_events`, `audit_chain_state`; user `audit-logger`, key `MYSQL_AUDIT_PASSWORD`, SELECT/INSERT only on events).
- **Signals** (ADR-0036): financial-scraper collects the sources of `services/financial-scraper/src/config/signal-registry.json` (schema v1 in `src/domain/signals.ts`). A new source is a registry entry, plus an adapter in `src/adapters/outbound/signal-sources/` (and its `SOURCE_ADAPTERS` line) for a new format; free sources only, in order of preference (ADR-0075): free for any use, trading included (`accessPolicy.terms` `public-domain` or `attribution`), else personal/research use (`non-commercial`, with `restrictions` and `commercialLicence` available/unavailable/unknown) only if no source of the first rank gives the same data; the issue quotes the terms (URL and excerpt), without them stop, never a source paid for the use made or with no terms found (gauge `fs_signal_sources`); never filter on `observedAt` / `confidenceScore` at ingestion. The sources are real public APIs: CI never calls them (`SIGNAL_COLLECTION_ENABLED=false` in the E2E overlay, forced by `deploy/helm/trading-model/values-ci.yaml`). The contact e-mail of their User-Agent (`SIGNAL_CONTACT_EMAIL`) is never committed (public repository): `.env` for compose, GitHub environment secret for K8s (`deploy.yml` → ConfigMap `signal-contact`)
- **Audit trail** (ADR-0027): a hash chain in MySQL. audit-logger verifies it every 15 min and anchors the verified head in an S3 bucket with Object Lock (`AUDIT_ANCHOR_*`, prefix `audit-chain-mysql/`, Secret `audit-anchor-s3`, required in production); one writer at a time on the head (`GET_LOCK`, ADR-0050); expired events purged by `db-retention`; never edit `audit_events` / `audit_chain_state` by hand; a loss after a restore is acknowledged with `chain-cli.js acknowledge-loss` (runbook-audit-chain-broken)
- **Redis** for the message bus, a library in the 6 bus services (audit-logger, trader-trainer, model-evaluator, decision-consumer, risk-execution, admin-interface: publishes only) (ADR-0073: the durable message journal is Redis Streams, one stream per topic, one consumer group per subscriber service, dead letters in dead streams, listed and replayed by the audit-logger `dlq-cli`; AOF protects it). K8s runs one Redis pod (StatefulSet `redis`), started by `deploy/k8s/infra/redis.sh`; services connect to `REDIS_URL` (`redis-headless:6380`), parsed by `redisConnectionFromEnv` (`@trading-model/persistence/redis-env`). Access control (ADR-0047): `redis.sh` switches the default user off and creates one ACL user per service (own key prefix, listed commands: see the script) plus `operator` (`REDIS_INTERNAL_PASSWORD`: operator procedures, probes); passwords are the `REDIS_*_PASSWORD` keys of `trading-model-secrets`, clients read `REDIS_USERNAME` / `REDIS_PASSWORD`; a new Redis user = a line in the script, a row in `docs/architecture/databases.md`, a case in `redis.db.spec.ts`. Compose Redis: snapshots always, AOF on by default (`REDIS_APPENDONLY`, default `yes`)
- SQL migrations: `bun scripts/migrate.mjs up|down|status|create` — custom migrator at `scripts/migrate.mjs`. ADR-0040: `up`/`down` hold `GET_LOCK('schema_migrations')`, run one statement at a time journaled in `_migration_steps` (a failed run resumes at the failed statement), `up` refuses an applied file whose checksum changed (never edit an applied migration: add a new one); expand/contract: release N only adds, never drops/renames what N-1 reads (removal in a later release). K8s runs it from the released `db-migrate` image (`deploy/migrate`, mysql2 locked by its `bun.lock`, digest-pinned by `deploy.yml`) as the least-privilege MySQL user `migrator` (secret `MYSQL_MIGRATE_PASSWORD`), created idempotently by hook Job `db-migrate-user` (`deploy/helm/trading-model/templates/migrations.yaml`): no `bun add` / `npm install` in a Job
- **Retention** (ADR-0051): CronJob `db-retention` runs `scripts/retention-mysql.sh` daily (image `backup-tools`, `RETENTION_DAYS` 1827, `RETENTION_SIGNALS_DAYS`), batched `DELETE` (tables and periods: `docs/deployment/BACKUP_DR.md#retention-job`) as MySQL user `retention` (SELECT, DELETE on those tables only; `MYSQL_RETENTION_PASSWORD`, optional key, created by `db-migrate-user`, which runs again after the migrations); never put a purge in a migration; metrics `retention.prom`, alerts `RetentionFailed` / `RetentionStale`
- MySQL bootstrap SQL at `scripts/migrations/` (applied by the `migrate` service in Docker)

## Docker Compose

- 20+ containers with health-check-based startup ordering
- `admin-interface` (owner only, behind Cloudflare Access, ADR-0100). External HTTP enters through `edge-proxy`: see [DOCKER.md](docs/deployment/DOCKER.md#edge-proxy). `edge-proxy` is the only caller the gateway ACL allows. The gateway only proxies the routes of `PUBLIC_ROUTES` (`services/api-gateway/src/shared/public-routes.ts`, source of the OpenAPI): it calls services with its own SVID, so a service-to-service route must never be added there
- All services expose HTTPS on container port 3000
- mTLS with SPIFFE certificates (ADR-0011), mandatory: URI SAN `spiffe://trading-model.local/ns/<ns>/sa/<service>` + DNS SAN `<service>`, files `/var/run/secrets/spiffe.io/{tls.crt,tls.key,ca.crt}`. K8s: inline volume `csi.cert-manager.io` (chart helper `tm.spiffe`) from the namespace CA Issuer `spiffe-ca` (`deploy/k8s/infra/spiffe-ca.yaml`), 1 h, renewed 20 min before expiry; the driver (`deploy/k8s/csi-driver/values.yaml`) is applied by `release.sh cluster-prereqs`. Compose: the one-shot `certs` service (`deploy/compose/certs.sh`) writes a dev CA (volume `spiffe-ca`, never committed) and one certificate per workload into its `svid-<x>` volume. The application namespace enforces the `restricted` Pod Security profile: alloy and node-exporter live in the privileged `trading-model-node` namespace (`deploy/k8s/node-agents`, through `overlays/<env>/node-agents`)
- Service images build with bun but run on **Node**: Bun exposes neither the peer certificate on HTTPS request sockets nor `server.setSecureContext`, which caller identity and SVID rotation need
- Every service logs through the `x-logging` anchor (json-file, 10m × 3): a new service must use it too
- Tear down every ad hoc stack (`docker compose -p <name> down -v --rmi local`) and kind cluster (`tests/k8s/run-kind.sh delete`; `all` deletes its own unless `KEEP_CLUSTER=1`) once done: Docker Desktop's disk image lives on C: and never shrinks; when C: filled up (2026-10-28) the whole Docker VM froze, taking down an unrelated production project on the same host
- Each compose service has its own `INSTANCE_ID`; never set a shared one in `.env`
- Required env vars from `.env.example`: `MYSQL_ROOT_PASSWORD`, `GATEWAY_AUTH_TOKENS` (gateway API keys: in production it refuses to start without one)

## CI/CD

- CI (`ci.yml`), release (`release.yml`: release-candidate digests, no CI replay, ADR-0038), deploy (`deploy.yml`), secrets and backup tests: [docs/ci-cd/README.md](docs/ci-cd/README.md), [release.md](docs/contributing/release.md), [DEPLOY.md](docs/deployment/DEPLOY.md), [secrets.md](docs/deployment/secrets.md), [BACKUP_DR.md](docs/deployment/BACKUP_DR.md). Read the workflow file, not a copy.
- Never: replay a deploy step inline in the kind CI (use `deploy/k8s/scripts/release.sh`); `--prune` the overlay; apply a tag without resolving it to digests; let `trading-model-secrets` carry a `CHANGE_ME` value; add a service-to-service route to the gateway; call the real internet from CI (`ipBlock` 0.0.0.0/0 rules are dropped there).

## Encryption at rest

- No database-level encryption (community editions), no host disk encryption until the production host exists. See `docs/deployment/ENCRYPTION_AT_REST.md`
- Backups: [BACKUP_DR.md](docs/deployment/BACKUP_DR.md) (also [ENCRYPTION_AT_REST.md](docs/deployment/ENCRYPTION_AT_REST.md) for `age` keys). Never: write a dump to disk before encrypting it, or other than through `write_dump`; pick a backup other than through `resolve_backup` (never by sorting file names, issue #288); age a file by its mtime or delete the newest complete run of a component (ADR-0032); give the off-site credentials a delete right (ADR-0033). Redis is not backed up: AOF is the only protection of the bus journal (ADR-0073). Compose has no backup or restore script (disposable stack).
- Point-in-time recovery (RPO 1 h): [BACKUP_DR.md](docs/deployment/BACKUP_DR.md#point-in-time-archives-adr-0031), [ADR-0031](docs/adr/0031-point-in-time-recovery-hourly-archives.md). Never: keep the chain state elsewhere than in the archive file names, or write the incremental metrics into the series of the daily job
