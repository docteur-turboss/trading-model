# Database Architecture

The project uses three database engines (MySQL, MongoDB, Redis) managed by different services.

## MySQL — Financial Scraper

Used by `financial-scraper` to persist market data. All tables live in the `financial_scraper` database. The ORM is [`ts-sql-query`](https://github.com/vernic/ts-sql-query) with a custom `DBConnection` wrapper.

Column specs: [Table Schemas Reference](../reference/table-schemas.md).

## MongoDB — Audit

MongoDB 7 is used by audit-logger via the native `mongodb` driver (no Mongoose):

| Service | Stores |
| ------- | ------ |
| **audit-logger** | Audit event persistence (replica set `mongo-audit`, database `audit` in K8s, `audit-logger` in compose) |

Network access (K8s, issues #727, #747): each database port accepts only its listed clients (`mysql-network-policy`, `redis-network-policy`, `mongo-audit-network-policy` in `deploy/k8s/infra/mysql.yaml`, `redis.yaml`, `mongo-audit.yaml`). A new client is a label there, checked on kind by `verify_mongo_ingress` / `verify_db_ingress`. Backups and restores go through `kubectl exec`.

Authentication (ADR-0067): a `keyFile` per replica set, and one user per client, all in `admin` (clients connect with `authSource=admin`), created by `deploy/mongo/users.js` (Jobs `mongo-*-users`, compose `mongo-users`):

| User | Roles | Used by |
| ---- | ----- | ------- |
| `audit-logger` | `readWrite` on the audit database | audit-logger (`MONGO_USERNAME` / `MONGO_PASSWORD`) |
| `exporter` | `clusterMonitor` | `mongodb_exporter` sidecars |
| `backup` | `backup` | `mongodump` and the hourly oplog archives |
| `root` | `root` | restore (oplog replay), user administration |

mongod enforces authentication and `requireTLS`; `packages/persistence/tests/db/mongo-users.db.spec.ts` proves each user gets `Unauthorized` outside its scope.

TLS: [MySQL](../deployment/MYSQL_TLS.md), [Redis](../deployment/REDIS_TLS.md). SPIRE keeps its datastore in SQLite, not in MySQL ([ADR-0065](../adr/0065-spire-datastore-sqlite-and-4h-svid-ttl.md)).

## Redis — who uses it, with which keys

Only the bus services talk to Redis (K8s: through the sentinels). Never `KEYS` (not granted, ADR-0047).

| Service | Key prefix | Commands | Purpose |
| ------- | ---------- | -------- | ------- |
| audit-logger, trader-trainer, risk-execution, decision-consumer, model-evaluator | per stream (Redis 7 selectors): `journal:<topic>` written (`XADD`, `XDEL`, `XGROUP`) only for the topics the service publishes, `journal:<topic>` read and acknowledged and `dead:<topic>` written only for the topics it subscribes to; `journal-groups` (`SADD`, `SMEMBERS`). Topic lists = `EVENT_PUBLISHERS` / `EVENT_SUBSCRIBERS` (`@trading-model/contracts/event-routes`), checked against `redis-ha.sh` by `bus-acl.spec.ts` | stream commands of those selectors only | Bus library: publish and consume in process (ADR-0073); users created when `REDIS_<SERVICE>_PASSWORD` is set |
| redis_exporter sidecar (user `exporter`) | none | `PING INFO CLIENT SETNAME SLOWLOG GET/LEN LATENCY LATEST/HISTOGRAM`; on the sentinels `SENTINEL MASTERS/SENTINELS/SLAVES/REPLICAS/CKQUORUM` | Metrics (ADR-0056): never `CONFIG GET`, which would hand out `masterauth` |
| operator (shares the `ha` password) | `trading-model:message-manager:*` | `XGROUP SREM` | Retired-topic procedure of `runbook-message-bus-outage.md` (`XGROUP DESTROY`, `SREM journal-groups`) |

Dead letters live in the dead streams of Redis, not in MongoDB.

Isolation (ADR-0047, K8s): each row is an ACL user (the five bus services and `operator`) limited to its key pattern and to these commands plus `PING INFO ROLE CLIENT SETNAME/SETINFO MULTI EXEC`; the default user is off and the sentinels require the password (2.x clients, which used neither, are refused); the `ha` user (replication, Sentinel, probes, write pause over a planned failover: ADR-0090) reaches no key. Rules live in `deploy/k8s/infra/redis-ha.sh`; `packages/persistence/tests/db/k8s-redis-ha.db.spec.ts` proves a service is refused outside its prefix, and the `exporter` user outside its read-only commands. Compose runs one unauthenticated Redis (dev).

## Monitoring users

One read-only exporter user per database: [ADR-0056](../adr/0056-infrastructure-metrics-exporters.md).

## Schema Validation

The message broker uses **Zod validation schemas** in `packages/messaging-client/src/messages/schemas/` to enforce message shapes and metadata.
