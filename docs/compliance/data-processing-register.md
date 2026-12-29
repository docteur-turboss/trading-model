# Data Processing Register — Art. 30 GDPR

> **Registered as of:** 2026-10 (revised after audit 13.09)  
> **Review cadence:** Quarterly, and on every change to a data store, a retention setting or the external entry point

## Controller (Art. 30(1)(a))

| Field                       | Value                                                                                       |
| --------------------------- | ------------------------------------------------------------------------------------------- |
| **Controller**              | `docteur-turboss` (GitHub account of the project owner), natural person operating the platform; no registered company, so no registration number. Identity and postal address are given on request at the contact address below |
| **Contact**                 | rgpd@horus-turboss.fr |
| **Representative (Art. 27)**| Not applicable when the controller is established in the EU                                 |
| **Data Protection Officer** | Not designated. Art. 37 requires one only for public bodies, large-scale regular monitoring or large-scale special categories: none applies. This register is kept regardless of the Art. 30(5) threshold |

## Overview

This register documents the processing activities of the trading-model platform, as required by Article 30 GDPR.

**Personal data in scope:** no end-user accounts, cookies or tracking. Personal data: truncated caller IPs (activity 6; pseudonymized, not anonymous), operator data (8), DVF rows and names in titles (1); activities 3 and 7 only carry data of 1 and 8. Others: machine-generated data only.

---

## Processing Activity 1: Market Data Ingestion

| Field                    | Value                                                                                                                             |
| ------------------------ | --------------------------------------------------------------------------------------------------------------------------------- |
| **Purpose**              | Ingest financial market data (OHLCV candles, order books, tickers) for algorithmic trading agent training and backtesting |
| **Data categories**      | Trading symbols (e.g., BTCUSDT), numeric price/volume data, timestamps, market identifiers; DVF sale rows (memory only), document titles. Data subjects: parties to property sales, public persons named in titles                                        |
| **Personal data**        | Indirect personal data of DVF sale rows (address, parcel, coordinates, price), read in memory, never stored (legitimate interest, Art. 6(1)(f): market statistics; public data under decree 2018-1350; information: Art. 14(5)(b); safeguards: median from 11 sales (k ≥ 11), no row persisted, no re-identification). Titles in `signal_documents` may name public persons (same basis) |
| **Offence data (Art. 10)** | `sec-litigation-releases` only: its titles, descriptions and links may name prosecuted persons. **Processing**: read in memory at each collection to match the names of listed assets (`entityNames`) and set the event type `litigation`; no person is searched for, extracted, profiled or targeted. **Purpose**: statistics on financial assets, never a decision about a person. **Storage**: no title, description or link path (what is kept: System, below). **Position of the controller** (2026-12-23, issue #4850): the source is kept for this transient processing only, on the Art. 6(1)(f) basis above, because the offence data is incidental, already published by the source and not kept in readable form. **Limit**: Art. 10 also requires control by an official authority or an authorisation in law. The controller is not an official authority, and no category of art. 46 of the French Data Protection Act (loi n° 78-17) clearly covers this processing (5° covers re-users of court decisions, not press releases or news). No lawyer has reviewed this position. Storing nominative content, searching for a person or adding a source of this kind requires a new decision; if the position is found untenable, the source is removed |
| **Recipients**           | Internal: trader-trainer, model-evaluator, decision-consumer, risk-execution; API clients through the api-gateway |
| **Transfers outside EU** | None. Market data is **received** from the Binance public API (Cayman Islands), nothing sent. Signal sources: the User-Agent `automated news analysis <SIGNAL_CONTACT_EMAIL>`, the API keys of EIA (`SIGNAL_KEY_EIA`), FRED (`SIGNAL_KEY_FRED`), Twelve Data (`SIGNAL_KEY_TWELVEDATA`) and CourtListener (`SIGNAL_KEY_COURTLISTENER`) and the collector IP reach the sources of [Third-Party DPAs](third-party-dpas.md#signal-sources-adr-0036), most in the United States (Twelve Data seat not verified, treated the same). `SIGNAL_CONTACT_EMAIL` is a project alias, never a person's e-mail, kept out of the repository: no personal data is sent, no Art. 44 transfer |
| **Retention period**     | 1827 days (5 years, record-keeping, see [Data Retention Policy](data-retention-policy.md)): daily CronJob `db-retention` (`scripts/retention-mysql.sh`, `RETENTION_DAYS`; `signals` on `RETENTION_SIGNALS_DAYS`; `market_order_books` 180 days, `RETENTION_ORDER_BOOKS_DAYS`), ADR-0051. The scheduled purge exists in Kubernetes only: the compose deployment installs none |
| **Technical measures**   | mTLS (SPIFFE SVIDs), disk encryption planned, not in place ([Encryption at Rest](../deployment/ENCRYPTION_AT_REST.md)), age-encrypted backups, RBAC service accounts                                               |
| **System**               | financial-scraper → MySQL (market_candles, market_tickers, market_order_books, market_trade_bars, signals, signal_documents). `signals` holds numeric observations of the sources of [Third-Party DPAs](third-party-dpas.md#signal-sources-adr-0036) (DVF: median price per m² and count only, from at least 11 sales of its type); `signal_documents` (ADR-0084) holds title, URL, dates, hashes and enrichment result, never a body or an author name (a title may name public persons; `sec-litigation-releases`, whose titles may name prosecuted persons, is stored with an empty title, the URL origin only, no title hash, and an `id` hashed from the source and the article guid or URL, recomputable from the public source so pseudonymised data kept 90 days for replay idempotence; no title or path is stored), purged after 90 days in Kubernetes (no purge in compose; so are the `gdelt-legal-news` documents stored before the source was removed, #5020, no migration), not served by the API |

## Processing Activity 2: Message Routing

| Field                    | Value                                                                                                     |
| ------------------------ | --------------------------------------------------------------------------------------------------------- |
| **Purpose**              | Inter-service publish/subscribe with delivery retries; undeliverable messages go to the dead-letter queue |
| **Data categories**      | Message payloads (JSON), metadata (topic, publisher identity, timestamps, correlation IDs), delivery status |
| **Personal data**        | None                                                                                                      |
| **Recipients**           | Internal platform services only                                                                           |
| **Transfers outside EU** | None — all services are self-hosted                                                                       |
| **Retention period**     | payloads journaled 24 h in Redis Streams (`JOURNAL_RETENTION_MS` = 24 h, a code constant, not a setting; `XADD … MINID` trim; AOF; one ACL user per service, ADR-0073), no personal data by design. Dead letters stay in the dead streams until an operator replays or deletes them, 7 days at most (`DEAD_LETTER_RETENTION_MS`, a code constant; `XADD … MINID` trim) |
| **Technical measures**   | mTLS between services (databases: MySQL and Redis require TLS), payload sanitization, deduplication                                                      |
| **System**               | bus library in the bus services (Redis Streams journal, consumed in process) → dead streams (Redis)                                   |

## Processing Activity 3: Audit Logging

| Field                    | Value                                                                                                            |
| ------------------------ | ---------------------------------------------------------------------------------------------------------------- |
| **Purpose**              | Hash-chained audit trail of service events, decisions and errors, for traceability                               |
| **Data categories**      | Service event metadata (publisher identity, message ID, topic, correlation ID, timestamp), payload snapshots     |
| **Personal data**        | None, except the operator pseudonym in `actor` of `dlq.*` events and in chain-loss acknowledgements (activity 8)                                          |
| **Recipients**           | Internal: operators (read-only, via api-gateway), compliance (MySQL queries)                                   |
| **Transfers outside EU** | None                                                                                                             |
| **Retention period**     | 1827 days (5 years): `expires_at` set at insert from `AUDIT_RETENTION_DAYS`, purged by `db-retention`                          |
| **Technical measures**   | Append-only hash chain verified every 15 min and anchored (ADR-0027), disk encryption planned, not in place ([Encryption at Rest](../deployment/ENCRYPTION_AT_REST.md)), age-encrypted backups                                   |
| **System**               | audit-logger → MySQL (`audit_events`)                                                                          |

## Processing Activity 4: Workload Identity (SPIFFE SVIDs)

| Field                    | Value                                                                                                                          |
| ------------------------ | ------------------------------------------------------------------------------------------------------------------------------ |
| **Purpose**              | SPIFFE workload identity (SVID issuance/rotation) for mTLS between all platform services                                 |
| **Data categories**      | Service identities (service names, namespaces, service accounts), short-lived X.509 SVIDs, trust bundle                       |
| **Personal data**        | None — service identities only                                                                                                 |
| **Recipients**           | All platform services (SVIDs mounted by the cert-manager CSI driver)                                                        |
| **Transfers outside EU** | None                                                                                                                           |
| **Retention period**     | SVIDs: 1h (auto-rotated, ADR-0011). SPIFFE CA: 5 years                         |
| **Technical measures**   | Certificates mounted by the cert-manager CSI driver, short-lived SVIDs, automatic rotation                                               |
| **System**               | cert-manager → CSI driver (CA in the Secret `spiffe-ca`)                                                         |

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
| **Balancing test (Art. 5(2))** | Interest: detect abuse and diagnose public API failures. Necessity: truncated IP, path and status are the minimum; no User-Agent, query string or full IP, 31 days only. Expectations: API callers expect access logs; the [privacy notice](privacy-notice.md) says so |
| **Recipients**           | Internal: operators (Grafana/Loki)                                                                                 |
| **Transfers outside EU** | None — Loki is self-hosted                                                                                         |
| **Retention period**     | 31 days (Loki `retention_period: 744h`)                                                                            |
| **Technical measures**   | K8s ingress controller: access log disabled (`disable-access-log`, KUBERNETES.md prerequisite): no full IP, User-Agent or Referer on the node; node-level `error_log` rotated at 7 days or less. The edge-proxy takes the caller IP from `X-Forwarded-For` only when the connection comes from a pod CIDR (`edgeProxy.podCidr` of the Helm chart values). Truncation in nginx before the log line is written (`log_format anonymized`, `deploy/helm/trading-model/files/edge-proxy/default.conf`); its error log cannot be truncated, so `error_log /dev/stderr crit;` keeps `client: <IP>` lines out; the gateway forwards only an anonymized `X-Forwarded-For` and drops `X-Real-IP` |
| **System**               | edge-proxy (stdout) → Alloy → Loki                                                                              |

## Processing Activity 7: Operational Telemetry and Backups

| Field                    | Value                                                                                                              |
| ------------------------ | ------------------------------------------------------------------------------------------------------------------ |
| **Purpose**              | Monitoring, tracing, alerting; disaster recovery                                                                   |
| **Data categories**      | Service logs, metrics, traces (pod addresses, service names); database dumps of activities 1–4                     |
| **Personal data**        | None in logs, metrics and traces (IPs truncated, sensitive keys redacted). Backups hold none in activities 2 and 4; those of activity 1 hold the document titles (`signal_documents`: 90 days in the database, 30 days off-site in the daily tier only; copies made before its exclusion from `mysql-core`, #3525, expire on their own, at most 120 months); the audit trail (activity 3) carries the pseudonymous API key name `actor` (activity 8) |
| **Recipients**           | Internal: operators. Alerts: Discord, Pushover, healthchecks.io dead man's switch (alert names, labels, descriptions and runbook links only). Backups: off-site S3 store, age-encrypted before upload. Audit anchors: S3 Object Lock bucket (chain head hashes, and chain-loss acknowledgements with the operator pseudonym, activity 8). Sheets: `third-party-dpas.md` |
| **Transfers outside EU** | Depends on the region of the off-site S3 store, of the audit-anchor bucket and on the alert providers: Discord and Pushover in the United States (SCCs; Discord also DPF), healthchecks.io in the EU, Backblaze (second backup bucket of staging) a US provider with the bucket in the EU (SCCs and DPF; ciphertext only) — sheets of `third-party-dpas.md`. Requirement: backup bucket in an EU region (`BACKUP_S3_ALLOWED_REGIONS`, checked by `deploy.yml`); the audit-anchor bucket uses the same list, checked by `deploy.yml` (also when the existing `audit-anchor-s3` Secret is kept), but a region outside it only raises a warning there |
| **Retention period**     | Loki: 31 days. Prometheus: [Data Retention Policy](data-retention-policy.md). Jaeger: 72 hours (Badger on the PVC `jaeger-data`, `BADGER_SPAN_STORE_TTL`, ADR-0055). Backups (ADR-0032): 30 days locally (`RETENTION_DAYS`, dailies only); off-site daily 30 days, plus for the audit trail and the MySQL dump `mysql-core` (no rows of `market_candles`, `market_order_books`, `signal_documents`) weekly 12 weeks and monthly 60 months, then as long again as noncurrent versions (at most 170 days and about 10 years; bucket lifecycle rules per prefix) |
| **Technical measures**   | disk encryption planned, not in place ([Encryption at Rest](../deployment/ENCRYPTION_AT_REST.md)), age encryption of every dump before it is written, only `.age` files copied off-site             |
| **System**               | Alloy → Loki, Prometheus, Jaeger, Alertmanager; `db-backup` CronJob / `scripts/backup*.sh`                      |

## Processing Activity 8: Operator Access

| Field                    | Value                                                                                                              |
| ------------------------ | ------------------------------------------------------------------------------------------------------------------ |
| **Purpose**              | Authenticate operators to Grafana and attribute DLQ deletions and replays, audit chain-loss acknowledgements, and kill switch actions, to an operator (ADR-0063, ADR-0059, ADR-0073)            |
| **Data categories**      | Grafana account created at first OIDC login (scopes `openid email profile`: e-mail, name, login); Grafana login log lines (logger `context`: login; the remote address is masked by a alloy `replace` stage before Loki, ADR-0063 §6); operator pseudonym as `actor` of `dlq.*` audit events (`<operator>` argument of the audit-logger `dlq-cli`) and API key name as `actor` of `kill_switch.*` risk events (risk-execution); operator pseudonym in the reason of a chain-loss acknowledgement (`<operator>` argument of the audit-logger `chain-cli acknowledge-loss`) |
| **Data subjects**        | Operators                                                                                                          |
| **Legal basis**          | Legitimate interest (Art. 6(1)(f)): security and traceability of operator actions                                  |
| **Balancing test (Art. 5(2))** | Interest: know who did what on Grafana, DLQ, audit chain and kill switch. Necessity: an account is needed to log in; `actor` is a pseudonym and the mapping stays outside the system. Reasonable expectations: operators know their actions are attributed, and the [privacy notice](privacy-notice.md) says so |
| **Recipients**           | Internal: operators (Grafana/Loki, audit trail via api-gateway). Third parties: the OIDC identity provider and the audit-anchor bucket provider (chain-loss acknowledgements) |
| **Transfers outside EU** | The regions of the identity provider and of the audit-anchor bucket (EU list, activity 7) are the operator's choice: see their sheets in `third-party-dpas.md` |
| **Retention period**     | Grafana accounts (PVC `grafana` in Kubernetes, volume `grafana-data` in compose): deleted when the operator leaves, at the latest at the quarterly Grafana account review. Login logs: 31 days (Loki). `actor`: 1827 days in the immutable audit chain; before delivery, in `risk-event-outbox.json` and `risk-notice-outbox.json` of the risk-execution PVC (up to 1000 events each, removed once the bus accepts them). Chain-loss acknowledgements: under Object Lock in the audit-anchor bucket for `AUDIT_RETENTION_DAYS` (1827 days). Neither is erased on request (Art. 17(3)(b) when a record-keeping obligation applies, otherwise (e)) |
| **Technical measures**   | Key names and the `dlq-cli` and `chain-cli` `<operator>` must be pseudonyms (`op-01`, ADR-0059); the mapping to a person is kept outside the system, so erasing an operator means destroying its mapping row, never touching the chain or the bucket. Viewer role by default, `GRAFANA_OIDC_ALLOWED_DOMAINS` |
| **System**               | Grafana (PVC `grafana`, compose volume `grafana-data`), Alloy → Loki, audit-logger → MySQL, audit-anchor S3 bucket            |

For callers, since a truncated address cannot be linked to a requester, Art. 11 applies (no additional data collected to identify them).
