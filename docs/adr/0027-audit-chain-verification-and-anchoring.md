# ADR-0027: Audit Trail Verified by audit-logger and Anchored Outside the Database

**Status:** Accepted
**Date:** 2026-10
**Related:** [ADR-0051](./0051-mysql-retention-cronjob.md) (market data retention), [ADR-0050](./0050-audit-chain-single-writer-lease.md) (one writer at a time on the chain head)
**Verified by:** `services/audit-logger/tests/unit/domain/audit-chain.spec.ts`, `services/audit-logger/tests/unit/audit-chain/chain-audit.spec.ts`, `services/audit-logger/tests/unit/adapters/s3-anchor-store.spec.ts`, `services/audit-logger/tests/unit/config/chain-audit-container.spec.ts`, `services/audit-logger/tests/db/audit-chain.db.spec.ts`, `services/audit-logger/tests/db/audit-grants.db.spec.ts`, `tests/alerts/run.sh`, `tests/k8s/run-kind.sh`

## Context

audit-logger chains every audit event in MySQL (`audit_events`): `data_hash` is the sha256 of the event and of `previous_hash`, `chain_sequence` is the primary key (`audit-repository.ts`). The chain is the platform's tamper evidence for the audit trail kept for MiFID II (`AUDIT_RETENTION_DAYS`, default 1827 days). Checked on 2026-10-31:

- Nothing verified the chain outside the restore drills.
- **A chain alone does not prove the trail was not rewritten.** Anyone able to write to the audit database can change an event and recompute every later hash: the chain is then valid again. Detection needs a value the writer cannot change afterwards, kept outside the database.
- **Old events expire** (`expires_at`, purged by the `db-retention` CronJob, ADR-0051): a full verification starts from the oldest event left, and the chain has no fixed origin.

## Decision

0. **Scope: the chain records audit, training and DLQ events, not market data.** The six `MarketEvent` topics (candles, trades, tickers, order books) are public inputs already kept 5 years in MySQL and backed up (ADR-0051); chaining them doubled the audit writes and backups.
1. **audit-logger owns the verifier** (`ChainVerifier`, `src/domain/audit-chain.ts`): sequence contiguous, `previousHash` = previous `dataHash`, `dataHash` recomputed from the stored content, anchors matched. Auditors and drills use `chain-cli.js report` (decision 5).
2. **Incremental verification every 15 minutes** (`AUDIT_CHAIN_INTERVAL_MS`, `startJobLoop`), on every replica (read-only checks, idempotent anchors). Each cycle resumes from the last verified point (`audit_chain_state`) and does not re-read earlier events (only `chain-cli report` walks the whole chain), then anchors the verified head: an anchor always vouches for a chain that held. Metrics `audit_chain_broken`, `audit_chain_verified_sequence`, `audit_chain_last_verification_timestamp`, `audit_chain_anchored_sequence`, `audit_chain_last_anchor_timestamp`, `audit_chain_anchoring_enabled`; alerts `AuditChainBroken` (critical, at once), `AuditChainVerificationStale` and `AuditChainAnchoringStale` (warning, 45 min + 15), `AuditChainNotAnchored` (warning).
3. **Anchors in an S3 bucket with Object Lock, compliance mode** (`S3AnchorStore`). One object per anchor, `<AUDIT_ANCHOR_PREFIX>anchors/<sequence>-<hash>.json` (prefix `audit-chain-mysql/`; `audit-chain/` holds the anchors of the chain closed in 2026-12, kept by Object Lock), retained `AUDIT_RETENTION_DAYS`: neither its writer nor the account owner can delete or overwrite it. The anchor date is the object's LastModified, set by S3. A dedicated bucket with its own credentials (put, list, get only), not the backup bucket. The verifier fails on an anchor that does not match its event, on an anchor beyond the last event (events removed), and on an anchor too recent to have expired whose event is gone (events removed before their retention ended).
4. **Losses are acknowledged, never erased.** After a restore from an older backup, the anchors written after the backup no longer match: the operator records the loss (`chain-cli.js acknowledge-loss`), an object in the same locked bucket. Anchors written before it, for the sequences it covers, stop applying; the acknowledgement stays in every report.
5. **Auditors get an exported report, not a route.** `chain-cli.js report` (inside an audit-logger pod) prints a full verification, the anchors and the acknowledged losses as JSON; exit code 1 when the chain is broken. No route is added to `PUBLIC_ROUTES`.
6. **Production requires anchors.** The production overlay sets `AUDIT_ANCHOR_REQUIRED=true`: audit-logger refuses to start without `AUDIT_ANCHOR_BUCKET`, and `deploy.yml` stops before any change when the GitHub environment has no anchor bucket. Elsewhere the chain is verified only and `AuditChainNotAnchored` says so.
7. **The audit tables stay in the `financial_scraper` schema; the grants isolate them** (owner decision, 2026-12-23, issue #4932). audit-logger has no right on the scraper tables, and the user `scraper` has SELECT, INSERT, UPDATE on its own tables only: it had every right on the database, so it could rewrite the trail. Migrations and restores stay common to both.

## Alternatives Considered

| Alternative | Reason for Rejection |
| --- | --- |
| An offline script as the only verifier | Runs only when someone thinks of it; no alert on a broken chain |
| Verify the whole chain on every run | Cost grows with five years of events; the checkpoint makes each run proportional to the new events |
| Chain without external anchors | Detects accidental damage, not a deliberate rewrite by someone with database access |
| RFC 3161 timestamping authority | Independent third-party proof, but an external dependency on the write path; can be added later on top of the bucket |
| Anchors in the encrypted backups only | Whoever controls the backups controls the proof |
| Anchor every event | Every audit write would depend on S3: an outage would block the audit trail |
| Verification route through the gateway | Larger exposed surface and one more API key for an occasional need; the exported report covers it |
| Database-side immutability alone (audit-logger has only SELECT and INSERT on `audit_events`) | Applied, but the database administrator and a restore can still rewrite; does not replace anchors |
| A separate `audit` schema filled by copying the chain | During a rollout or after a rollback, release N-1 keeps writing to the old tables: the chain forks and no longer matches the locked anchors. `GET_LOCK` is server-wide, so migrations would still wait for each other (ADR-0040) |
| A separate `audit` schema by `RENAME TABLE`, with views under the old names | No copy, but a short outage and special cases in grants, retention, backups and restores of older dumps, for an isolation the grants already give |

## Consequences

- A new external dependency (anchor bucket) with its own credentials, retention and cost (about 96 objects a day).
- A rewrite of events younger than the last anchor (up to 15 minutes) is only caught if it happens after the next anchor is written.
- Trust moves to the storage provider's Object Lock and to whoever holds the bucket's write credentials (audit-logger pods): they can add anchors or acknowledgements, never remove one.
- The kind smoke test has no Object Lock store: anchoring is covered by unit tests and a manual check against an S3 emulator (2026-10-31), not by CI end to end.
- Anchor copy (issue #5358, owner decision 2026-12-31): the daily `db-backup` reads the last 72 h of anchors and acknowledged losses of `audit-chain-mysql/` (read only, no new key) and sends one age-sealed tar, `audit-anchors/anchors_<day>.tar.age` (one a day, `--ignore-existing`), to the second backup bucket (`BACKUP_S3_SECONDARY_BUCKET`). The tar keeps each LastModified as file date. A failure or a skipped copy (no anchor bucket, age key or rclone): metric `offsite-secondary-anchors` (`BackupOffsiteCopyFailed`), MySQL backup and job status unaffected. About 3 B2 calls a day (class B at most 1, class C 2).
