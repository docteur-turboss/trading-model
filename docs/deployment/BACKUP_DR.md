# Backup & Disaster Recovery

```bash
NS=trading-model-staging
```

## Overview

CI restores the backups for real: the `k8s` job drill
([Backup Verification](#backup-verification-cicd)). Compose has no backup:
disposable stack, no reference data.

## Data Classification

| Data Store                    | Service                                       | Criticality | RPO (actual)           | RTO Target |
| ----------------------------- | --------------------------------------------- | ----------- | ---------------------- | ---------- |
| MySQL `financial_scraper`     | financial-scraper, audit-logger (`audit_events`, `audit_chain_state`) | Critical    | 1 h (binlog archive every 30 min; point in time over the last 72 h) | 4 hours    |
| Trained agents                | trader-trainer (checkpoint files)             | Medium      | 1 h (tar every 30 min) | 1 hour     |
| `risk-execution-pvc` (`state.json`, `paper-ledger.json`, `portfolio-daily.json`: daily statement, kept without limit) | risk-execution (kill switch, orders, positions; paper ledger, ADR-0064) | High | 1 h (dumped every 30 min, K8s only; `--until` restores the newest run at or before the instant) | 1 hour (a missing state starts with the kill switch on until an operator re-arms) |
| SOPS age keys (`SOPS_AGE_KEY`) | `deploy.yml`: decrypt `deploy/k8s/overlays/<env>/secrets.enc.yaml` ([secrets.md](secrets.md)) | Critical | Never in the cluster: password manager and GitHub environment secret | None (nothing to restore) |
| Redis                         | bus journal and dead streams (ADR-0073), readiness | High (journal), Low (rest) | Not backed up: journal protected by AOF only | Journal not rebuildable; rest rebuilt |
| Loki (access and operational logs) | edge-proxy, Alloy-collected services | Low (security evidence kept 31 days) | Not backed up | Rebuilt |
| Prometheus TSDB               | Prometheus | Low | Not backed up | Rebuilt |
| Grafana (dashboards, datasources, local DB) | Grafana | Low | Not backed up | Rebuilt |

The RTO above is the **data-store RTO** (rebuild from backups). The
service-tier RTO (restart with intact data) is in the
[Business Continuity Policy](../compliance/business-continuity-policy.md) § 2.2.
Exercises and drill timings: [DR Exercise Log](../compliance/dr-exercise-log.md).

**Redis journal** (risk accepted in ADR-0073, issue #3182): no alert fires on a
total loss (`JournalEntriesTrimmed` only counts the 24 h trim): republish from
the publishers' sources.

**Observability stores**: dashboards and alert rules come back from git; state
created only in the Grafana UI (accounts, UI edits, annotations) is lost.

## Automated Backup System

### Kubernetes

The CronJob `db-backup` (`deploy/k8s/jobs/backup-cronjob.yaml`) runs daily at
2:00 AM with the `backup-tools` image and the `backup-scripts` ConfigMap.

`checkpoints` and `risk` are dumped by the CronJob
`db-backup-volumes` at minutes 5 and 35 into `staging/` on `backup-data`;
`db-backup` takes into its run the dumps staged less than 4 h before
(ADR-0094), and `db-backup-incremental` both, staged less than 30 min
before.

```bash
# Manual run
kubectl --as=trading-model-deployer create job --from=cronjob/db-backup-volumes db-backup-volumes-manual
kubectl wait --for=condition=complete job/db-backup-volumes-manual --timeout=15m
kubectl --as=trading-model-deployer create job --from=cronjob/db-backup db-backup-manual
```

The job fails (and its alerts fire) without an age recipient
(`BACKUP_REQUIRE_ENCRYPTION=true`), without a successful off-site copy
(`BACKUP_REQUIRE_OFFSITE=true`), or when a component cannot be found or dumped.
Each dump also records its point-in-time starting point (`*.pitr.age`).

#### Point-in-time archives (ADR-0031)

The CronJob `db-backup-incremental` runs `scripts/backup-incremental-k8s.sh`
at minutes 15 and 45
([ADR-0031](../adr/0031-point-in-time-recovery-hourly-archives.md)). **RPO:
1 h** for MySQL (`mysql/binlog/<server_uuid>/`) and for the trainer
checkpoints and the risk-execution state (a run of their own, with its manifest).

- A binlog purged (MySQL keeps them 4 days) before being archived is a failure (`backup_last_status{…,run="incremental"} 0`):
  restore `--until` across the gap is refused
  ([Point-in-time chain broken](#point-in-time-chain-broken)).
- Every run sends again every archive still on the volume, so a failed off-site
  copy is caught up by the next one.

```bash
kubectl --as=trading-model-deployer create job --from=cronjob/db-backup-incremental db-backup-incremental-manual
```

### Components Backed Up

| Component                                  | Method                                                         | Consistency                       |
| ------------------------------------------ | -------------------------------------------------------------- | --------------------------------- |
| MySQL, every non-system database (`financial_scraper`, audit trail included) | `mysqldump --databases … --single-transaction --set-gtid-purged=OFF` | Transaction-consistent snapshot |
| Trainer checkpoints                        | `tar czf` of `/data/checkpoints/`                              | Filesystem snapshot               |
| `mysql-core` (tiers `weekly/`, `monthly/`) | MySQL dump without candles, order books and `signal_documents` | Transaction-consistent snapshot |
| risk-execution state (K8s)                 | `tar czf` of `/data/risk-execution/*.json`; restored with the pod stopped | Per file (each written by rename): the two files can differ by one fill |

The `mysql` system schema is not dumped; users come from the deployment.
Every dump is streamed through `age` before it touches a disk (`.age` files):
[Encryption at Rest](ENCRYPTION_AT_REST.md#backups-age).

### Run manifest

A dump that fails half-way is still a valid `age` file, so `write_dump`
(`scripts/backup-lib.sh`) writes to `<file>.partial` and renames only a
complete dump; a restore never reads a `.partial`. Each run ends with
`manifests/manifest_<TIMESTAMP>.json(.age)` listing the dumps that succeeded
(none succeeded: no manifest; manifest not written: the run fails,
`backup_last_status{component="manifest"} 0`).

Each entry has `component`, `path`, `size`, `sha256`. `component` is the restore unit: `mysql`,
`mysql-core`, `checkpoints`, `risk`. `path` is relative to
`BACKUP_DIR`, `size` is the encrypted file, `sha256` the decrypted content.
One run per restore, so that components of different nights are never mixed
(issue #330, `tests/backup/backup-partial.test.sh`).

**Selection rule** (`select_common_run` then `resolve_backup`, both restore scripts):

| Invocation | Backup restored for each requested component |
| ---------- | -------------------------------------------- |
| no `--timestamp` (`latest`), `checkpoints`, `risk` | the newest run that lists it (at or before `--until`), whatever the other components take: they depend on no other store, and a `risk` state as old as the MySQL dump would hold stale orders and positions. After a lost or emptied volume, pass `--until <instant of the loss>`: later runs hold the new volume |
| no `--timestamp` (`latest`), other components | ONE run for all of them: the newest whose manifest lists every one of them; its timestamp is printed. A run missing a component (that dump failed) or whose listed file is gone is skipped. No such run: exit 1, nothing touched. Files without manifest are never picked: with no manifest at all the restore refuses |
| no `--timestamp`, `--allow-mixed-runs` | the previous rule, on purpose: each component from the newest run whose manifest lists it, one warning per component naming its run. components may then come from different nights: last resort only |
| `--timestamp <ts>`, run with manifest | that run; refused (exit 1) when its manifest does not list the component |
| `--timestamp <ts>`, run without manifest | refused (exit 1): runs without a manifest are no longer restorable |

Before anything is written (also with `--dry-run`), every file is checked
against its manifest entry (size, then sha256 of the decrypted content), and a
MySQL dump must end with `-- Dump completed on …`. Reading the manifests needs
`BACKUP_AGE_IDENTITY`, dry runs included. A refused component is a failed step
(exit 1); the others are still restored. An unreadable or corrupt manifest
(wrong key, truncated, hand-edited, path outside `BACKUP_DIR`) is never skipped
and `latest` never falls back past it: restore an older run with
`--timestamp <ts>`.

### Off-site Storage (mandatory in Kubernetes)

`BACKUP_S3_BUCKET` copies each run's encrypted files and manifest to any
S3-compatible store; without `BACKUP_AGE_RECIPIENTS` the copy is refused. The
Secret `trading-model-backup-s3` holds `BACKUP_S3_BUCKET`, `AWS_ACCESS_KEY_ID`,
`AWS_SECRET_ACCESS_KEY`, `AWS_REGION`, and for a non-AWS store `S3_ENDPOINT` and
`S3_PROVIDER`. `deploy.yml` writes it from the GitHub environment
(`BACKUP_S3_*`, region required on AWS); without them, an existing Secret is kept.

### Off-site immutability

ADR-0033 (issue #326): whoever takes the namespace holds the bucket
credentials, and must not be able to delete the off-site copies.

1. **Object Lock, compliance mode, default retention 30 days**: at
   least `RETENTION_DAYS`, at most the 30 days of the `daily/` lifecycle rule.
   Governance mode is refused.
2. **Credentials without delete right.** Policy for
   `BACKUP_S3_BUCKET=s3://trading-backups/prod` (AWS; same actions on MinIO
   and most S3-compatible stores):

   ```json
   {"Version": "2012-10-17", "Statement": [
     {"Sid": "Write", "Effect": "Allow",
      "Action": ["s3:PutObject", "s3:GetObject"],
      "Resource": "arn:aws:s3:::trading-backups/prod/*"},
     {"Sid": "ListAndCheck", "Effect": "Allow",
      "Action": ["s3:ListBucket", "s3:GetBucketLocation", "s3:GetBucketObjectLockConfiguration", "s3:GetLifecycleConfiguration"],
      "Resource": "arn:aws:s3:::trading-backups"},
     {"Sid": "NeverDelete", "Effect": "Deny",
      "Action": ["s3:DeleteObject", "s3:DeleteObjectVersion", "s3:PutBucketObjectLockConfiguration",
                 "s3:PutObjectRetention", "s3:PutObjectLegalHold", "s3:BypassGovernanceRetention",
                 "s3:PutLifecycleConfiguration", "s3:PutBucketVersioning", "s3:PutBucketPolicy", "s3:DeleteBucket"],
      "Resource": ["arn:aws:s3:::trading-backups", "arn:aws:s3:::trading-backups/*"]}
   ]}
   ```

   Bucket settings are changed with other, admin credentials, never stored in
   the cluster nor in the GitHub environment. Restores (`fetch-offsite.sh`)
   only need `s3:ListBucket` and `s3:GetObject`.
3. **Set up at creation.** Object Lock needs versioning, and is enabled when
   the bucket is created (`--object-lock-enabled-for-bucket`; MinIO
   `mc mb --with-lock`). AWS can also enable it on an existing versioned
   bucket; most other providers cannot, so create a new bucket there:

   ```bash
   aws s3api create-bucket --bucket trading-backups --object-lock-enabled-for-bucket \
     --create-bucket-configuration LocationConstraint=eu-west-3   # add --endpoint-url for MinIO, Scaleway, OVH...
   aws s3api put-object-lock-configuration --bucket trading-backups --object-lock-configuration \
     '{"ObjectLockEnabled":"Enabled","Rule":{"DefaultRetention":{"Mode":"COMPLIANCE","Days":30}}}'
   aws s3api get-object-lock-configuration --bucket trading-backups
   ```

   A compliance retention cannot be shortened, nor the objects deleted before
   it ends, even by the account owner: try the settings on a test bucket
   first.

**Deploy checks.** `deploy.yml` runs them before applying anything; in
`production` a problem is an `::error::`, elsewhere a `::warning::`.

- `scripts/backup-bucket-check.sh`: Object Lock (compliance, `RETENTION_DAYS`
  to 30 days), lifecycle rules, and bucket region in
  `BACKUP_S3_ALLOWED_REGIONS` ([ENV.md](ENV.md)), read with the GitHub
  environment's credentials, or else those of the `trading-model-backup-s3`
  Secret. `deploy.yml` checks `AUDIT_ANCHOR_REGION` against the EU
  regions (warning only, never blocking).
- `scripts/backup-config-check.sh` (issue #331): refuses a production deploy
  without age recipients (variable `BACKUP_AGE_RECIPIENTS` or ConfigMap
  `backup-encryption`), off-site bucket (variable or Secret) or
  `BACKUP_S3_SECONDARY_BUCKET` (variable, or key of the Secret only when
  `BACKUP_S3_BUCKET` is unset).

**Fallbacks** (GitHub environment variables): `BACKUP_S3_IMMUTABILITY_CHECK=warn`
downgrades the immutability error while the bucket is set up (`enforce` makes a
staging deploy fail too; without a value: `enforce` in production, `warn` elsewhere, never skipped), and
`BACKUP_S3_SECONDARY_CHECK=warn` the missing second bucket (emergency only).

### Retention

Grandfather-father-son (ADR-0032), applied by `prune_old` and by the
off-site layout (`scripts/backup-lib.sh`):

| Tier | Run kept | Components | `backup-data` (CronJob) | Off-site |
| ---- | -------- | ---------- | ----------------------- | -------- |
| daily | every run | all | 30 days (`RETENTION_DAYS`); `checkpoints` and `risk` (copies every 30 min): beyond 72 h, first copy of each day only (`RETENTION_VOLUME_COMPONENTS`) | `daily/`, 30 days |
| weekly | first complete run of each ISO week (Monday's, normally) | `mysql-core` | no (`RETENTION_WEEKLY_WEEKS=0`) | `weekly/`, 85 days (12 weeks) |
| monthly | first complete run of each calendar month | `mysql-core` | no (`RETENTION_MONTHLY_MONTHS=0`) | `monthly/`, 1830 days (60 months) |

- Age comes from the timestamp in the file name, never from the mtime. Only
  complete runs (manifest and file present) are promoted, and the newest
  complete run of each component is never deleted, whatever its age.
- Variables: `RETENTION_DAYS` (default 30), `RETENTION_WEEKLY_WEEKS` and
  `RETENTION_MONTHLY_MONTHS` (long tiers on the volume, default 0; the 100Gi
  `backup-data` PVC is sized for dailies only), `RETENTION_LONG_COMPONENTS`
  (default `mysql-core`), `BACKUP_OFFSITE_LAYOUT` (`tiered` by
  default, or `flat`: the bucket root).
- The `checkpoints` and `risk` runs of `db-backup-incremental` (48 a day) follow the daily
  tier: 30 days on `backup-data` and off-site.
- `checkpoints` and `risk` are never promoted:
  [data minimisation](../compliance/data-retention-policy.md#backups-and-data-minimisation).
- Binlog archives are kept 72 h (`INCREMENTAL_RETENTION_HOURS`; the newest one always stays),
  outside the GFS: point in time over the last 72 h, day by day before that.

### Off-site tiers

With `BACKUP_OFFSITE_LAYOUT=tiered`, a run goes to
`<BACKUP_S3_BUCKET>/daily/<path>`, and the promoted dumps with their manifest
also to `weekly/` and `monthly/`. `fetch-offsite.sh` reads `daily/` by default;
`--tier weekly|monthly|flat` reads another
([From the off-site bucket](#from-the-off-site-bucket)). The long tiers hold
only `mysql-core` and the manifests.

`mysql-core` is the MySQL dump without the rows of
`MYSQL_CORE_EXCLUDED_TABLES` (`backup-lib.sh`): `market_candles`,
`market_order_books` (ADR-0053) and `signal_documents` (ADR-0084); it holds
the audit trail. Restoring it
recreates those tables empty when missing and never touches existing rows.
`signals` has no
`twelvedata-daily-prices` rows (ADR-0080): restoring replaces the table, so
none of those rows remain.

Each daily run sends again the missed weekly and monthly copies of the last
`RETENTION_DAYS` (30) days: fix `BackupOffsiteCopyFailed` within that, or that
period's copy stays missing. To catch up earlier, do a
[manual run](#kubernetes).

The job never deletes in the bucket: one lifecycle rule per prefix expires the
copies. For `BACKUP_S3_BUCKET=s3://trading-backups/prod`:

```json
{"Rules": [
  {"ID": "backup-daily",   "Status": "Enabled", "Filter": {"Prefix": "prod/daily/"},   "Expiration": {"Days": 30}, "NoncurrentVersionExpiration": {"NoncurrentDays": 1}},
  {"ID": "backup-binlog",  "Status": "Enabled", "Filter": {"Prefix": "prod/daily/mysql/binlog/"},  "Expiration": {"Days": 3}, "NoncurrentVersionExpiration": {"NoncurrentDays": 1}},
  {"ID": "backup-weekly",  "Status": "Enabled", "Filter": {"Prefix": "prod/weekly/"},  "Expiration": {"Days": 85}, "NoncurrentVersionExpiration": {"NoncurrentDays": 85}},
  {"ID": "backup-monthly", "Status": "Enabled", "Filter": {"Prefix": "prod/monthly/"}, "Expiration": {"Days": 1830}, "NoncurrentVersionExpiration": {"NoncurrentDays": 1830}}
]}
```

```bash
aws s3api put-bucket-lifecycle-configuration --bucket trading-backups \
  --lifecycle-configuration file://lifecycle.json   # add --endpoint-url for MinIO, Scaleway, OVH...
aws s3api get-bucket-lifecycle-configuration --bucket trading-backups
```

With versioning on (always under Object Lock), noncurrent versions need their
own expiry (`NoncurrentVersionExpiration`), otherwise they stay forever; add
`"ExpiredObjectDeleteMarker": true` in a rule of its own. `NoncurrentDays` of
`weekly/` and `monthly/` is the tier duration: the job credentials can overwrite
a copy (`s3:PutObject`), and the original must outlive its tier. The cost: an
expired copy also stays that long behind its delete marker, so up to 170 days
(`weekly/`) and 3660 days, about 10 years (`monthly/`). To read an overwritten or
expired copy, with the admin credentials: find its version id with
`aws s3api list-object-versions --bucket trading-backups --prefix <key>`, then
`aws s3api get-object --bucket trading-backups --key <key> --version-id <id> <file>`.

**Deployment checklist** (before the first tiered run, and after any change of
bucket): create the bucket with Object Lock, give the job credentials without
delete right ([Off-site immutability](#off-site-immutability)), set the five
rules above, then read them back. `deploy.yml` checks them.

## Retention job

ADR-0051. Rows of `market_candles`, `market_tickers`, `market_order_books`, `market_trade_bars` and `signals` older than their retention (default 1827 days, `market_order_books` 180 days in Kubernetes, [ENV.md](ENV.md#mysql-retention-job-adr-0051)), of `signal_documents` older than 90 days (ADR-0084) and of `audit_events` past their `expires_at` (only a continuous prefix of `chain_sequence`, so the chain keeps no gap) are deleted by `scripts/retention-mysql.sh` in batches with a pause between them. A rerun deletes only what is still too old.

**Kubernetes.** CronJob `db-retention` (`deploy/k8s/jobs/retention-cronjob.yaml`), daily 03:30 UTC, as MySQL user `retention` (SELECT, DELETE on these tables only), created by `db-migrate-user` from `MYSQL_RETENTION_PASSWORD`; the chart runs that script again after the migrations (hook `db-migrate-grants`), so the grants exist on a new database.

- **Before the first deploy of an environment (manual):** `MYSQL_RETENTION_PASSWORD` in its SOPS file ([secrets.md](secrets.md)). Without it the `retention` user is not created and `db-retention` fails (`RetentionFailed` / `RetentionStale`).
- Change the period: edit `RETENTION_DAYS` in the CronJob and deploy. Lowering it deletes the surplus at the next run: check the backups first (the GFS dumps keep 5 years, [Retention](#retention)).
- Run now: `kubectl --as=trading-model-deployer -n "$NS" create job retention-manual --from=cronjob/db-retention`, then `kubectl -n "$NS" logs job/retention-manual`.
- Suspend: `kubectl --as=trading-model-deployer -n "$NS" patch cronjob db-retention -p '{"spec":{"suspend":true}}'` (`RetentionStale` fires after 36 h).

**Metrics** (`/backups/metrics/retention.prom`, served by `backup-metrics-exporter`): `retention_last_run_rows_deleted{table}`, `retention_last_success_timestamp` (kept on failure), `retention_last_status` (1 ok, 0 a table failed), `retention_last_run_duration_seconds`.

**Runbook.**
- `RetentionFailed`: `kubectl -n "$NS" logs job/<db-retention-...>`: the line `ERROR <table>` names the table. Usual causes: MySQL down or read-only (failover), `retention` user missing (`MYSQL_RETENTION_PASSWORD` absent: add it, rerun `db-migrate-user`), lock wait timeout (lower `RETENTION_BATCH_SIZE`). The next run resumes; nothing is lost.
- `RetentionStale`: `kubectl -n "$NS" get cronjob db-retention` (suspended? last schedule?) and the job's pods (image pull, Secret key missing).
- The deletes go through the binlogs (PITR, [ADR-0031](../adr/0031-point-in-time-recovery-hourly-archives.md)): a restore `--until` an instant replays them. The first purge of a large backlog writes a lot of binlog: watch `BackupVolumeFilling`.

## Monitoring

`backup-k8s.sh` writes `/backups/metrics/backup.prom`,
`backup-incremental-k8s.sh` writes `/backups/metrics/backup-incremental.prom`
(every series labelled `run="incremental"`; components `mysql-binlog`, `checkpoints`, `risk`). `backup-metrics-exporter` serves both
and Prometheus scrapes them (job `backup-metrics`).

| Alert                     | Fires when                                                                   |
| ------------------------- | ---------------------------------------------------------------------------- |
| `BackupFailed`            | a component's last success (off-site copies aside) is older than 25 h       |
| `BackupComponentMissing`  | a component (mysql, checkpoints, risk on K8s) reports nothing |
| `BackupJobStale`          | the job has not run for 26 h                                                 |
| `BackupIncrementalStale`  | a binlog archive, a checkpoints or a risk copy last succeeded more than 2 h ago |
| `BackupIncrementalMissing` | the binlog component reported nothing for 2 h                        |
| `BackupIncrementalFailed` | the last incremental run could not archive the binlog, the checkpoints or the risk state (warning; the next run retries) |
| `BackupPitrGap`           | the binlog chain has a break after the newest daily dump: no `--until` past it, until the next daily dump (stays firing while the runs succeed again) |
| `BackupMetricsAbsent`     | no metric of the daily job (`run=""`: the incremental job's series do not count; job never ran, exporter down) |
| `BackupUnencrypted`       | no age recipient                                                             |
| `BackupOffsiteCopyFailed` | the off-site copy failed (`component="offsite"`, or `offsite-secondary` for the second bucket) or is not configured (the next daily run sends the missed weekly / monthly copies again: [catch-up](#off-site-tiers); fix within 30 days) |
| `BackupOffsiteBucketLarge` | the off-site bucket holds more than 100 GB for 1 h (`backup_offsite_bytes`, `rclone size` by the daily and incremental jobs). Locked objects cannot be deleted: find the growth (bigger dumps, monthly tier), then adjust retention for new objects |
| `RetentionFailed`         | the last `db-retention` run failed on a table ([Retention job](#retention-job); warning) |
| `RetentionStale`          | no successful `db-retention` run for 36 h (daily job) |
| `BackupVolumeFilling`     | the `backup-data` volume is more than 80 % full for 30 min (`backup_volume_used_ratio`, measured with `df` by both jobs; independent of kubelet volume metrics) |

### Storage class of `backup-data`

The PVC sets no `storageClassName`: it uses the cluster default class. To pin
another class for a new deployment, patch it in the overlay
(`op: add`, `path: /spec/storageClassName`, target `PersistentVolumeClaim`
`backup-data`). `storageClassName` of an existing PVC is immutable: a change
only applies to a new cluster, or after recreating the claim (restore the
backups from the off-site copy first).

### Rows past their retention after a restore

`restore-k8s.sh` runs the `db-retention` CronJob once after a successful MySQL
restore, full or `--until`, and waits for it (`RETENTION_WAIT`, default `4h`).
If the Job fails, the restore exits 1: run the purge again. `--no-retention`
skips it (forensic analysis): expired rows stay until the next daily run.

## Restore Procedures

Encrypted backups (`*.age`) need the age private key:
`BACKUP_AGE_IDENTITY=~/backup-key.txt` in front of any restore command below.
Manual decryption: `age -d -i backup-key.txt <file>.age`.

Check the key on the backup first:
`bash scripts/verify-backup-key.sh --identity <key file> --dir <backup dir>`.
The restore scripts accept encrypted and plaintext files. Decrypted data
reaches a temporary file only for the `risk` files.

Without `--timestamp`, one run is restored for every requested component
([Selection rule](#run-manifest)).

Both restore scripts exit 1 if any step fails. `restore-k8s.sh` suspends
`db-backup`, `db-backup-incremental` and `db-retention` after the check pass
and reactivates those it suspended on exit, failure included. Stop the writers first
(`kubectl scale deployment --replicas=0` for financial-scraper and
audit-logger) when
restoring after data corruption: a restore running next to live writers can
collide with their inserts.

After a restore of the audit tables, `AuditChainBroken` fires when anchors
were written after the backup (ADR-0027): those events are lost. Once the
restore is explained, acknowledge the loss
([runbook-audit-chain-broken](../operations/runbooks/runbook-audit-chain-broken.md#after-a-restore-from-an-older-backup)).

### Kubernetes

`restore-k8s.sh` needs namespace admin rights and, because the admission policy refuses any workload write from another account, the right to `impersonate` the user `trading-model-deployer` (`K8S_AS`). Components restore in any order.

From a workstation, with the backup files copied locally:

```bash
BACKUP_DIR=./backups K8S_NAMESPACE="$NS" K8S_AS=trading-model-deployer BACKUP_AGE_IDENTITY=~/backup-key.txt \
  bash scripts/restore-k8s.sh                      # mysql,checkpoints,risk
K8S_AS=trading-model-deployer bash scripts/restore-k8s.sh --timestamp 2026-10-01_020000 --components mysql
```

A run taken before `risk` was backed up (issue #1933) has no such component:
restore it with `--components mysql,checkpoints`.

Or inside the cluster: a `backup-tools` pod with the `backup-scripts` ConfigMap
at `/scripts`, `backup-data` at `/backups` (the default `BACKUP_DIR`) and a
service account with namespace admin rights and the right to impersonate the
user `trading-model-deployer` (no manifest ships for this; `K8S_AS` makes every
`kubectl` call act as it: the admission policy refuses the purge Job and the
helper pods from any other account), the private key passed on stdin:

```bash
kubectl exec -i -n "$NS" <restore-pod> -- env K8S_NAMESPACE="$NS" K8S_AS=trading-model-deployer sh -c \
  'umask 077 && cat > /tmp/id && BACKUP_AGE_IDENTITY=/tmp/id \
   bash /scripts/restore-k8s.sh; rc=$?; rm -f /tmp/id; exit $rc' < ~/backup-key.txt
```

### From the off-site bucket

When `backup-data` is lost, the bucket holds the only copy.
`scripts/fetch-offsite.sh` copies one run, still encrypted, into an empty
directory in the layout `restore-k8s.sh` reads. Without `--timestamp` it takes
the newest run holding its manifest and every file of the requested components.
It exits 1 when the bucket is unreachable or holds no complete run, and prints
the restore command. `--pitr` also fetches the `.pitr` starting points and the
binlog archives after the run; for an instant older than the newest run,
add `--timestamp` of the newest daily run taken before it. The checkpoints and `risk` runs
newer than the selected run are copied too (the newest one, all of them with
`--pitr`), so restore without `--timestamp`.

```bash
# Same variables as the db-backup CronJob (Secret trading-model-backup-s3)
export BACKUP_S3_BUCKET=s3://bucket/prefix AWS_ACCESS_KEY_ID=... AWS_SECRET_ACCESS_KEY=... AWS_REGION=...
export RCLONE_S3_ENDPOINT=https://s3.example.net RCLONE_S3_PROVIDER=Other   # non-AWS store only
bash scripts/fetch-offsite.sh --dry-run                 # runs in the bucket, complete or not
bash scripts/fetch-offsite.sh --dest ./restore          # newest complete run
bash scripts/fetch-offsite.sh --dest ./restore --timestamp 2026-10-01_020000 --components mysql
BACKUP_DIR=./restore K8S_NAMESPACE="$NS" BACKUP_AGE_IDENTITY=~/backup-key.txt \
  bash scripts/restore-k8s.sh
# Long tiers of a tiered bucket (ADR-0032): the MySQL dump mysql-core (audit trail included)
bash scripts/fetch-offsite.sh --dest ./restore --tier monthly --components mysql-core --timestamp 2025-09-01_020000
BACKUP_DIR=./restore K8S_NAMESPACE="$NS" BACKUP_AGE_IDENTITY=~/backup-key.txt \
  bash scripts/restore-k8s.sh --components mysql-core
# Point-in-time: the run and the archives after it
bash scripts/fetch-offsite.sh --dest ./restore --pitr
BACKUP_DIR=./restore K8S_NAMESPACE="$NS" BACKUP_AGE_IDENTITY=~/backup-key.txt \
  bash scripts/restore-k8s.sh --until 2026-11-03T13:45:00Z
```

Inside the new cluster, run `fetch-offsite.sh` (in the `backup-scripts`
ConfigMap) in a `backup-tools` pod with the `trading-model-backup-s3` variables
and an `emptyDir` destination, then `restore-k8s.sh` with `BACKUP_DIR` on it
(as `tests/k8s/restore-runner.yaml` does).

What `restore-k8s.sh` does:

- **MySQL**: pipes the dump (GTID statements filtered) into the pod behind
  `mysql-primary`. The dump has no `--add-drop-database`: a table created by a
  migration after the dump survives an in-place restore and `migrate up` can
  fail, so restore in place after a migration from a blank volume.
- **risk**: scales `risk-execution` to 0, writes its `*.json` files into its
  volume from a helper pod and scales it back. The helper image is
  `RESTORE_HELPER_IMAGE`, or else the digest of the `db-backup` CronJob (needs
  `get` on CronJobs). Without that CronJob (total outage) the restore is
  refused, nothing touched: set `RESTORE_HELPER_IMAGE` to the released digest.

#### Point-in-time restore (`--until`, ADR-0031)

```bash
# State just before 13:45 UTC (the instant itself excluded)
bash scripts/restore-k8s.sh --until 2026-11-03T13:45:00Z
bash scripts/restore-k8s.sh --until '2026-11-03 13:45' --components mysql
```

`restore-k8s.sh` takes the newest daily run before the instant, restores it,
then replays the binlogs up to the instant. A first
pass checks every requested component (manifest, `.pitr`, archive chain,
decryption) and writes nothing: **exit 1, nothing touched**, on a gap, a wrong
key, a damaged file, a dump without `.pitr`, or archives stopping before the
instant (pick an earlier one, or run `db-backup-incremental` by hand first).

Without `--components`, the checkpoints and `risk` are also restored, from the newest run before the instant that holds them.

**Stop every writer first** (financial-scraper,
audit-logger): a row written between the dump restore and the
replay makes it fail on a duplicate key (restore again once stopped). Leave
risk-execution running: `restore-k8s.sh` stops it itself.

The window is the last 72 h. Before that, restore a daily backup with
`--timestamp`.

#### Point-in-time chain broken

`BackupPitrGap` fires: binlogs were purged before `db-backup-incremental`
archived them (job suspended or failing for longer than the binlog window). Restores `--until` an instant after the break
are refused until a daily dump taken after it exists. Take one now instead of
waiting for 02:00, then run the incremental job so the alert clears:

```bash
kubectl --as=trading-model-deployer create job --from=cronjob/db-backup-volumes db-backup-volumes-after-gap   # wait for it first
kubectl --as=trading-model-deployer create job --from=cronjob/db-backup db-backup-after-gap
kubectl --as=trading-model-deployer create job --from=cronjob/db-backup-incremental db-backup-incremental-after-gap
```

The instants inside the break cannot be restored. If a restore later has to go
back across it, the lost audit events are acknowledged as an audit-chain loss
(ADR-0027, `chain-cli.js acknowledge-loss`).

### SPIFFE CA

The SPIFFE CA (cert-manager Secret) is not backed up: on a new cluster
cert-manager issues a new CA, and every pod gets a certificate from it within
the certificate lifetime (1 h).

**Restore MySQL accounts first** after the loss of the MySQL volume: run
`bash deploy/k8s/scripts/release.sh mysql-users "$NS" <registry> <digests-file> <env>`
(Job `db-migrate-user` of the chart alone: recreates `migrator`, `retention`, `exporter`, `audit-logger`) before
`restore-k8s.sh --components mysql`.

## Disaster Recovery

### Failure Scenarios

| Scenario               | Impact           | Recovery Action                                  |
| ---------------------- | ---------------- | ------------------------------------------------ |
| Node failure           | Degraded / outage | StatefulSets reschedule; restore if a volume is lost |
| Data corruption        | Data loss        | Stop the writers, restore from the latest backup |
| Full region failure    | Complete outage  | Redeploy the overlays in another region (single-region platform, see [below](#disaster-recovery-without-a-second-region)), restore from the off-site copy |
| Secrets leak           | Security breach  | Rotate all secrets, delete the SPIFFE CA Secret (cert-manager issues a new one) |

### Recovery Verification

After `restore-k8s.sh`, one read-only command checks the restored data:

```bash
K8S_NAMESPACE="$NS" bash scripts/verify-restore-k8s.sh
# Optional freshness limit: add --max-candle-age-hours 48
# BACKUP_DIR=/restore BACKUP_AGE_IDENTITY=key.txt also reads the run manifest
```

It prints OK / KO per check and exits 1 on any KO: audit chain (`chain-cli.js
report` in the running audit-logger), `market_candles`, run manifest counts.
Then the service checks:
`bash deploy/k8s/scripts/release.sh smoke-test <namespace>`
([health endpoints](../operations/on-call.md#health-check-endpoints)).

### Disaster Recovery Without a Second Region

The platform runs in one region (ADR-0020); a second one needs a new ADR. A lost
region is recovered by redeploying the overlays elsewhere and restoring the
encrypted off-site backups.

> **Status: not exercised.** The restore drill runs alone, never this sequence on a real second region. Record the first
> exercise in the [DR Exercise Log](../compliance/dr-exercise-log.md)
> ([Business Continuity Policy](../compliance/business-continuity-policy.md)
> § 7) and correct this runbook.

#### Runbook

One-page version for a phone: [Recovery Sheet](../operations/recovery-sheet.md).

**Prerequisites.** Have: the age private key (operator, or escrow from the
password manager); admin access to the GitHub repository and its environments; admin
credentials of the cloud account (not the ones stored in the cluster);
`kubectl`, `rclone`, `age`, `gh` and `bash` on the workstation.

1. **Create the cluster.** Provision Kubernetes in the new region with the
   `nginx` ingress class, cert-manager and its `letsencrypt-prod` issuer
   (used by `deploy/k8s/ingress/gateway-ingress.yaml`) and a default storage
   class. Check `kubectl get nodes` and `kubectl get storageclass`.

2. **Secrets.** Nothing to restore in the cluster: `deploy.yml` decrypts the
   SOPS files with `SOPS_AGE_KEY` of the GitHub environment (step 5,
   [secrets.md](secrets.md)). Check that the secret is set.

3. **Access to the buckets from the new region.** The off-site backup bucket
   and the audit anchor bucket are S3 or S3-compatible. Their data is only
   reachable if the provider still serves them. The backup bucket has a second
   copy at another provider (`BACKUP_S3_SECONDARY_*`, ADR-0033; required in
   production, optional elsewhere):
   fetch from it by setting `BACKUP_S3_BUCKET` and the `AWS_*` / `RCLONE_S3_*`
   variables of `scripts/fetch-offsite.sh` to its values. The anchor bucket has a
   copy at the second backup bucket: one sealed tar a day under `audit-anchors/` (ADR-0027). To check a restored chain, fetch the tars with `scripts/fetch-offsite.sh` settings (or `rclone copy`), decrypt each with the age key (`for f in anchors_*.tar.age; do age -d -i key "$f" | tar xf - -C restored; done`), and put the objects (`anchors/<seq>-<hash>.json`, acknowledgements) back under `AUDIT_ANCHOR_PREFIX` of the anchor bucket; then `chain-cli.js report` checks the chain against them, dates from the file times. It reads `AUDIT_ANCHOR_PREFIX` of a scratch review bucket, never the production Object Lock bucket. Owner action: the Backblaze lifecycle rule must not expire `audit-anchors/` (only `daily/` expires in 7 days).

   If reachable:
   - keep the **same buckets**: Object Lock (compliance mode; 30 days
     default for backups, `AUDIT_RETENTION_DAYS` for anchors) and the
     credentials without delete right stay as they are
     ([Off-site tiers](#off-site-tiers), ADR-0033). Do not create a
     fresh anchor bucket: the verifier would find no anchor for the restored
     chain;
   - set `BACKUP_S3_REGION` and `AUDIT_ANCHOR_REGION` to the bucket's real
     region (not the cluster's), and `BACKUP_S3_ENDPOINT` /
     `AUDIT_ANCHOR_ENDPOINT` for a non-AWS store;
   - check that the new region's egress, and any IP or VPC condition of the
     bucket policy, allow the access.

4. **GitHub environment.** In the environment `staging` update:

   | Kind | Name | Change |
   | ---- | ---- | ------ |
   | secret | `KUBECONFIG_STAGING` | base64 kubeconfig of the new cluster (`bash deploy/staging-local/bootstrap.sh kubeconfig`) |
   | variables | `BACKUP_S3_BUCKET`, `BACKUP_S3_REGION`, `BACKUP_S3_ENDPOINT` | only if the bucket changed |
   | secrets | `BACKUP_S3_ACCESS_KEY_ID`, `BACKUP_S3_SECRET_ACCESS_KEY` | only if the credentials changed |
   | variable | `BACKUP_AGE_RECIPIENTS` | unchanged (two distinct recipients in production) |
   | variables | `AUDIT_ANCHOR_BUCKET`, `AUDIT_ANCHOR_REGION`, `AUDIT_ANCHOR_ENDPOINT` | only if the bucket changed |
   | secrets | `AUDIT_ANCHOR_ACCESS_KEY_ID`, `AUDIT_ANCHOR_SECRET_ACCESS_KEY` | only if the credentials changed |

   `deploy.yml` checks the anchor bucket and the backup recipients before any change.

5. **Deploy the platform.** Actions → **Deploy** → environment and
   `image_tag` (the last released tag, resolved to digests); see
   [DEPLOY.md](DEPLOY.md). The databases come up empty. Before restoring,
   stop the writers (namespace `trading-model-staging`; audit-logger, financial-scraper)
   with `kubectl -n <namespace> scale
   deployment/<name> --replicas=0`, and scale them back after the restore of step 6.

6. **Fetch and restore the data.** You need the age private key that decrypts the backups (operator key, or the
   escrow key from the password manager if lost, [Key custody](ENCRYPTION_AT_REST.md#key-custody)):

   ```bash
   bash scripts/fetch-offsite.sh --dest ./restore --pitr
   bash scripts/verify-backup-key.sh --identity ~/backup-key.txt --dir ./restore
   BACKUP_DIR=./restore BACKUP_AGE_IDENTITY=~/backup-key.txt bash scripts/restore-k8s.sh --until <instant>
   ```

   Keep `--pitr` and `--until <instant of the loss>`: without `--pitr` the only
   `risk` state fetched is the newest, which after step 5 is the empty state of
   the new cluster. Then acknowledge the audit chain loss
   ([Restore Procedures](#restore-procedures)); never edit `audit_events` by hand.
   `restore-k8s.sh` also restores `risk` and the trainer checkpoints.

7. **Verify the restore**: [Recovery Verification](#recovery-verification),
   then all Prometheus targets `up` (SPIFFE mTLS works).

8. **Switch the entry point.** The hosts are in
   `deploy/k8s/overlays/<env>/ingress-hosts.yaml` ([KUBERNETES.md](KUBERNETES.md#2-set-the-ingress-hosts)). Read the address of the
   new ingress controller Service (`kubectl get svc -A | grep ingress`),
   point the DNS records of the API and Grafana hosts to it (lower the TTL
   beforehand if you can), and wait for cert-manager to issue the
   certificates (`kubectl get certificate`). Then call `/v1` on the public
   host with a gateway key. Tell clients that pin the old address or keep IP
   allow-lists.

9. **Re-arm the backups.** Check that the next `db-backup` and `db-backup-incremental` runs succeed
   and copy off-site. Set the bucket lifecycle rules only if the bucket is
   new ([DEPLOY.md](DEPLOY.md#prerequisites-off-site-backup-bucket)).

10. **Post-recovery checks.** Audit chain verified and anchored again
    (`audit_chain_broken` 0, `audit_chain_anchored_sequence` rising),
    `market_candles` fresh, dead letters as expected, `Watchdog` reaching the
    dead man's switch. Add the entry to the
    [DR Exercise Log](../compliance/dr-exercise-log.md): date, scenario,
    time per step, gap to the RTO / RPO.

The data loss is bounded by the RPO of ADR-0031 (1 hour with `--pitr`) when
the off-site bucket is intact. Cluster creation and DNS propagation add to the
4 hour data-store RTO above (loss of the host: about 1 day, [DR Exercise Log](../compliance/dr-exercise-log.md)); no drill measures them yet.

## Backup Verification (CI/CD)

| Where | What |
| ----- | ---- |
| `ci.yml`, job `k8s` (see its "Decide the restore drill" step) | Kind restore drill with PITR and loss of the cluster (`tests/k8s/run-kind.sh`, `verify_backup`): backup, [run manifest](#run-manifest), [off-site fetch](#from-the-off-site-bucket), [point-in-time restore](#point-in-time-restore---until-adr-0031), then checks of the audit chain, markers and `market_candles` |
| `backup-test.yml` (weekly, on changes to the scripts) | Library tests of `tests/backup/` |

Drill timings (issue #329): job summary and artifact `restore-drill-timings-kind`,
checked against `RESTORE_DRILL_BUDGET_SECONDS` (default 1200 s, `0` = no check;
`RESTORE_DRILL_BUDGET_MODE` `fail` or `warn`), which is not the RTO.

## Known Limits

- **A disabled schedule** (GitHub, 60 days without activity) stops
  `backup-key-check.yml` (ADR-0034) silently, no alert: at each quarterly
  operator-key check, confirm it is
  enabled (`gh workflow list --all`).
- **RPO 1 h, not continuous** (ADR-0031): point in time only over the last
  72 h.
- **After a point-in-time restore onto a new MySQL volume**, the server has a
  new uuid: its binlogs go to a new directory, and the next point-in-time
  restore needs the next daily dump. Run `db-backup` by hand after such a
  restore to shorten that window.
- **DDL between the dump and the instant** (a migration) replays as is: a
  statement the restored schema rejects stops the replay with exit 1.
- **`verify-restore-k8s.sh`** fails when a main table holds fewer rows than
  the run manifest counted (`COUNT(*)` just before the dump, not in its
  transaction; `db-retention` purging since the dump can trip it).
## Ownership

- Backup automation: maintainer
- Restore procedure validation: CI (every push to development and PRs touching backups)
- Backup keys: [Key custody](ENCRYPTION_AT_REST.md#key-custody)
- Secrets rotation: project owner, by hand; quarterly reminder issue opened by the `Secret Rotation Reminder` workflow
- DR drill coordination: maintainer (annual)
