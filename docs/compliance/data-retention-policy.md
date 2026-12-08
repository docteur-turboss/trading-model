# Data Retention Policy

> **Effective:** 2026-06 (revised 2026-10 after audit 13.09)  
> **Review:** Annual

## Policy Statement

Data shall be retained only as long as necessary for the purposes for which it is processed, in compliance with applicable financial regulations and data protection law.

## Retention Schedule

| Data Type                                  | System                    | Retention Period                      | Legal Basis                                                            | Deletion Mechanism                                      |
| ------------------------------------------ | ------------------------- | ------------------------------------- | ---------------------------------------------------------------------- | ------------------------------------------------------- |
| **Audit events** (audit, training, DLQ; not market data, kept above in MySQL: ADR-0027) | MongoDB `audit_events`    | **5 years**                           | Record-keeping, traceability                                           | TTL index on the `ttl` field (`AUDIT_RETENTION_DAYS`, default 1827) |
| **Market data** (candles, tickers) | MySQL `financial_scraper` | **5 years** (target)                  | Internal traceability choice (MiFID II record-keeping if an authorised entity operates the platform) | Daily CronJob `db-retention` (`scripts/retention-mysql.sh`, `RETENTION_DAYS`, default 1827; `signals` on `RETENTION_SIGNALS_DAYS` (purge at the end of a Twelve Data contract: ADR-0080); `market_order_books` 180 days in K8s, `RETENTION_ORDER_BOOKS_DAYS`), `signal_documents` 90 days (ADR-0084), out of schema since audit A9 (ADR-0051, DPIA action #2) |
| **Messages in transit**                    | Redis Streams (bus journal) | **Until delivered, 24 h at most** | Operational necessity — routing                                        | Trimmed after 24 h (`XADD MINID`, ADR-0073)             |
| **Dead letter entries**                    | Redis dead streams        | **Until an operator replays or deletes them, 7 days at most** | Operational — messages not delivered after retries | Trimmed after 7 days (`DEAD_LETTER_RETENTION_MS`, `XADD MINID`); `dlq-cli` replay / delete (audit-logger) |
| **Risk state and paper ledger**            | `risk-execution` PVC, `RISK_STATE_DIR` (`state.json`, `paper-ledger.json`, `risk-event-outbox.json`) | **Final orders: the longest of 60 s and `duplicateWindowMs`, then their id only, 7 days** (`SEEN_HORIZON_MS`); kill switch, positions, cash: current state only; ledger: final orders **7 days** (`SEEN_HORIZON_MS`); outbox: events not yet accepted by the bus, capped at 1000 | Pre-trade checks, replay protection, kill-switch state; the `actor` of the kill-switch events (pseudonym, register activity 8) waits in the outbox only | Application purge in `_save` (`pruneFinalOrders`, `state.ts`; ledger: `paper-broker.ts`, at its next write), file replaced at each save that changes it; outbox `MAX_PENDING` (`risk-outbox.ts`) |
| **Model evaluations**                      | `model-evaluator` PVC, `EVALUATIONS_DIR`       | **No limit in code** (one file per symbol and version, never overwritten) | Evidence of the evaluation behind each model admission; no personal data | None: no purge (`file-evaluation-store.ts`) |
| **Model checkpoints**                      | `trader-trainer` PVC, `TRAINER_MODEL_DIR`      | **Last 20 versions per symbol** (`TRAINER_MODEL_RETENTION`, default 20); `.tmp-` leftovers 1 h | Models served to evaluation and trading; no personal data | Replacement: the oldest version is deleted at each save (`_prune` in `file-model-artifact-store.ts`) |
| **SVIDs**                                  | `/run/spire/svid` (spiffe-helper) | **4h TTL** (auto-rotated, ADR-0065)  | Security best practice                                                 | SPIRE Server SVID rotation                              |
| **SPIRE trust bundle**                     | SPIRE datastore (SQLite, ADR-0065) | **168h** (ca_ttl)                    | Security best practice                                                 | SPIRE CA manager                                       |
| **Service tokens**                         | K8s Secrets               | **Until rotated** (on demand, after an incident or an operator leaving) | Security                                                               | Manual rotation via `scripts/rotate-secrets.sh`         |
| **API access logs** (truncated caller IP)  | edge-proxy → Loki         | **31 days**                           | GDPR Art. 6(1)(f) — security of the service                            | Loki retention `744h`                                   |
| **Operational logs**                       | stdout / Promtail → Loki  | **31 days**                           | Operational debugging                                                  | Loki retention `744h`                                   |
| **Prometheus metrics**                     | Prometheus TSDB           | **30 days or 40 GB, whichever comes first** | Operational monitoring                                                 | `--storage.tsdb.retention.time=30d`, `--storage.tsdb.retention.size=40GB` |
| **Traces**                                 | Jaeger (Badger on PVC `jaeger-data`) | **72 hours**               | Operational debugging                                                  | `BADGER_SPAN_STORE_TTL=72h` (ADR-0055)              |
| **Backups** (age-encrypted dumps)          | Local backup dir / off-site S3 | **30 days** (daily, every component); off-site only, audit (`mongodb-audit`) and the MySQL dump `mysql-core`: **12 weeks** (weekly) and **60 months** (monthly) | Disaster recovery; the long tiers cover the 5-year record-keeping of audit events (rows of market candles, trades, order books and signal documents stay in the daily tier only, ADR-0032) | `prune_old` (GFS, `RETENTION_DAYS`, never the newest complete run); off-site: one bucket lifecycle rule per prefix, `daily/` 31 d, `weekly/` 85 d, `monthly/` 1830 d ([BACKUP_DR.md](../deployment/BACKUP_DR.md#off-site-tiers)) |

### Backups and data minimisation

Only the backups of the records kept 5 years go past 30 days (ADR-0032): the audit trail (`mongodb-audit`) and the MySQL dump `mysql-core`, which holds no rows of `market_candles`, `market_order_books`, `signal_documents` (`MYSQL_CORE_EXCLUDED_TABLES`) or `market_trades`. The backups of the model checkpoints and of the SPIRE CA private keys (`spire/keys_*`) are never promoted and are gone after 30 days locally, 31 days off-site. Weekly and monthly `mysql-core` copies taken before `signal_documents` was excluded keep its rows until they expire: the off-site credentials have no delete right (ADR-0033).

- The MySQL dumps taken before ADR-0065 also hold the `spire` database (registration entries and trust bundle, no private key): their monthly copies keep those for 5 years. Low stakes, accepted by ADR-0032. Since ADR-0065 the SPIRE datastore is in the `spire` tar, never promoted (until the contract step drops the `spire` database, the MySQL dump still carries its frozen copy).
- The point-in-time archives (MySQL binlogs, MongoDB oplog slices, ADR-0031) hold every write: they are kept 72 h locally and 3 days off-site, never promoted, and the `.pitr` starting points never go to the weekly or monthly tiers.
- A monthly backup keeps what it contains for up to 60 months after it was taken: an audit event may thus outlive its 5-year retention in the live database by up to 5 years, in an encrypted backup. The 5 years (the MiFID II minimum, if it applies) are a minimum, and the backups hold no personal data beyond the pseudonymous API key name in the audit trail (data processing register, activity 8) and names in document titles (activity 1, `signal_documents` is in `mysql-core`), so this is accepted; a restore of such a backup must not bring back data past its retention: `restore-k8s.sh` runs the `db-retention` purge right after the MySQL restore (`--no-retention` to skip, [BACKUP_DR.md](../deployment/BACKUP_DR.md#rows-past-their-retention-after-a-restore)).

## Financial Regulatory Justification

### MiFID II (Markets in Financial Instruments Directive)

The 5 years are an internal traceability choice: MiFID II does not apply to an unauthorised natural person. It is the justification if an authorised entity operates the platform.

- **Art. 16(6) MiFID II and Art. 72 of Delegated Regulation (EU) 2017/565 — Record-keeping:** investment firms must retain their records for at least **5 years** (a minimum, not a maximum)
- **Application:** If the trading-model platform is used by an investment firm for algorithmic trading decisions, all market data inputs, training records, and agent decision logs must be retained for 5 years

### MAR (Market Abuse Regulation)

- **Art. 16 — Market surveillance:** Requires detection and reporting of suspicious transactions
- **Application:** Training data and agent behavior logs must be retained to demonstrate compliance with market abuse prevention

### GDPR

- **Art. 5(1)(e), storage limitation:** the personal data of the schedule above is bounded: access logs 31 days, Grafana accounts until the operator leaves (at the latest at the quarterly review), document titles 90 days in the live Kubernetes database (up to 60 months in monthly backups).

## Implementation

`db-retention` connects as MySQL user `retention` (SELECT and DELETE on the purged tables only), in Kubernetes only: the compose deployment installs no purge. No `DELETE` lives in a schema migration; `market_trades` is not purged and goes with its table. Operation and alerts: [BACKUP_DR.md](../deployment/BACKUP_DR.md#retention-job). Changing `AUDIT_RETENTION_DAYS` applies to new events only.

### Exceptions

Data may be retained longer if:

- Required by law enforcement or regulatory investigation (legal hold)
- Subject to litigation preservation
- Necessary for the establishment, exercise, or defense of legal claims
