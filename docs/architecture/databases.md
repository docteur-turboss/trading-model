# Database Architecture

The project uses two database engines managed by different services.

## MySQL — Financial Scraper

Used by `financial-scraper` to persist market data. All tables live in the `financial_scraper` database. The ORM is [`ts-sql-query`](https://github.com/vernic/ts-sql-query) with a custom `DBConnection` wrapper.

| Table | Stores | Key fields |
| ----- | ------ | ---------- |
| `market_candles` | OHLCV candle data | symbol, market, source, interval, open/high/low/close, volume, timestamp |
| `market_trades` | Sample of 100 trades per minute, no longer collected (issue #2693), dropped next release | symbol, trade_id, price, quantity, side, timestamp |
| `market_tickers` | 24-hour ticker statistics | symbol, open/high/low/last, volume, timestamp |
| `market_order_books` | Order book depth snapshots, kept for historical replay, never served by the API (ADR-0053) | symbol, market, source, timestamp, bids / asks (JSON `[price, quantity]` pairs, best first) |
| `signals` | Signals of every dimension from the source registry (ADR-0036): one observation about an asset or a sector | id, source_id, dimension, asset_id / sector, observed_at, ingested_at, confidence_score, payload (JSON, canonical per dimension) |

Full DDL, column specs, and TypeScript interfaces: [Table Schemas Reference](../reference/table-schemas.md).

## MongoDB — Audit

MongoDB 7 is used by audit-logger via the native `mongodb` driver (no Mongoose):

| Service | Stores |
| ------- | ------ |
| **audit-logger** | Audit event persistence (replica set `mongo-audit`, database `audit-logger`) |

Network access (K8s, issue #727): MongoDB runs without TLS, so the NetworkPolicies are a barrier next to the authentication below. Port 27017 of the replica set accepts only its owner service, its own members and its init Job (`mongo-audit-network-policy`: `audit-logger`, `mongodb-audit`, `mongodb-audit-init`), and port 9216 (exporter) only Prometheus. Backups and restores go through `kubectl exec` into the members, not the network. A new client is a label in that policy, checked on kind by `verify_mongo_ingress` (`tests/k8s/run-kind.sh`).

Authentication (ADR-0067): a `keyFile` per replica set, and one user per client, all in `admin` (clients connect with `authSource=admin`), created by `deploy/mongo/users.js` (Jobs `mongo-*-users`, compose `mongo-users`):

| User | Roles | Used by |
| ---- | ----- | ------- |
| `audit-logger` | `readWrite` on the audit database | audit-logger (`MONGO_USERNAME` / `MONGO_PASSWORD`) |
| `exporter` | `clusterMonitor` | `mongodb_exporter` sidecars |
| `backup` | `backup` | `mongodump` and the hourly oplog archives |
| `root` | `root` | restore (oplog replay), user administration |

mongod enforces authentication and `requireTLS`: anonymous and clear-text clients are refused (3.1.0 ran `--transitionToAuth` and `preferTLS`). `packages/persistence/tests/db/mongo-users.db.spec.ts` proves each user gets `Unauthorized` outside its scope.

Redis and Sentinel TLS (K8s, issue #930): listeners on 6380 / 26380 from release N, clear text closed from N+1 (`REDIS_TLS_MODE`, `docs/deployment/REDIS_TLS.md`).

> SPIRE Server (ADR-0011) keeps its datastore in SQLite on its own volume (`spire-server-data`, ADR-0065), not in MySQL: losing `mysql-0` stops market data ingestion only, SVIDs keep being issued. The `spire` database of the releases before ADR-0065 stays in MySQL, read by nothing but a rollback of the SPIRE server; it goes with the contract step.

Network access (K8s, issue #747): ports 3306 / 33061 of MySQL accept only `financial-scraper`, `financial-scraper-collector`, `spire-server` (only for a rollback to a release before ADR-0065), the Jobs `db-migrate`, `db-migrate-down`, `db-migrate-user`, the `retention` CronJob and the `mysql` members; Redis ports 6379 / 26379 accept only `discovery-server`, `audit-logger`, `trader-trainer`, `risk-execution`, `decision-consumer`, `model-evaluator`, `message-manager` and `dlq-service` (release N-1 pods, kept one release, issue #2619) and the Redis pods. Backups go through `kubectl exec`. A new client is a label in `mysql-network-policy` / `redis-network-policy`, checked on kind by `verify_db_ingress`.

MySQL client TLS (K8s, issue #767): server certificate from cert-manager, clients verify the host name; `require_secure_transport=ON`, and each user (`root`, `scraper`, `migrator`, `retention`, `exporter`) is bound to its own cert-manager client certificate (`REQUIRE ISSUER / SUBJECT`) (`docs/deployment/MYSQL_TLS.md`).

## Redis — who uses it, with which keys

Inventory (issue #506). Address-manager caches in memory per process, so only the bus services talk to Redis (K8s: through the sentinels). Never `KEYS` (ADR-0023).

| Service | Key prefix | Commands | Purpose |
| ------- | ---------- | -------- | ------- |
| discovery-server | `trading-model:discovery:*` | `GET SET DEL MGET SADD SREM SMEMBERS SISMEMBER SCARD MULTI EVAL` | Instance registry and tokens (ADR-0023; retired by ADR-0072, user and key kept for a rollback to v3.1.0 until N+2) |
| audit-logger, trader-trainer, risk-execution, decision-consumer, model-evaluator | per stream (Redis 7 selectors): `journal:<topic>` written (`XADD`, `XDEL`, `XGROUP`) only for the topics the service publishes, `journal:<topic>` read and acknowledged and `dead:<topic>` written only for the topics it subscribes to; `journal-groups` (`SADD`, `SMEMBERS`). Topic lists = `EVENT_PUBLISHERS` / `EVENT_SUBSCRIBERS` (`@trading-model/contracts/event-routes`), checked against `redis-ha.sh` by `bus-acl.spec.ts` | stream commands of those selectors only | Bus library: publish and consume in process (ADR-0073); users created when `REDIS_<SERVICE>_PASSWORD` is set |
| redis_exporter sidecar (user `exporter`) | none | `PING INFO CLIENT SETNAME SLOWLOG GET/LEN LATENCY LATEST/HISTOGRAM`; on the sentinels `SENTINEL MASTERS/SENTINELS/SLAVES/REPLICAS/CKQUORUM` | Metrics (ADR-0056): never `CONFIG GET`, which would hand out `masterauth` |

Dead letters live in the dead streams of Redis, not in MongoDB.

Isolation (ADR-0047, K8s): each row is an ACL user (`discovery` and the five bus services; the `operator` user shares the `ha` password and only runs `XGROUP` / `SREM` under the bus prefix for the retired-topic procedure) limited to its key pattern and to these commands plus `PING INFO ROLE CLIENT SETNAME/SETINFO MULTI EXEC`; the default user is off and the sentinels require the password (2.x clients, which used neither, are refused); the `ha` user (replication, Sentinel, probes, write pause over a planned failover: ADR-0090) reaches no key. Rules live in `deploy/k8s/infra/redis-ha.sh`; `packages/persistence/tests/db/k8s-redis-ha.db.spec.ts` proves a service is refused outside its prefix, and the `exporter` user outside its read-only commands. Compose runs one unauthenticated Redis (dev).

## Monitoring users (ADR-0056)

Each database pod runs an exporter sidecar scraped by Prometheus (port `metrics`, reachable from the Prometheus pod only):

| Database | Exporter | Identity |
| -------- | -------- | -------- |
| MySQL (`mysql-0`, the only server) | `mysqld-exporter` | MySQL user `exporter`: `PROCESS, REPLICATION CLIENT` on `*.*`, `SELECT` on `performance_schema.*`, 3 connections at most; created by Job `db-migrate-user` (password `MYSQL_EXPORTER_PASSWORD`; compose: one-shot `mysql-exporter-user`) |
| Redis data nodes and sentinels | `redis_exporter` | ACL user `exporter` above (`REDIS_EXPORTER_PASSWORD`, K8s); compose Redis has no ACL |
| MongoDB `mongo-audit` (every member) | `mongodb_exporter` | MongoDB user `exporter`: `clusterMonitor` only (`MONGO_EXPORTER_PASSWORD`, ADR-0067) |

## Schema Validation

The message broker uses **Zod validation schemas** in `packages/broker-message/src/messages/schemas/` to enforce message shapes and metadata.
