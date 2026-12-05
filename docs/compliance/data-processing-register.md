# Data Processing Register — Art. 30 GDPR

> **Registered as of:** 2026-10 (revised after audit 13.09)  
> **Review cadence:** Quarterly, and on every change to a data store, a retention setting or the external entry point

## Controller (Art. 30(1)(a))

| Field                       | Value                                                                                       |
| --------------------------- | ------------------------------------------------------------------------------------------- |
| **Controller**              | `docteur-turboss` (GitHub account of the project owner), natural person operating the platform; no registered company, so no registration number. Identity and postal address are given on request at the contact address below |
| **Contact**                 | rgpd@horus-turboss.fr |
| **Representative (Art. 27)**| Not applicable when the controller is established in the EU                                 |
| **Data Protection Officer** | Not designated. Art. 37 requires one only for public bodies, or when the core activity is large-scale regular monitoring of individuals or large-scale processing of special categories; neither applies. (The 250-employee threshold of Art. 30(5) concerns the register, not the DPO: this register is kept regardless) |

## Overview

This register documents the processing activities of the trading-model platform, as required by Article 30 GDPR.

**Personal data in scope:** the platform has no end-user accounts, profiles, cookies or tracking. Its personal data is the **IP address of external callers** of the API (activity 6): truncated by the edge-proxy before it is logged or forwarded, and kept 31 days in Loki; and the **operators' own data** (activity 8: Grafana accounts, login logs, API key names). A truncated address (IPv4 /24, IPv6 /48) is pseudonymized, not anonymous, so the activity is registered. Activity 1 also handles data on third parties: indirect personal data of DVF sale rows (address, parcel, coordinates, price), read in memory, never stored, and public persons named in document titles. Activities 3 (audit trail) and 7 (backups) only carry data of activities 1 and 8. Every other activity processes machine-generated data only (service identities, service events, model data). Inside the platform, the remaining IPs are pod and container addresses; application logs truncate any IP they record (`anonymizeIp`), and log context fields are redacted before persistence.

---

## Processing Activity 1: Market Data Ingestion

| Field                    | Value                                                                                                                             |
| ------------------------ | --------------------------------------------------------------------------------------------------------------------------------- |
| **Purpose**              | Ingest financial market data (OHLCV candles, trades, order books, tickers) for algorithmic trading agent training and backtesting |
| **Data categories**      | Trading symbols (e.g., BTCUSDT), numeric price/volume data, timestamps, market identifiers; DVF sale rows (memory only), document titles. Data subjects: parties to property sales, public persons named in titles                                        |
| **Personal data**        | Indirect personal data of DVF sale rows (address, parcel, coordinates, price), read in memory, never stored (legitimate interest, Art. 6(1)(f): market statistics; public data under decree 2018-1350; information: Art. 14(5)(b); safeguards: median from 11 sales (k ≥ 11), no row persisted, no re-identification). Titles in `signal_documents` may name public persons (same basis) |
| **Recipients**           | Internal: trader-trainer, audit-logger                                                                           |
| **Transfers outside EU** | None. Market data is **received** from the Binance public API (Cayman Islands); nothing is sent to it. Signal sources (ADR-0036): each request sends the User-Agent `automated news analysis <SIGNAL_CONTACT_EMAIL>` to ECB, Eurostat, DVF (France), SEC EDGAR, NWS, Treasury, CFTC, NASA POWER, FRED, Federal Register, Federal Reserve Board, EIA and Wikimedia (all United States except ECB, Eurostat and DVF; Art. 44 transfer) and Twelve Data (seat not verified, treated as a possible Art. 44 transfer). API keys are also sent to EIA (`SIGNAL_KEY_EIA`), FRED (`SIGNAL_KEY_FRED`) and Twelve Data (`SIGNAL_KEY_TWELVEDATA`); the collector IP reaches every source. `SIGNAL_CONTACT_EMAIL` must be a functional, non-nominative address (project alias, never a person's e-mail): then no personal data is sent and no Art. 44 transfer of personal data occurs. The real address stays out of the repository. See third-party assessment |
| **Retention period**     | 1827 days (5 years, record-keeping, see [Data Retention Policy](data-retention-policy.md)): daily CronJob `db-retention` (`scripts/retention-mysql.sh`, `RETENTION_DAYS`; `signals` on `RETENTION_SIGNALS_DAYS`), ADR-0051. The scheduled purge exists in Kubernetes only: the compose deployment installs none |
| **Technical measures**   | mTLS (SPIFFE SVIDs), LUKS2 data disks, age-encrypted backups, RBAC service accounts                                               |
| **System**               | financial-scraper → MySQL (market_candles, market_trades, market_tickers, market_order_books, signals, signal_documents). `signals` (ADR-0036) holds numeric observations of public sources, free for any use except Twelve Data (internal use, API key, ADR-0080): bond yields (ECB), company filings (SEC EDGAR), weather observations (NWS), daily Wikipedia page views (Wikimedia, counts only), daily equity and ETF prices (Twelve Data); French housing sales per commune and year (DVF: median price per m² and count only, never a sale line: sale rows are read in memory, never stored, and a median needs at least 11 sales of its type); `signal_documents` (ADR-0084) holds title, URL, dates, hashes and enrichment result of the documents behind text signals, never a body, and no party or author name field (a title is stored as published, truncated, and may name public persons), purged after 90 days in the live database in Kubernetes (no purge in compose), not served by the API; see [Third-Party DPAs](third-party-dpas.md#signal-sources-adr-0036) |

## Processing Activity 2: Message Routing

| Field                    | Value                                                                                                     |
| ------------------------ | --------------------------------------------------------------------------------------------------------- |
| **Purpose**              | Inter-service publish/subscribe with delivery retries; undeliverable messages go to the dead-letter queue |
| **Data categories**      | Message payloads (JSON), metadata (topic, publisher identity, timestamps, correlation IDs), delivery status |
| **Personal data**        | None                                                                                                      |
| **Recipients**           | Internal platform services only                                                                           |
| **Transfers outside EU** | None — all services are self-hosted                                                                       |
| **Retention period**     | payloads journaled 24 h in Redis Streams (`JOURNAL_RETENTION_MS` = 24 h, `XADD … MINID` trim; AOF + replication; one ACL user per service, ADR-0048, ADR-0073), no personal data by design. Dead letters stay in the dead streams until an operator replays or deletes them, 7 days at most (`DEAD_LETTER_RETENTION_MS`, `XADD … MINID` trim) |
| **Technical measures**   | mTLS between services (databases: MongoDB, MySQL and Redis require TLS), payload sanitization, deduplication                                                      |
| **System**               | bus library in each service (Redis Streams journal, consumed in process) → dead streams (Redis)                                       |

## Processing Activity 3: Audit Logging

| Field                    | Value                                                                                                            |
| ------------------------ | ---------------------------------------------------------------------------------------------------------------- |
| **Purpose**              | Hash-chained audit trail of service events, decisions and errors, for traceability                               |
| **Data categories**      | Service event metadata (publisher identity, message ID, topic, correlation ID, timestamp), payload snapshots     |
| **Personal data**        | None, except the operator pseudonym in `actor` of `dlq.*` events (activity 8)                                          |
| **Recipients**           | Internal: operators (read-only, via api-gateway), compliance (MongoDB queries)                                   |
| **Transfers outside EU** | None                                                                                                             |
| **Retention period**     | 1827 days (5 years): `AUDIT_RETENTION_DAYS`, TTL index on the `ttl` field set at insert                          |
| **Technical measures**   | Append-only hash chain verified every 15 min and anchored (ADR-0027), LUKS2 data disks, age-encrypted backups                                   |
| **System**               | audit-logger → MongoDB (`audit_events`)                                                                          |

## Processing Activity 4: Workload Identity (SPIRE SVIDs)

| Field                    | Value                                                                                                                          |
| ------------------------ | ------------------------------------------------------------------------------------------------------------------------------ |
| **Purpose**              | SPIFFE/SPIRE workload identity (SVID issuance/rotation) for mTLS between all platform services                                 |
| **Data categories**      | Service identities (service names, namespaces, service accounts), short-lived X.509 SVIDs, trust bundle                       |
| **Personal data**        | None — service identities only                                                                                                 |
| **Recipients**           | All platform services (SVID distribution via `spiffe-helper` sidecars)                                                        |
| **Transfers outside EU** | None                                                                                                                           |
| **Retention period**     | SVIDs: 4h TTL (auto-rotated, ADR-0065). Trust bundle: 168h (ca_ttl). SPIRE datastore entries: workload lifecycle                         |
| **Technical measures**   | Workload attestation (docker / k8s_psat), short-lived SVIDs, automatic rotation                                               |
| **System**               | SPIRE Server → SPIRE Agent → spiffe-helper (datastore: SQLite on its volume)                                                         |

## Processing Activity 5: ML Training Data

| Field                    | Value                                                                                                              |
| ------------------------ | ------------------------------------------------------------------------------------------------------------------ |
| **Purpose**              | Training of genetic algorithm + deep Q-learning trading agents on historical market data                           |
| **Data categories**      | Market data features (normalized arrays), agent genome parameters, fitness scores, training checkpoints            |
| **Personal data**        | None                                                                                                               |
| **Recipients**           | Internal: trader-trainer, checkpoint files on shared volume                                                        |
| **Transfers outside EU** | None                                                                                                               |
| **Retention period**     | Last 20 versions per symbol (`TRAINER_MODEL_RETENTION`), the oldest deleted at each save (`file-model-artifact-store.ts`)                                           |
| **Technical measures**   | Shared volume with restricted RBAC                                                                                 |
| **System**               | trader-trainer → memory + shared volume (trainer-checkpoints-pvc)                                                  |

## Processing Activity 6: API Access Logs (edge-proxy)

| Field                    | Value                                                                                                              |
| ------------------------ | ------------------------------------------------------------------------------------------------------------------ |
| **Purpose**              | Security monitoring and troubleshooting of external calls to the API                                               |
| **Data categories**      | Truncated caller IP (IPv4 /24, IPv6 /48), timestamp, method, path without query string, status, size, duration, correlation ID (caller-supplied `X-Correlation-Id` if valid, else generated by nginx), API key name (pseudonym, ADR-0059; empty if unauthenticated). No User-Agent, no X-Forwarded-For, no credentials |
| **Data subjects**        | Operators and tools calling the public API                                                                         |
| **Legal basis**          | Legitimate interest (Art. 6(1)(f)) — security of the service (recital 49)                                          |
| **Balancing test (Art. 5(2))** | Interest: detect abuse and diagnose failures of the public API. Necessity: a truncated IP, path and status are the minimum for that; no User-Agent, query string or full IP, 31 days only. Reasonable expectations: callers of a public API expect access logs, and the [privacy notice](privacy-notice.md) says so |
| **Recipients**           | Internal: operators (Grafana/Loki)                                                                                 |
| **Transfers outside EU** | None — Loki is self-hosted                                                                                         |
| **Retention period**     | 31 days (Loki `retention_period: 744h`)                                                                            |
| **Technical measures**   | Ingress controller in front (K8s): access log disabled (`disable-access-log`, prerequisite in `docs/deployment/KUBERNETES.md`), so no full IP, User-Agent or Referer is written on the node; node-level `error_log` rotated at 7 days or less. The edge-proxy takes the caller IP from `X-Forwarded-For` only when the connection comes from a pod CIDR (`deploy/edge-proxy/realip.k8s.inc`). Truncation in nginx before the log line is written (`log_format anonymized`, `deploy/edge-proxy/default.conf`); the edge-proxy error log cannot be truncated, so `error_log /dev/stderr crit;` keeps `client: <IP>` lines out of it (upstream failures stay visible as 502/504 in the access log; raw node logs rotate at 7 days or less); the gateway forwards only an anonymized `X-Forwarded-For` and drops `X-Real-IP` |
| **Ingress controller (K8s)** | Access log disabled: no log line, so no retention. Format: none. Its `error_log` has no request line but may show the peer IP; node log rotation of 7 days or less is a production prerequisite (`docs/deployment/KUBERNETES.md`) |
| **System**               | edge-proxy (stdout) → Promtail → Loki                                                                              |

## Processing Activity 7: Operational Telemetry and Backups

| Field                    | Value                                                                                                              |
| ------------------------ | ------------------------------------------------------------------------------------------------------------------ |
| **Purpose**              | Monitoring, tracing, alerting; disaster recovery                                                                   |
| **Data categories**      | Service logs, metrics, traces (pod addresses, service names); database dumps of activities 1–4                     |
| **Personal data**        | None in logs, metrics and traces (application logs truncate IPs and redact sensitive keys). Backups hold none in activities 2 and 4; those of activity 1 hold the document titles (`signal_documents` is in `mysql-core`: up to 60 months); the audit trail (activity 3) carries the pseudonymous API key name `actor` (activity 8) |
| **Recipients**           | Internal: operators. Alerts: Discord, Pushover, healthchecks.io dead man's switch (alert names, labels, descriptions and runbook links only). Backups: off-site S3 store, age-encrypted before upload. Audit anchors: S3 Object Lock bucket (hashes only). Sheets: `third-party-dpas.md` |
| **Transfers outside EU** | Depends on the region of the off-site S3 store, of the audit-anchor bucket and on the alert providers: Discord and Pushover in the United States (SCCs; Discord also DPF), healthchecks.io in the EU — sheets of `third-party-dpas.md`. Requirement: backup bucket in an EU region (`BACKUP_S3_ALLOWED_REGIONS`, checked by `deploy.yml`); the audit-anchor bucket follows it (same list, also checked by `deploy.yml`, including when the existing `audit-anchor-s3` Secret is kept) |
| **Retention period**     | Loki: 31 days. Prometheus: 30 days. Jaeger: 72 hours (Badger on the PVC `jaeger-data`, `BADGER_SPAN_STORE_TTL`, ADR-0055). Backups (ADR-0032): 30 days locally (`RETENTION_DAYS`, dailies only); off-site daily 31 days, plus for the audit trail and the MySQL dump `mysql-core` (no rows of `market_candles`, `market_trades`, `market_order_books`, `signal_documents`) weekly 12 weeks and monthly 60 months (bucket lifecycle rules per prefix) |
| **Technical measures**   | LUKS2 data disks, age encryption of every dump before it is written, only `.age` files copied off-site             |
| **System**               | Promtail → Loki, Prometheus, Jaeger, Alertmanager; `db-backup` CronJob / `scripts/backup*.sh`                      |

## Processing Activity 8: Operator Access

| Field                    | Value                                                                                                              |
| ------------------------ | ------------------------------------------------------------------------------------------------------------------ |
| **Purpose**              | Authenticate operators to Grafana and attribute DLQ deletions and replays, and kill switch actions, to an operator (ADR-0063, ADR-0059, ADR-0073)            |
| **Data categories**      | Grafana account created at first OIDC login (scopes `openid email profile`: e-mail, name, login); Grafana login log lines (logger `context`: login; the remote address is masked by a promtail `replace` stage before Loki, ADR-0063 §6); operator pseudonym as `actor` of `dlq.*` audit events (`<operator>` argument of the audit-logger `dlq-cli`) and API key name as `actor` of `kill_switch.*` risk events (risk-execution) |
| **Data subjects**        | Operators                                                                                                          |
| **Legal basis**          | Legitimate interest (Art. 6(1)(f)): security and traceability of operator actions                                  |
| **Balancing test (Art. 5(2))** | Interest: know who did what on Grafana, DLQ and kill switch. Necessity: an account is needed to log in; `actor` is a pseudonym and the mapping stays outside the system. Reasonable expectations: operators know their actions are attributed, and the [privacy notice](privacy-notice.md) says so |
| **Recipients**           | Internal: operators (Grafana/Loki, audit trail via api-gateway). No third party besides the OIDC identity provider |
| **Transfers outside EU** | None from the platform; the identity provider's region is the operator's choice: see its sheet in `third-party-dpas.md` |
| **Retention period**     | Grafana accounts (PVC `grafana-data`): deleted when the operator leaves, at the latest at the quarterly Grafana account review. Login logs: 31 days (Loki). `actor`: 1827 days in the immutable audit chain; before delivery, in `risk-event-outbox.json` of the risk-execution PVC (up to 1000 events, removed once the bus accepts them) (Art. 17(3)(b) when a record-keeping obligation applies, otherwise (e)) |
| **Technical measures**   | Key names and the `dlq-cli` `<operator>` must be pseudonyms (`op-01`, ADR-0059); the mapping to a person is kept outside the system, so erasing an operator means destroying its mapping row, never touching the chain. Viewer role by default, `GRAFANA_OIDC_ALLOWED_DOMAINS` |
| **System**               | Grafana (`grafana-data`), Promtail → Loki, audit-logger → MongoDB                                    |

---

## Summary

| Activity                 | Personal Data?      | Legal Basis         | Retention                    | Transfers                    |
| ------------------------ | ------------------- | ------------------- | ---------------------------- | ---------------------------- |
| Market Data Ingestion    | ✅ DVF rows (memory only), names in titles | Legitimate interest | 1827 days (`db-retention`) | Received from Binance; functional contact address sent to signal sources (US included) |
| Message Routing          | ❌ None             | —                   | Redis journal 24 h; dead streams until replayed       | None                         |
| Audit Logging            | ✅ Pseudonym `actor` | See activity 8      | 5 years (1827 days)          | None                         |
| Workload Identity        | ❌ None             | —                   | 4h–168h                      | None                         |
| ML Training              | ❌ None             | —                   | Last 20 versions per symbol  | None                         |
| API Access Logs          | ✅ Truncated IP     | Legitimate interest | 31 days                      | None                         |
| Operator Access          | ✅ E-mail, name, login, key name | Legitimate interest | Accounts until departure; logs 31 days; `actor` 5 years | None |
| Telemetry and Backups    | ✅ Backups only: titles, `actor` | See activities 1, 8                 | 31 days online; backups up to 60 months | Off-site store / Alertmanager receivers |

**Conclusion:** three activities process personal data: DVF sale rows and names in titles (activity 1), a truncated caller IP kept 31 days (activity 6) and operator data (activity 8); audit logging (3) and backups (7) only carry data of activities 1 and 8. Data subject rights apply. For callers, since a truncated address cannot be linked to a requester, Art. 11 applies (no additional data collected to identify them).
