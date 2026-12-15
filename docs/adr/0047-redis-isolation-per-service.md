# ADR-0047: Redis Isolated Per Service — ACL Users, In-Process Address Cache, In-Memory DLQ Rate Limiter

**Status:** Accepted
**Date:** 2026-11
**Related:** [ADR-0020](./0020-database-topology-as-deployed.md) (topology), ADR-0023 (deleted) (registry keys, never `KEYS`), ADR-0019 (deleted) (subscriptions in Redis)
**Verified by:** `packages/persistence/tests/db/redis.db.spec.ts`, `packages/persistence/tests/unit/redis-env.spec.ts`, `bun run config:check`

## Context

Services shared one Redis HA instance with no access control between them (issue #506). The owner chose ACL users per service plus removing the DLQ rate limiter from Redis.

## Decision

1. **One ACL user per service**, created by `deploy/k8s/infra/redis.sh` from the Secret `trading-model-secrets`: `-@all`, the key pattern of the service only and the commands it needs (table in `databases.md`). The `default` user is off. A key outside the pattern or a command outside the list is refused (`NOPERM`).
   - `operator` user (`REDIS_INTERNAL_PASSWORD`, required): the operator procedures on the bus keys and the probes. *Amended by [ADR-0056](./0056-infrastructure-metrics-exporters.md): an `exporter` user (`REDIS_EXPORTER_PASSWORD`), read-only commands, no key.*
2. **Clients** read `REDIS_URL`, `REDIS_USERNAME` (chart values) and `REDIS_PASSWORD` (their own key) through `redisConnectionFromEnv`. Compose runs a single unauthenticated Redis as before.

## Consequences

- A compromised or buggy service cannot read, overwrite or flush another's data.
- Rollout: the Secret must hold the keys before the Redis pod restarts.
- A new Redis user means a line in `redis.sh`, a row in `databases.md` and a case in `redis.db.spec.ts`.

## Alternatives Considered

* Logical databases: no security isolation (`SELECT`, `FLUSHDB`).
* A Redis instance per usage: a second Redis to run.
* Keep the DLQ rate limiter shared: one more reason to stay on Redis.

## Amendment 2026-11 (issue #930): Redis TLS

Owner decision (2026-11-09, option 1): server certificates from cert-manager (`redis-tls.yaml`), clients verify the chain and the name `redis`; clients keep authenticating with their ACL password (`tls-auth-clients no`: Redis checks a chain and cannot map a SPIFFE URI SAN to an ACL user). Redis listens in TLS only (`port 0`, 6380); clients set `REDIS_TLS_MODE=required`. Runbook: `docs/deployment/REDIS_TLS.md`. Verified by `packages/persistence/tests/db/redis.db.spec.ts`.

## Amendment 2026-12 (issue #3905): one Redis, no Sentinel

The Sentinel group (master, two replicas, three sentinels) is replaced by one Redis pod: production does not exist and staging runs one node (ADR-0085). The `ha` user (replication, Sentinel, write pause over a planned failover) goes with it; clients connect to `REDIS_URL`.
