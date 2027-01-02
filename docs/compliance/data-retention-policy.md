# Data Retention Policy

> **Effective:** 2026-06 (revised 2026-10 after audit 13.09)  
> **Review:** Annual

## Policy Statement

Data shall be retained only as long as necessary for the purposes for which it is processed, in compliance with applicable financial regulations and data protection law.

## Retention Schedule

| Data Type                                  | System                    | Retention Period                      | Legal Basis                                                            | Deletion Mechanism                                      |
| ------------------------------------------ | ------------------------- | ------------------------------------- | ---------------------------------------------------------------------- | ------------------------------------------------------- |
| **Audit events** (audit, training, DLQ; not market data, kept above in MySQL: ADR-0027) | MySQL `audit_events`    | **5 years**                           | Record-keeping, traceability                                           | Daily CronJob `db-retention` deletes the events past the expiry audit-logger sets (`AUDIT_RETENTION_DAYS`, default 1827) |
| **Market data** (candles, tickers) | MySQL `financial_scraper` | **5 years** (target)                  | Internal traceability choice (MiFID II record-keeping if an authorised entity operates the platform) | Daily CronJob `db-retention` (`scripts/retention-mysql.sh`, `RETENTION_DAYS`, default 1827; `signals` on `RETENTION_SIGNALS_DAYS` (purge at the end of a Twelve Data contract: ADR-0080); `market_order_books` 180 days in K8s, `RETENTION_ORDER_BOOKS_DAYS`), `signal_documents` 90 days (ADR-0084), (ADR-0051) |
| **Messages in transit**                    | Redis Streams (bus journal) | **Until delivered, 24 h at most** | Operational necessity — routing                                        | Trimmed after 24 h (`XADD MINID`, ADR-0073)             |
| **Dead letter entries**                    | Redis dead streams        | **Until an operator replays or deletes them, 7 days at most** | Operational — messages not delivered after retries | Trimmed after 7 days (`DEAD_LETTER_RETENTION_MS`, a code constant, not a setting; `XADD MINID`); `dlq-cli` replay / delete (audit-logger) |
| **Risk state and paper ledger**            | `risk-execution` PVC, `RISK_STATE_DIR` (`state.json`, `paper-ledger.json`, `portfolio-daily.json`, `risk-event-outbox.json`, `risk-notice-outbox.json`, `sectors.json`) | **Daily statement (`portfolio-daily.json`): one row of totals per UTC day, no limit: kept from the first day, never purged**; **final orders: the longest of 60 s and `duplicateWindowMs`, then their id only, 7 days** (`SEEN_HORIZON_MS`); kill switch, positions, cash: current state only; sector table (`sectors.json`): current state only, replaced at each successful read of the scraper registry; ledger: final orders **7 days** (`SEEN_HORIZON_MS`); outbox: events not yet accepted by the bus, capped at 1000 per file | Pre-trade checks, replay protection, kill-switch state; the `actor` of the kill-switch events (pseudonym, register activity 8) waits in the outbox files only | Application purge in `_save` (`pruneFinalOrders`, `state.ts`; ledger: `paper-broker.ts`, at its next write), file replaced at each save that changes it; outbox `MAX_PENDING` (`risk-outbox.ts`) |
| **Model checkpoints**                      | `trader-trainer` PVC, `TRAINER_MODEL_DIR`      | **Last 20 versions per symbol** (`TRAINER_MODEL_RETENTION`, default 20); `.tmp-` leftovers 1 h | Models served to evaluation and trading; no personal data | Replacement: the oldest version is deleted at each save (`_prune` in `file-model-artifact-store.ts`) |
| **SVIDs**                                  | `/var/run/secrets/spiffe.io` (CSI volume) | **1h** (auto-rotated, ADR-0011)  | Security best practice                                                 | cert-manager CSI driver                                 |
| **SPIFFE CA**                              | Secret `spiffe-ca` | **5 years** (renewed 90 days before) | Security best practice                                                 | cert-manager                                           |
| **Service tokens**                         | K8s Secrets               | **Until rotated** (on demand, after an incident or an operator leaving) | Security                                                               | Manual rotation via `scripts/rotate-secrets.sh`         |
| **API access logs** (truncated caller IP)  | edge-proxy → Loki         | **31 days**                           | GDPR Art. 6(1)(f) — security of the service                            | Loki retention `744h`                                   |
| **Operational logs**                       | stdout / Alloy → Loki  | **31 days**                           | Operational debugging                                                  | Loki retention `744h`                                   |
| **Prometheus metrics**                     | Prometheus TSDB           | **K8s 35 days or 40 GB, staging-local 35 days or 15 GB, compose 30 days or 10 GB** (size or time, whichever comes first) | Operational monitoring                                                 | `retention` / `retentionSize` (`monitoring-values.yaml`), `--storage.tsdb.retention.*` (compose) |
| **Traces**                                 | Jaeger (Badger on PVC `jaeger-data`) | **72 hours**               | Operational debugging                                                  | `BADGER_SPAN_STORE_TTL=72h` (ADR-0055)              |
| **Backups** (age-encrypted dumps)          | Local backup dir / off-site S3 | **30 days** (daily, every component); off-site only, the MySQL dump `mysql-core` (audit trail included): **12 weeks** (weekly) and **60 months** (monthly), then kept as long again as noncurrent versions (at most 170 days and about 10 years) | Disaster recovery; the long tiers cover the 5-year record-keeping of audit events (rows of market candles, order books and signal documents stay in the daily tier only, ADR-0032) | `prune_old` (GFS, `RETENTION_DAYS`, never the newest complete run); off-site: one bucket lifecycle rule per prefix, `daily/` 30 d, `weekly/` 85 d, `monthly/` 1830 d ([BACKUP_DR.md](../deployment/BACKUP_DR.md#off-site-tiers)) |

### Backups and data minimisation

Checkpoints are never promoted (30 days locally and off-site), nor are point-in-time archives (72 h locally, 3 days off-site). Copies taken before a table was excluded keep it until they expire: the off-site credentials have no delete right (ADR-0033).

- A monthly backup may keep an audit event up to about 10 years off-site, past its live retention, encrypted (noncurrent versions, ADR-0033). Accepted: the 5 years are a minimum, and the only personal data is the pseudonymous `actor` (register activity 8).
- A restore must not bring back data past its retention: `restore-k8s.sh` runs the purge after the MySQL restore ([BACKUP_DR.md](../deployment/BACKUP_DR.md#rows-past-their-retention-after-a-restore)).

## Financial Regulatory Justification

### MiFID II (Markets in Financial Instruments Directive)

The 5 years are an internal choice: MiFID II does not apply to an unauthorised natural person, only if an authorised entity operates the platform.

- **Art. 16(6) MiFID II and Art. 72 of Delegated Regulation (EU) 2017/565 — Record-keeping:** investment firms must retain their records for at least **5 years** (a minimum, not a maximum)

### GDPR

- **Art. 5(1)(e), storage limitation:** the personal data of the schedule above is bounded: access logs 31 days, Grafana accounts until the operator leaves (at the latest at the quarterly review), document titles 90 days in the live Kubernetes database (30 days off-site in the daily backup tier; copies made before the #3525 exclusion expire on their own).

## Implementation

`db-retention` connects as MySQL user `retention` (SELECT and DELETE on the purged tables only), in Kubernetes only: the compose deployment installs no purge. No `DELETE` lives in a schema migration. Operation and alerts: [BACKUP_DR.md](../deployment/BACKUP_DR.md#retention-job). Changing `AUDIT_RETENTION_DAYS` applies to new events only.

### Exceptions

Data may be retained longer if:

- Required by law enforcement or regulatory investigation (legal hold)
- Subject to litigation preservation
- Necessary for the establishment, exercise, or defense of legal claims
