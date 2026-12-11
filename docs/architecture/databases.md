# Database Architecture

The project uses two database engines (MySQL, Redis) managed by different services.

## MySQL — Financial Scraper

Used by `financial-scraper` to persist market data. All tables live in the `financial_scraper` database. The ORM is [`ts-sql-query`](https://github.com/vernic/ts-sql-query) with a custom `DBConnection` wrapper.

Column specs: [Table Schemas Reference](../reference/table-schemas.md).

## MySQL — Audit Logger

audit-logger stores the audit trail (hash chain, ADR-0027) in the same `financial_scraper` database: tables `audit_events` and `audit_chain_state` (migration `017_add_audit_trail`). The payload is JSON text, with metadata columns (`topic`, `event_type`, `publisher`, `instance_id`, `message_id`, `correlation_id`) and `expires_at`. One writer at a time on the chain head: the named lock `GET_LOCK('audit_chain_head')` per batch (ADR-0050). The `db-retention` CronJob deletes expired rows.

K8s: MySQL user `audit-logger`, bound to its client Certificate `mysql-client-audit-logger` (`REQUIRE ISSUER / SUBJECT`, Job `db-migrate-user`), with SELECT, INSERT on `audit_events` and SELECT, INSERT, UPDATE on `audit_chain_state` (Job `db-migrate-grants`). Compose: the scraper user.

Network access (K8s, issues #727, #747): each database port accepts only its listed clients (`mysql-network-policy`, `redis-network-policy` in `deploy/k8s/infra/mysql.yaml`, `redis.yaml`). A new client is a label there, checked on kind by `verify_db_ingress`. Backups and restores go through `kubectl exec`.

TLS: [MySQL](../deployment/MYSQL_TLS.md), [Redis](../deployment/REDIS_TLS.md).

## Redis — who uses it, with which keys

Only the bus services talk to Redis (K8s: `redis-headless:6380`, one pod). Never `KEYS` (not granted, ADR-0047).

| Service | Key prefix | Commands | Purpose |
| ------- | ---------- | -------- | ------- |
| audit-logger, trader-trainer, risk-execution, decision-consumer, model-evaluator | per stream (Redis 7 selectors): `journal:<topic>` written (`XADD`, `XDEL`, `XGROUP`) only for the topics the service publishes, `journal:<topic>` read and acknowledged and `dead:<topic>` written only for the topics it subscribes to; `journal-groups` (`SADD`, `SMEMBERS`). Topic lists = `EVENT_PUBLISHERS` / `EVENT_SUBSCRIBERS` (`@trading-model/contracts/event-routes`), checked against `redis.sh` by `bus-acl.spec.ts` | stream commands of those selectors only | Bus library: publish and consume in process (ADR-0073); users created when `REDIS_<SERVICE>_PASSWORD` is set |
| redis_exporter sidecar (user `exporter`) | none | `PING INFO CLIENT SETNAME SLOWLOG GET/LEN LATENCY LATEST/HISTOGRAM` | Metrics (ADR-0056): never `CONFIG GET` |
| operator (`REDIS_INTERNAL_PASSWORD`) | `trading-model:message-manager:*` | `PING XGROUP SREM` | Probes; retired-topic procedure of `runbook-message-bus-outage.md` (`XGROUP DESTROY`, `SREM journal-groups`) |

Isolation (ADR-0047, K8s): each row is an ACL user (the five bus services and `operator`) limited to its key pattern and to these commands plus `PING INFO ROLE CLIENT SETNAME/SETINFO MULTI EXEC`; the default user is off. Rules live in `deploy/k8s/infra/redis.sh`; `packages/persistence/tests/db/redis.db.spec.ts` proves a service is refused outside its prefix, and the `exporter` user outside its read-only commands. Compose runs one unauthenticated Redis (dev).

## Monitoring users

One read-only exporter user per database: [ADR-0056](../adr/0056-infrastructure-metrics-exporters.md).

## Schema Validation

The message broker uses **Zod validation schemas** in `packages/messaging-client/src/messages/schemas/` to enforce message shapes and metadata.
