# ADR-0020: Database Topology As Deployed — MySQL and MongoDB

**Status:** Accepted
**Date:** 2026-10
**Supersedes:** ADR-0003 (deleted), ADR-0004 (deleted)
**Related:** [ADR-0011](./0011-spiffe-workload-identity.md) (identity), ADR-0019 (deleted)
**Verified by:** manual review 2026-10-28 (`deploy/k8s/infra/mysql.yaml`, `deploy/k8s/infra/mongo-audit.yaml`, `docker-compose.yml`); `tests/k8s/run-kind.sh` and `bun run test:db` exercise single-node instances only

## Context

Checking the 13.09 audit finding on ADR/runtime drift (2026-10-28) showed that the two database ADRs no longer describe what is deployed.

**ADR-0004 (MySQL)** says: MySQL 8, Group Replication in **multi-primary** mode, "automatic failover with multi-primary writes". The manifests ran a single primary: the group was bootstrapped on `mysql-0` only, `mysql-1` and `mysql-2` never joined it, and every client connected through the `mysql-primary` Service pinned to `mysql-0`.

So there is **no automatic failover**: losing `mysql-0` stops market data ingestion and the SPIRE server (its datastore), until the pod comes back with its volume. *Amended (SPIRE removed, [ADR-0011](./0011-spiffe-workload-identity.md)): losing `mysql-0` only stops ingestion.*

**ADR-0003 (MongoDB)** says: one shared MongoDB replica set, one database per service, and rejects "separate MongoDB per service" as too much overhead. K8s runs exactly the rejected option: two StatefulSets, `mongo-dlq` (`rs0`) and `mongo-audit` (`rs0-audit`), 3 members each, initiated by their own init Jobs. Compose runs one standalone `mongo` (no replica set) shared by audit-logger and dlq-service. ADR-0003 also still carried a `certificate-authority` scope, already superseded by ADR-0011.

Both ADRs stayed `Accepted` because no check ties an ADR to the runtime.

## Decision

Record the topology as deployed, including what it does not provide.

### MySQL (market data)

| | Compose / staging / kind | Production |
| --- | --- | --- |
| Servers | 1 | StatefulSet of 1 (`mysql-0`), single primary, GTID binlogs |
| Write endpoint | `mysql` (compose) / `mysql-primary` | `mysql-primary` → pod `mysql-0` |
| Failover | none | **none** |
| Protection against data loss | encrypted daily backups (`scripts/backup-lib.sh`), restore drills | same |

Schema, keys and query patterns (composite primary keys, raw SQL over `mysql2`, migrations by `scripts/migrate.mjs`) are unchanged from ADR-0004.

### MongoDB (audit-logger, dlq-service)

| | Compose | K8s (staging 1 member, production 3) |
| --- | --- | --- |
| audit-logger | `mongo` (standalone, shared), database `audit-logger`, collections `audit_events`, `audit_chain_state` (`audit_jobs` retired by ADR-0029) | `mongo-audit` replica set `rs0-audit`, database `audit` |
| dlq-service | same `mongo`, database `dlq`, collection `dlq_entries` | `mongo-dlq` replica set `rs0`, database `dlq` |

The K8s split is kept: the audit trail (hash-chained, compliance) and the DLQ have different retention and backup needs, and a DLQ storm must not slow the audit writes. The compose sharing is a dev simplification only. *Amended: dlq-service and `mongo-dlq` removed by [ADR-0073](./0073-message-bus-as-a-redis-streams-library.md); MongoDB removed, the audit trail lives in MySQL ([databases.md](../architecture/databases.md#mysql--audit-logger)).*

### Making MySQL highly available

Real HA is a separate decision, not taken here. The options are known: either finish Group Replication (join `mysql-1/2` with `START GROUP_REPLICATION`, restart the group on boot, and route writes to the elected primary through MySQL Router or a readiness probe on `group_replication_primary_member`), or drop to one MySQL replica and rely on backups and restore time. Issue #814 chose the second: the production StatefulSet runs `replicas: 1` (the SPIRE datastore left MySQL in ADR-0065, so no failover requirement remains). The Group Replication config, the `mysql-cluster-init` Job and the `repl` user were removed (issue #1204, amends the earlier decision to keep them): a later HA decision goes through a standard MySQL operator, not this Job.

## Alternatives Considered

| Alternative | Reason |
| --- | --- |
| Edit ADR-0003 / ADR-0004 in place | ADRs are immutable once accepted; a superseding ADR records when and why the description changed |
| Fix MySQL HA in the same change | It changes the failure behaviour of ingestion and of SPIRE, and needs its own failover test (kill `mysql-0` on kind). Documenting the real state first removes the false sense of safety now |

## Consequences

- Existing PVCs `mysql-data-mysql-1` / `mysql-data-mysql-2` are not deleted by the scale-down; the operator removes them by hand (runbook-database-failover).

### Negative

- The platform still has no MySQL failover. RTO for a lost `mysql-0` node is the time to reschedule the pod with its volume, or to restore the last backup.

### Follow-up

- Decide MySQL HA (one of the two options above) in a new ADR, with a kind failover test. *Done by [ADR-0085](./0085-single-mysql-pod-accepted.md): option A has no failover and no failover test; one MySQL pod accepted with the RTO of `BACKUP_DR.md`, to revisit when production has at least 2 nodes.*
- An automated check of this topology (e.g. a render test over the production overlay) would let this ADR point to a test instead of a manual review.
