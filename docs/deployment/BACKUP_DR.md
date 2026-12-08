# Backup & Disaster Recovery

## Overview

Backup strategy, restore and disaster recovery of the trading-model platform.

CI restores the backups for real: the `k8s` job drill
([Backup Verification](#backup-verification-cicd)). Compose has no backup:
disposable stack, no reference data
([ADR-0086](../adr/0086-compose-stack-deployed-by-ci-from-released-images.md)).
[Known limits](#known-limits) are at the end.

## Data Classification

| Data Store                    | Service                                       | Criticality | RPO (actual)           | RTO Target |
| ----------------------------- | --------------------------------------------- | ----------- | ---------------------- | ---------- |
| MongoDB `mongo-audit`         | audit-logger                                  | Critical    | 1 h (hourly oplog archive; point in time over the last 72 h) | 4 hours    |
| MySQL `financial_scraper`     | financial-scraper                             | High        | 1 h (hourly binlog archive; point in time over the last 72 h) | 4 hours    |
| SPIRE `datastore.sqlite3` + `keys-sqlite.json` | SPIRE Server (datastore and CA private keys, SQLite on its own volume, ADR-0065) | Critical | 24 h (daily backup: one tar, no journal) | 2 hours (SVIDs stay valid about 2 h after the server stops: TTL 4 h) |
| Trained agents                | trader-trainer (checkpoint files)             | Medium      | 24 h (daily tar)       | 1 hour     |
| `risk-execution-pvc` (`state.json`, `paper-ledger.json`) | risk-execution (kill switch, orders, positions; paper ledger, ADR-0064) | High | 24 h (daily tar, K8s only; `--until` restores the daily run at or before the instant) | 1 hour (a missing state starts with the kill switch on until an operator re-arms) |
| `model-evaluations-pvc`       | model-evaluator (evaluation results)          | Low         | Not backed up: recomputed by replay (ADR-0079) | Rebuilt |
| SealedSecrets controller keys | Sealed Secrets controller (namespace `sealed-secrets`, ADR-0035): decrypts every SealedSecret of `deploy/k8s/secrets/` | Critical | Daily run of `scripts/backup-sealed-secrets-key.sh` by `sealed-secrets-key-backup.yml` (ADR-0035), plus a manual run after a manual key change ([sealed-secrets.md](sealed-secrets.md#back-up-the-controller-keys)): a renewed key is off-site within 24 h | 1 hour |
| Redis                         | bus journal and dead streams (ADR-0048, ADR-0073), readiness | High (journal), Low (rest) | Not backed up: journal protected by AOF and replication only | Journal not rebuildable; rest rebuilt |
| Loki (access and operational logs) | edge-proxy, Promtail-collected services (K8s `deploy/k8s/infra/loki.yaml`, 10Gi; Compose `loki-data`) | Low (security evidence kept 31 days) | Not backed up | Rebuilt |
| Prometheus TSDB               | Prometheus (K8s `deploy/k8s/infra/prometheus.yaml`, 50Gi; Compose `prometheus-data`) | Low | Not backed up | Rebuilt |
| Grafana (dashboards, datasources, local DB) | Grafana (K8s `deploy/k8s/infra/grafana.yaml`, 10Gi; Compose `grafana-data`) | Low | Not backed up | Rebuilt |

The RTO above is the **data-store RTO** (rebuild from backups). The
service-tier RTO (restart with intact data) is in the
[Business Continuity Policy](../compliance/business-continuity-policy.md) § 2.2.
Exercises and drill timings: [DR Exercise Log](../compliance/dr-exercise-log.md).

**Redis journal** (ADR-0048, ADR-0073): losing the master and all replicas
loses accepted, undelivered messages and dead letters
(`JOURNAL_MIN_REPLICAS=1` in production). No alert fires on a total loss
(`JournalEntriesTrimmed` only counts the 24 h trim): republish from the
publishers' sources. Risk accepted in ADR-0073 (issue #3182), to be revisited
before a live broker.

**Observability stores** are not backed up (31 days of logs, 30 days of
metrics, [data retention policy](../compliance/data-retention-policy.md)).
Dashboards and alert rules come back from git; state created only in the
Grafana UI (accounts, UI edits, annotations) is lost.

## Automated Backup System

### Kubernetes

The CronJob `db-backup` (`deploy/k8s/jobs/backup-cronjob.yaml`) runs daily at
2:00 AM with the `backup-tools` image (`deploy/backup`: kubectl, age, rclone,
mysqlbinlog)
and the scripts from the `backup-scripts` ConfigMap.

`checkpoints`, `spire` and `risk` are dumped by the CronJob
`db-backup-volumes` at 1:00 into `staging/` on `backup-data`; `db-backup`
takes into its run the dumps staged less than 4 h before (ADR-0094).

```bash
# Manual run
kubectl create job --from=cronjob/db-backup-volumes db-backup-volumes-manual
kubectl wait --for=condition=complete job/db-backup-volumes-manual --timeout=15m
kubectl create job --from=cronjob/db-backup db-backup-manual
```

The job fails (and its alerts fire) without an age recipient
(`BACKUP_REQUIRE_ENCRYPTION=true`), without a successful off-site copy
(`BACKUP_REQUIRE_OFFSITE=true`), or when a component cannot be found or dumped.
Each dump also records its point-in-time starting point (`*.pitr.age`).

#### Point-in-time archives (ADR-0031)

The CronJob `db-backup-incremental` runs `scripts/backup-incremental-k8s.sh`
every hour at minute 30
([ADR-0031](../adr/0031-point-in-time-recovery-hourly-archives.md)). **RPO:
1 h** for MySQL (`mysql/binlog/<server_uuid>/`) and MongoDB
(`mongodb/oplog/<label>/`); the SPIRE datastore is daily only (ADR-0065).

- A binlog purged (MySQL keeps them 4 days) or oplog entries overwritten before
  being archived is a failure (`backup_last_status{…,run="incremental"} 0`):
  restore `--until` across the gap is refused
  ([Point-in-time chain broken](#point-in-time-chain-broken)).
- Every run sends again every archive still on the volume, so a failed off-site
  copy is caught up by the next one.

```bash
kubectl create job --from=cronjob/db-backup-incremental db-backup-incremental-manual
```

### Components Backed Up

| Component                                  | Method                                                         | Consistency                       |
| ------------------------------------------ | -------------------------------------------------------------- | --------------------------------- |
| MongoDB audit (one dump, from the primary) | `mongodump --gzip --oplog --archive`   | Point-in-time (end of the dump)   |
| MySQL, every non-system database (`financial_scraper`; `spire` of the releases before ADR-0065) | `mysqldump --databases … --single-transaction --set-gtid-purged=OFF` | Transaction-consistent snapshot |
| Trainer checkpoints                        | `tar czf` of `/data/checkpoints/`                              | Filesystem snapshot               |
| risk-execution state (K8s)                 | `tar czf` of `/data/risk-execution/*.json`; restored with the pod stopped | Per file (each written by rename): the two files can differ by one fill |
| SPIRE server, K8s (`datastore.sqlite3`, `keys-sqlite.json`) | through the `spire-entries` sidecar: `sqlite3 .backup` of the datastore, then the key file, in one tar (`spire/data_<TS>.tar`) | Online snapshot, server not paused (ADR-0065) |

The `mysql` system schema is not dumped; users come from the deployment.
Every dump is streamed through `age` before it touches a disk (`.age` files):
[Encryption at Rest](ENCRYPTION_AT_REST.md#2-backups-age).

### Run manifest

A dump that fails half-way is still a valid `age` file, so `write_dump`
(`scripts/backup-lib.sh`) writes to `<file>.partial` and renames only a
complete dump; a restore never reads a `.partial`. Each run ends with
`manifests/manifest_<TIMESTAMP>.json(.age)` listing the dumps that succeeded
(none succeeded: no manifest; manifest not written: the run fails,
`backup_last_status{component="manifest"} 0`).

```json
{"version":1,"timestamp":"2026-11-01_020000","entries":[
{"component":"mongodb-audit","path":"mongodb/2026-11-01_020000/mongodb-audit.archive.gz.age","size":18734,"sha256":"…"},
{"component":"mysql","path":"mysql/financial_scraper_2026-11-01_020000.sql.gz.age","size":90412,"sha256":"…"}
]}
```

`component` is the restore unit: `mongodb-audit` (alias `mongodb`), `mysql`,
`mysql-core`, `checkpoints`, `spire`, `risk`. `path` is relative to
`BACKUP_DIR`, `size` is the encrypted file, `sha256` the decrypted content.
One run per restore, so that components of different nights are never mixed
(issue #330, `tests/backup/backup-partial.test.sh`).

**Selection rule** (`select_common_run` then `resolve_backup`, both restore scripts):

| Invocation | Backup restored for each requested component |
| ---------- | -------------------------------------------- |
| no `--timestamp` (`latest`) | ONE run for all the requested components: the newest whose manifest lists every one of them; its timestamp is printed. A run missing a component (that dump failed) or whose listed file is gone is skipped. No such run: exit 1, nothing touched. Files without manifest are never picked: with no manifest at all the restore refuses |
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
`S3_PROVIDER`. `deploy.yml` writes it from the GitHub environment: variables
`BACKUP_S3_BUCKET`, `BACKUP_S3_REGION` (required on AWS), `BACKUP_S3_ENDPOINT`,
`BACKUP_S3_PROVIDER`, secrets `BACKUP_S3_ACCESS_KEY_ID`,
`BACKUP_S3_SECRET_ACCESS_KEY`. Without them, an existing Secret (e.g. a
SealedSecret) is kept.

### Off-site immutability

ADR-0033 (issue #326): whoever takes the namespace holds the bucket
credentials, and must not be able to delete the off-site copies.

1. **Object Lock, compliance mode, default retention 30 or 31 days**: at
   least `RETENTION_DAYS`, at most the 31 days of the `daily/` lifecycle rule.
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
  to 31 days), lifecycle rules, and bucket region in
  `BACKUP_S3_ALLOWED_REGIONS` ([ENV.md](ENV.md)), read with the GitHub
  environment's credentials, or else those of the `trading-model-backup-s3`
  Secret. The audit-anchor bucket has no region check yet
  (`docs/compliance/third-party-dpas.md`).
- `scripts/backup-config-check.sh` (issue #331): refuses a production deploy
  without age recipients (variable `BACKUP_AGE_RECIPIENTS` or ConfigMap
  `backup-encryption`), off-site bucket (variable or Secret) or
  `BACKUP_S3_SECONDARY_BUCKET` (variable, or key of the Secret only when
  `BACKUP_S3_BUCKET` is unset).

**Fallbacks** (GitHub environment variables): `BACKUP_S3_IMMUTABILITY_CHECK=warn`
downgrades the immutability error while the bucket is set up (`enforce` makes a
staging deploy fail too; no value skips the check), and
`BACKUP_S3_SECONDARY_CHECK=warn` the missing second bucket (emergency only).

### Retention

Grandfather-father-son (ADR-0032), applied by `prune_old` and by the
off-site layout (`scripts/backup-lib.sh`):

| Tier | Run kept | Components | `backup-data` (CronJob) | Off-site |
| ---- | -------- | ---------- | ----------------------- | -------- |
| daily | every run | all | 30 days (`RETENTION_DAYS`) | `daily/`, 31 days |
| weekly | first complete run of each ISO week (Monday's, normally) | `mongodb-audit`, `mysql-core` | no (`RETENTION_WEEKLY_WEEKS=0`) | `weekly/`, 85 days (12 weeks) |
| monthly | first complete run of each calendar month | `mongodb-audit`, `mysql-core` | no (`RETENTION_MONTHLY_MONTHS=0`) | `monthly/`, 1830 days (60 months) |

- Age comes from the timestamp in the file name, never from the mtime. Only
  complete runs (manifest and file present) are promoted, and the newest
  complete run of each component is never deleted, whatever its age.
- Variables: `RETENTION_DAYS` (default 30), `RETENTION_WEEKLY_WEEKS` and
  `RETENTION_MONTHLY_MONTHS` (long tiers on the volume, default 0; the 100Gi
  `backup-data` PVC is sized for dailies only), `RETENTION_LONG_COMPONENTS`
  (default `mongodb-audit mysql-core`), `BACKUP_OFFSITE_LAYOUT` (`tiered` by
  default, `flat` for the SealedSecrets key backup).
- `checkpoints` and `spire/` (CA private keys) are never promoted:
  [data minimisation](../compliance/data-retention-policy.md#backups-and-data-minimisation).
- Binlog and oplog archives are kept 72 h (`INCREMENTAL_RETENTION_HOURS`),
  outside the GFS: point in time over the last 72 h, day by day before that.

### Off-site tiers

With `BACKUP_OFFSITE_LAYOUT=tiered`, a run goes to
`<BACKUP_S3_BUCKET>/daily/<path>`, and the promoted dumps with their manifest
also to `weekly/` and `monthly/`. `fetch-offsite.sh` reads `daily/` by default;
`--tier weekly|monthly|flat` reads another
([From the off-site bucket](#from-the-off-site-bucket)). The long tiers hold
only `mongodb-audit`, `mysql-core` and the manifests.

`mysql-core` is the MySQL dump without the rows of
`MYSQL_CORE_EXCLUDED_TABLES` (`backup-lib.sh`): `market_candles`,
`market_order_books` (ADR-0053) and `signal_documents` (ADR-0084). Restoring it
recreates those tables empty when missing and never touches existing rows.
`market_trades` is left out entirely (not recreated). `signals` has no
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
  {"ID": "backup-daily",   "Status": "Enabled", "Filter": {"Prefix": "prod/daily/"},   "Expiration": {"Days": 31}},
  {"ID": "backup-binlog",  "Status": "Enabled", "Filter": {"Prefix": "prod/daily/mysql/binlog/"},  "Expiration": {"Days": 3}},
  {"ID": "backup-oplog",   "Status": "Enabled", "Filter": {"Prefix": "prod/daily/mongodb/oplog/"}, "Expiration": {"Days": 3}},
  {"ID": "backup-weekly",  "Status": "Enabled", "Filter": {"Prefix": "prod/weekly/"},  "Expiration": {"Days": 85}},
  {"ID": "backup-monthly", "Status": "Enabled", "Filter": {"Prefix": "prod/monthly/"}, "Expiration": {"Days": 1830}}
]}
```

```bash
aws s3api put-bucket-lifecycle-configuration --bucket trading-backups \
  --lifecycle-configuration file://lifecycle.json   # add --endpoint-url for MinIO, Scaleway, OVH...
aws s3api get-bucket-lifecycle-configuration --bucket trading-backups
```

With versioning on (always under Object Lock), also expire noncurrent versions
(`"NoncurrentVersionExpiration": {"NoncurrentDays": 1}` in each rule, and
`"ExpiredObjectDeleteMarker": true` in a rule of its own), otherwise old
versions stay forever.

**Deployment checklist** (before the first tiered run, and after any change of
bucket): create the bucket with Object Lock, give the job credentials without
delete right ([Off-site immutability](#off-site-immutability)), set the five
rules above, then read them back. `deploy.yml` checks them.

## Retention job

ADR-0051. Market data (`market_candles`, `market_tickers`, `market_order_books`) and `signals` older than `RETENTION_DAYS` (default 1827, 5 years; `RETENTION_SIGNALS_DAYS` for `signals`, `RETENTION_ORDER_BOOKS_DAYS` for `market_order_books`) are deleted by `scripts/retention-mysql.sh`, in `DELETE ... LIMIT RETENTION_BATCH_SIZE` batches (at most 1000 rows for `market_order_books`) with a pause between them. A rerun deletes only what is still too old. Variables: [ENV.md](ENV.md#mysql-retention-job-adr-0051).

**Kubernetes.** CronJob `db-retention` (`deploy/k8s/jobs/retention-cronjob.yaml`), daily 03:30 UTC, image `backup-tools`, script from the `backup-scripts` ConfigMap. It connects as MySQL user `retention` (SELECT, DELETE on the five tables only), created and granted per table by `db-migrate-user` from `MYSQL_RETENTION_PASSWORD` in `trading-model-secrets`. `run-migrations.sh` runs that Job again after the migrations, so the grants exist on a new database.

- **Before the first production deploy (manual):** add `MYSQL_RETENTION_PASSWORD` to `deploy/k8s/secrets/trading-model-sealed-secrets.yaml` with every other key (see [sealed-secrets.md](sealed-secrets.md)). Without it the `retention` user is not created and `db-retention` fails (`RetentionFailed` / `RetentionStale`).
- Change the period: edit `RETENTION_DAYS` in the CronJob and deploy. Lowering it deletes the surplus at the next run: check the backups first (the GFS dumps keep 5 years, [Retention](#retention)).
- Run now: `kubectl -n trading-model create job retention-manual --from=cronjob/db-retention`, then `kubectl -n trading-model logs job/retention-manual`.
- Suspend: `kubectl -n trading-model patch cronjob db-retention -p '{"spec":{"suspend":true}}'` (`RetentionStale` fires after 36 h).

**Metrics** (`/backups/metrics/retention.prom`, served by `backup-metrics-exporter`): `retention_last_run_rows_deleted{table}`, `retention_last_success_timestamp` (kept on failure), `retention_last_status` (1 ok, 0 a table failed), `retention_last_run_duration_seconds`.

**Runbook.**
- `RetentionFailed`: `kubectl -n trading-model logs job/<db-retention-...>`: the line `ERROR <table>` names the table. Usual causes: MySQL down or read-only (failover), `retention` user missing (`MYSQL_RETENTION_PASSWORD` absent: add it, rerun `db-migrate-user`), lock wait timeout (lower `RETENTION_BATCH_SIZE`). The next run resumes; nothing is lost.
- `RetentionStale`: `kubectl -n trading-model get cronjob db-retention` (suspended? last schedule?) and the job's pods (image pull, Secret key missing).
- The deletes go through the binlogs (PITR, [ADR-0031](../adr/0031-point-in-time-recovery-hourly-archives.md)): a restore `--until` an instant replays them. The first purge of a large backlog writes a lot of binlog: watch `BackupVolumeFilling`.

## Monitoring

`backup-k8s.sh` writes `/backups/metrics/backup.prom`,
`backup-incremental-k8s.sh` writes `/backups/metrics/backup-incremental.prom`
(every series labelled `run="incremental"`; components `mysql-binlog`,
`mongodb-audit-oplog`). `backup-metrics-exporter` serves both
and Prometheus scrapes them (job `backup-metrics`).

| Alert                     | Fires when                                                                   |
| ------------------------- | ---------------------------------------------------------------------------- |
| `BackupFailed`            | a component's last success is older than 25 h                                |
| `BackupComponentMissing`  | a component (mongodb-audit, mysql, spire, checkpoints, risk on K8s) reports nothing |
| `BackupJobStale`          | the job has not run for 26 h                                                 |
| `BackupIncrementalStale`  | a binlog / oplog archive last succeeded more than 2 h ago (2 × the interval) |
| `BackupIncrementalMissing` | a binlog / oplog component reported nothing for 2 h                        |
| `BackupIncrementalFailed` | the last hourly run of a binlog / oplog failed (warning; the next run retries) |
| `SealedSecretsKeyBackupStale` | the newest off-site `sealed-secrets-key_<TS>.yaml.age` is over 48 h old, none exists, or the prefix cannot be listed (production: `BACKUP_SEALED_KEY_CHECK=true`) |
| `BackupPitrGap`           | a binlog / oplog chain has a break after the newest daily dump: no `--until` past it, until the next daily dump (stays firing while the runs succeed again) |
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

MongoDB: the TTL index of `audit_events` is restored with the data and purges
expired documents on its own.

## Restore Procedures

Encrypted backups (`*.age`) need the age private key:
`BACKUP_AGE_IDENTITY=~/backup-key.txt` in front of any restore command below.
Manual decryption: `age -d -i backup-key.txt <file>.age`.

Check the key on the backup first:
`bash scripts/verify-backup-key.sh --identity <key file> --dir <backup dir>`.
The restore scripts accept encrypted and plaintext files. Decrypted data
reaches a temporary file only for the SPIRE and `risk` files and the MongoDB
oplog of `--until`.

Without `--timestamp`, one run is restored for every requested component
([Selection rule](#run-manifest)).

Both restore scripts exit 1 if any step fails. Stop the writers first
(`kubectl scale deployment --replicas=0` for financial-scraper,
financial-scraper-collector, audit-logger) when
restoring after data corruption: a restore running next to live writers can
collide with their inserts.

After a restore of the audit database, `AuditChainBroken` fires when anchors
were written after the backup (ADR-0027): those events are lost. Once the
restore is explained, acknowledge the loss
([runbook-audit-chain-broken](../operations/runbooks/runbook-audit-chain-broken.md#after-a-restore-from-an-older-backup)).

### Kubernetes

`restore-k8s.sh` needs namespace admin rights: exec into the databases, stop
and start the SPIRE server and risk-execution, create a helper pod. SPIRE (datastore and CA
keys, ADR-0065) no longer depends on MySQL: any order.

From a workstation, with the backup files copied locally:

```bash
BACKUP_DIR=./backups K8S_NAMESPACE=trading-model BACKUP_AGE_IDENTITY=~/backup-key.txt \
  bash scripts/restore-k8s.sh                      # mongodb,mysql,checkpoints,spire,risk
bash scripts/restore-k8s.sh --timestamp 2026-10-01_020000 --components mongodb
```

A run taken before `risk` was backed up (issue #1933) has no such component:
restore it with `--components mongodb,mysql,checkpoints,spire`.

Or inside the cluster: a `backup-tools` pod with the `backup-scripts` ConfigMap
at `/scripts`, `backup-data` at `/backups` (the default `BACKUP_DIR`) and a
service account with namespace admin rights (no manifest ships for this), the
private key passed on stdin:

```bash
kubectl exec -i -n trading-model <restore-pod> -- sh -c \
  'umask 077 && cat > /tmp/id && BACKUP_AGE_IDENTITY=/tmp/id K8S_NAMESPACE=trading-model \
   bash /scripts/restore-k8s.sh; rc=$?; rm -f /tmp/id; exit $rc' < ~/backup-key.txt
```

### From the off-site bucket

When `backup-data` is lost, the bucket holds the only copy.
`scripts/fetch-offsite.sh` copies one run, still encrypted, into an empty
directory in the layout `restore-k8s.sh` reads. Without `--timestamp` it takes
the newest run holding its manifest and every file of the requested components.
It exits 1 when the bucket is unreachable or holds no complete run, and prints
the restore command. `--pitr` also fetches the `.pitr` starting points and the
binlog / oplog archives after the run; for an instant older than the newest run,
add `--timestamp` of the newest run taken before it.

```bash
# Same variables as the db-backup CronJob (Secret trading-model-backup-s3)
export BACKUP_S3_BUCKET=s3://bucket/prefix AWS_ACCESS_KEY_ID=... AWS_SECRET_ACCESS_KEY=... AWS_REGION=...
export RCLONE_S3_ENDPOINT=https://s3.example.net RCLONE_S3_PROVIDER=Other   # non-AWS store only
bash scripts/fetch-offsite.sh --dry-run                 # runs in the bucket, complete or not
bash scripts/fetch-offsite.sh --dest ./restore          # newest complete run
bash scripts/fetch-offsite.sh --dest ./restore --timestamp 2026-10-01_020000 --components mongodb,mysql
BACKUP_DIR=./restore K8S_NAMESPACE=trading-model BACKUP_AGE_IDENTITY=~/backup-key.txt \
  bash scripts/restore-k8s.sh --timestamp <TS printed by fetch-offsite.sh>
# Long tiers of a tiered bucket (ADR-0032): audit trail and the MySQL dump mysql-core
bash scripts/fetch-offsite.sh --dest ./restore --tier monthly --components mongodb-audit,mysql-core
bash scripts/fetch-offsite.sh --dest ./restore --tier monthly --components mongodb-audit --timestamp 2025-09-01_020000
BACKUP_DIR=./restore K8S_NAMESPACE=trading-model BACKUP_AGE_IDENTITY=~/backup-key.txt \
  bash scripts/restore-k8s.sh --timestamp <TS> --components mongodb-audit   # audit trail alone
# Point-in-time: the run and the archives after it
bash scripts/fetch-offsite.sh --dest ./restore --pitr
BACKUP_DIR=./restore K8S_NAMESPACE=trading-model BACKUP_AGE_IDENTITY=~/backup-key.txt \
  bash scripts/restore-k8s.sh --until 2026-11-03T13:45:00Z
```

Inside the new cluster, run `fetch-offsite.sh` (in the `backup-scripts`
ConfigMap) in a `backup-tools` pod with the `trading-model-backup-s3` variables
and an `emptyDir` destination, then `restore-k8s.sh` with `BACKUP_DIR` on it
(as `tests/k8s/restore-runner.yaml` does).

What `restore-k8s.sh` does:

- **MongoDB**: `mongorestore --drop --oplogReplay` on the writable primary.
- **MySQL**: pipes the dump (GTID statements filtered) into the pod behind
  `mysql-primary`.
- **SPIRE**: scales `spire-server` to 0, writes `datastore.sqlite3` and
  `keys-sqlite.json` into its volume from a helper pod, scales it back and runs
  `spire-server healthcheck`. The helper image is `RESTORE_HELPER_IMAGE`, or
  else the digest of the `db-backup` CronJob (needs `get` on CronJobs). Without
  that CronJob (total outage) the restore is refused, nothing touched: set
  `RESTORE_HELPER_IMAGE` to the released digest. A run taken before ADR-0065
  (`spire/keys_<TS>.json`) is refused.

#### Point-in-time restore (`--until`, ADR-0031)

```bash
# State just before 13:45 UTC (the instant itself excluded)
bash scripts/restore-k8s.sh --until 2026-11-03T13:45:00Z
bash scripts/restore-k8s.sh --until '2026-11-03 13:45' --components mongodb
```

For each database, `restore-k8s.sh` takes the newest daily run before the
instant, restores it, then replays binlogs / oplog up to the instant. A first
pass checks every requested component (manifest, `.pitr`, archive chain,
decryption) and writes nothing: **exit 1, nothing touched**, on a gap, a wrong
key, a damaged file, a dump without `.pitr`, or archives stopping before the
instant (pick an earlier one, or run `db-backup-incremental` by hand first).

Without `--components`, the checkpoints, SPIRE (datastore and CA keys) and
`risk` are also restored, from the newest daily run before the instant.

**Stop every writer first**, the MySQL ones too (financial-scraper,
financial-scraper-collector): a row written between the dump restore and the
replay makes it fail on a duplicate key (restore again once stopped). Leave the
SPIRE server running: `restore-k8s.sh` stops it itself.

The window is the last 72 h. Before that, restore a daily backup with
`--timestamp`.

#### SealedSecretsKeyBackupStale

`sealed-secrets-key-backup.yml` stopped, or `db-backup` cannot list the prefix (S3 credentials, endpoint) (schedule disabled after 60 days
without activity, run held, kubeconfig or S3 credentials expired). Check
`gh workflow list --all` and the last runs, re-enable or fix it, then run it
once by hand (`gh workflow run sealed-secrets-key-backup.yml`): the alert
resolves at the next `db-backup` run. Until then a renewed controller key may
be missing from the bucket.

#### Point-in-time chain broken

`BackupPitrGap` fires: binlogs were purged or oplog entries overwritten before
`db-backup-incremental` archived them (job suspended or failing for longer
than the binlog / oplog window). Restores `--until` an instant after the break
are refused until a daily dump taken after it exists. Take one now instead of
waiting for 02:00, then run the incremental job so the alert clears:

```bash
kubectl create job --from=cronjob/db-backup-volumes db-backup-volumes-after-gap   # wait for it first
kubectl create job --from=cronjob/db-backup db-backup-after-gap
kubectl create job --from=cronjob/db-backup-incremental db-backup-incremental-after-gap
```

The instants inside the break cannot be restored. For `mongodb-audit-oplog`,
if a restore later has to go back across it, the lost events are acknowledged
as an audit-chain loss (ADR-0027, `chain-cli.js acknowledge-loss`).

### Restoring part of MongoDB (`--ns`, `--into-scratch`)

After a targeted deletion (one collection, a few documents), do not restore the
whole replica set: that overwrites every healthy write made since the dump.

```bash
# One collection into a scratch database restore_<TS>_audit, original untouched
bash scripts/restore-k8s.sh --components mongodb-audit --ns 'audit.audit_events' --into-scratch
```

- `--ns <db.coll|db.*>` is repeatable; only the restored collections are
  dropped. `--into-scratch` renames every restored database to
  `restore_<timestamp>_<db>` (printed; `admin.*` excluded). Copy the documents
  back by hand, then drop the scratch databases.
- Only with `--components mongodb-audit` (or `mongodb`); refused with `--until`.
- A selective restore has no oplog replay: data is as of the start of the dump.
  A full restore replays it and keeps the current users, roles and passwords.
- **Audit trail (ADR-0027):** an `--ns` that can match `audit` is refused
  without `--into-scratch` (it would break the hash chain).

### SPIRE CA restore and SVIDs

Datastore and CA keys of the same backup bring back the trust bundle
unchanged: earlier SVIDs stay valid. SPIRE agents notice the CA change and
bootstrap again within about a minute; if a workload still rejects peers,
restart its `spiffe-helper` sidecar or wait for its rotation.

**Restore MySQL accounts first** after the loss of the MySQL volume: run
`bash deploy/k8s/scripts/run-migrations.sh trading-model user-only` (recreates
`migrator`, `retention`, `exporter`) before
`restore-k8s.sh --components mysql`.

## Disaster Recovery

### Failure Scenarios

| Scenario               | Impact           | Recovery Action                                  |
| ---------------------- | ---------------- | ------------------------------------------------ |
| Single container crash | Degraded service | Docker auto-restart / Kubernetes restart         |
| Node failure           | Degraded / outage | Replica sets and StatefulSets reschedule; restore if a volume is lost |
| Data corruption        | Data loss        | Stop the writers, restore from the latest backup |
| Full region failure    | Complete outage  | Redeploy the overlays in another region (single-region platform, see [below](#disaster-recovery-without-a-second-region)), restore from the off-site copy |
| Secrets leak           | Security breach  | Rotate all secrets, rotate SPIRE trust bundle / SVIDs |

### Recovery Steps for Total Outage

To recover in **another region** (new cluster, DNS, GitHub environment, bucket
access), follow the runbook in
[Disaster Recovery Without a Second Region](#disaster-recovery-without-a-second-region);
it calls the steps below.

Before step 1 you need an age private key that decrypts the backups: the
operator key, or the escrow key from the safe if it is lost
([Key custody](ENCRYPTION_AT_REST.md#key-custody)).

1. Provision replacement hosts and install Kubernetes. Restore the
   SealedSecrets controller keys **before** the manifests are deployed
   ([sealed-secrets.md](sealed-secrets.md#restore-the-controller-keys-in-a-new-cluster)).
   Then deploy the manifests from git (`deploy.yml`) and re-arm the key backup
   of the new cluster (step 9 of [Disaster Recovery Without a Second Region](#disaster-recovery-without-a-second-region))
2. Fetch the newest complete run, still encrypted:
   `bash scripts/fetch-offsite.sh --dest ./restore`
   ([From the off-site bucket](#from-the-off-site-bucket)). Add `--pitr` to
   restore with `--until` (RPO 1 h)
3. Check the key on the fetched run: `bash scripts/verify-backup-key.sh
   --identity <key file> --dir ./restore` (exit 1: try the other key), then
   restore the databases: MongoDB, MySQL
4. Restore the SPIRE datastore and CA keys (`--components spire`), which
   restarts the SPIRE server
5. Restore the trainer checkpoints
6. Run `bash scripts/verify-restore-k8s.sh`
   ([Recovery Verification](#recovery-verification)), then verify health
   endpoints and the Prometheus targets (all `up` means mTLS works)

### Recovery Verification

After `restore-k8s.sh`, one read-only command checks the restored data:

```bash
K8S_NAMESPACE=trading-model bash scripts/verify-restore-k8s.sh
# Optional freshness limit: add --max-candle-age-hours 48
# BACKUP_DIR=/restore BACKUP_AGE_IDENTITY=key.txt also reads the run manifest
```

It prints OK / KO per check and exits 1 on any KO: audit chain, dead letter
count, `market_candles`, SPIRE entries and trust bundle, run manifest counts.
Then the service checks:

```bash
# Check the API answers (edge-proxy → gateway → trader-trainer)
curl -s http://localhost:8449/v1/trader-trainer/training-status -H "x-api-key: <AUTH_TOKENS value>"

# Check core service health (plain-HTTP probe port, run inside a service container)
for svc in api-gateway; do
  docker compose exec -T "$svc" wget -qO- http://localhost:3001/ping
done
```

### Disaster Recovery Without a Second Region

The platform runs in one region (ADR-0020); a second one needs a new ADR. A lost
region is recovered by redeploying the overlays elsewhere and restoring the
encrypted off-site backups.

> **Status: not exercised.** The restore drill and the SealedSecrets key drill
> run separately, never this sequence on a real second region. Record the first
> exercise in the [DR Exercise Log](../compliance/dr-exercise-log.md)
> ([Business Continuity Policy](../compliance/business-continuity-policy.md)
> § 7) and correct this runbook.

#### Runbook

**Prerequisites.** Have: the age private key (operator, or escrow from the
safe); admin access to the GitHub repository and its environments; admin
credentials of the cloud account (not the ones stored in the cluster);
`kubectl`, `kubeseal`, `rclone`, `age`, `gh` and `bash` on the workstation.

1. **Create the cluster.** Provision Kubernetes in the new region with the
   `nginx` ingress class, cert-manager and its `letsencrypt-prod` issuer
   (used by `deploy/k8s/ingress/gateway-ingress.yaml`) and a default storage
   class. Check `kubectl get nodes` and `kubectl get storageclass`.

2. **SealedSecrets controller and keys.** Do this **before** any manifest is
   applied: [sealed-secrets.md, Restore the controller keys in a new cluster](sealed-secrets.md#restore-the-controller-keys-in-a-new-cluster).

3. **Access to the buckets from the new region.** The off-site backup bucket
   and the audit anchor bucket are S3 or S3-compatible. Their data is only
   reachable if the provider still serves them. The backup bucket has a second
   copy at another provider (`BACKUP_S3_SECONDARY_*`, ADR-0033; required in
   production, optional elsewhere):
   fetch from it by setting `BACKUP_S3_BUCKET` and the `AWS_*` / `RCLONE_S3_*`
   variables of `scripts/fetch-offsite.sh` to its values. The anchor bucket has
   no replica.

   > **Accepted risk (2026-11-22, issue #1943):** no second provider is
   > configured; losing the only off-site store together with the cluster loses
   > every restorable backup. Postponed to the production launch (issue #1148):
   > fill `BACKUP_S3_SECONDARY_*` before the first production deploy
   > (enforced by `scripts/backup-config-check.sh`, issue #2599).

   If reachable:
   - keep the **same buckets**: Object Lock (compliance mode; 30-31 days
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

4. **GitHub environment.** In the environment (`production` or `staging`)
   update:

   | Kind | Name | Change |
   | ---- | ---- | ------ |
   | secret | `KUBECONFIG_<ENV>_APP` and `KUBECONFIG_<ENV>_CLUSTER` | base64 kubeconfigs of the new cluster (`scripts/deploy-identity.sh`, DEPLOY.md "Deploy identities") |
   | variables | `BACKUP_S3_BUCKET`, `BACKUP_S3_REGION`, `BACKUP_S3_ENDPOINT` | only if the bucket changed |
   | secrets | `BACKUP_S3_ACCESS_KEY_ID`, `BACKUP_S3_SECRET_ACCESS_KEY` | only if the credentials changed |
   | variable | `BACKUP_AGE_RECIPIENTS` | unchanged (two distinct recipients in production, `BACKUP_MIN_RECIPIENTS=2`) |
   | variables | `AUDIT_ANCHOR_BUCKET`, `AUDIT_ANCHOR_REGION`, `AUDIT_ANCHOR_ENDPOINT` | only if the bucket changed |
   | secrets | `AUDIT_ANCHOR_ACCESS_KEY_ID`, `AUDIT_ANCHOR_SECRET_ACCESS_KEY` | only if the credentials changed |
   | secrets | `ALERTMANAGER_SLACK_WEBHOOK_URL`, `ALERTMANAGER_DEADMAN_URL`, `ALERTMANAGER_PUSHOVER_USER_KEY`, `ALERTMANAGER_PUSHOVER_TOKEN` | unchanged |
   | secret | `SIGNAL_CONTACT_EMAIL` | unchanged (contact e-mail of the signal sources, ADR-0036; without it SEC EDGAR answers 403) |

   `deploy.yml` stops before any change when the production anchor bucket or
   the backup recipients are missing. The environment
   `sealed-secrets-key-backup` is handled in step 9.

5. **Deploy the platform.** Actions → **Deploy** → environment and
   `image_tag` (the last released tag, resolved to digests); see
   [DEPLOY.md](DEPLOY.md). The databases come up empty. Before restoring,
   stop the writers (namespace `trading-model`, or `trading-model-staging`; audit-logger, financial-scraper,
   financial-scraper-collector) with `kubectl -n <namespace> scale
   deployment/<name> --replicas=0`, and scale them back after step 7.

6. **Fetch and restore the data.** Follow
   [Recovery Steps for Total Outage](#recovery-steps-for-total-outage),
   steps 2 to 5:

   ```bash
   bash scripts/fetch-offsite.sh --dest ./restore --pitr
   bash scripts/verify-backup-key.sh --identity ~/backup-key.txt --dir ./restore
   BACKUP_DIR=./restore BACKUP_AGE_IDENTITY=~/backup-key.txt bash scripts/restore-k8s.sh --until <instant>
   ```

   Without `--pitr`, restore with `--timestamp` of the fetched run instead of
   `--until`. SPIRE (datastore and CA keys, ADR-0065) is restored on its own.
   The restored audit chain stops at the backup or at `--until`: anchors
   written after it no longer match. Record the loss with `chain-cli.js
   acknowledge-loss` (runbook-audit-chain-broken in [ALERTING.md](../operations/ALERTING.md), ADR-0027); never edit
   `audit_events` by hand.

7. **Verify the restore.** `K8S_NAMESPACE=trading-model bash
   scripts/verify-restore-k8s.sh`
   ([Recovery Verification](#recovery-verification)); check that
   all Prometheus
   targets are `up` (mTLS through SPIRE works).

8. **Switch the entry point.** The hosts are in `deploy/k8s/ingress/`
   (`gateway-ingress.yaml`, `grafana-ingress.yaml`). Read the address of the
   new ingress controller Service (`kubectl get svc -A | grep ingress`),
   point the DNS records of the API and Grafana hosts to it (lower the TTL
   beforehand if you can), and wait for cert-manager to issue the
   certificates (`kubectl get certificate`). Then call `/v1` on the public
   host with a gateway key. Tell clients that pin the old address or keep IP
   allow-lists.

9. **Re-arm the backups.** Back up the new cluster's SealedSecrets keys and
   create the identity of the daily workflow again (last two commands of
   [sealed-secrets.md](sealed-secrets.md#restore-the-controller-keys-in-a-new-cluster)).
   Check that the next `db-backup` and `db-backup-incremental` runs succeed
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
4 hour data-store RTO above; no drill measures them yet.

## Backup Verification (CI/CD)

| Where | What |
| ----- | ---- |
| `ci.yml`, job `k8s` (pull requests touching the filter of its "Decide the restore drill" step, pushes to main and development) | Kind restore drill with PITR and loss of the cluster (`tests/k8s/run-kind.sh`, `verify_backup`): backup, [run manifest](#run-manifest), [off-site fetch](#from-the-off-site-bucket), [point-in-time restore](#point-in-time-restore---until-adr-0031), then checks of the audit chain, dead letters, markers, `market_candles` and the SPIRE bundle |
| `backup-test.yml`, job `sealed-secrets-key` (weekly, on changes to the scripts) | Key backup and restore across two kind clusters (`tests/backup/sealed-secrets-key.test.sh`, `tests/k8s/sealed-secrets-key-drill.sh`), see `docs/deployment/sealed-secrets.md` |
| `backup-test.yml` (weekly, on changes to the scripts) | Library tests of `tests/backup/` |

Drill timings (issue #329): the kind drill publishes them in the job summary and
the artifact `restore-drill-timings-kind`. The recovery window is compared with
`RESTORE_DRILL_BUDGET_SECONDS` (default 1200 s, `0` = no check);
`RESTORE_DRILL_BUDGET_MODE` is `fail` (default) or `warn`. This budget is not
the RTO. `restore-k8s.sh` logs `restore-timing component=<c> seconds=<n>`.

## Known Limits

- **SealedSecrets controller keys are backed up once a day** (ADR-0035,
  [sealed-secrets.md](sealed-secrets.md#daily-backup-by-github-actions)).
- **A disabled schedule** (GitHub, 60 days without activity) stops
  `backup-key-check.yml` (ADR-0034) silently, no alert: at each quarterly
  operator-key check, confirm it and `sealed-secrets-key-backup.yml` are
  enabled (`gh workflow list --all`).
- **RPO 1 h, not continuous** (ADR-0031): point in time only over the last
  72 h. The SPIRE datastore and CA keys stay daily.
- **After a point-in-time restore onto a new MySQL volume**, the server has a
  new uuid: its binlogs go to a new directory, and the next point-in-time
  restore needs the next daily dump. Run `db-backup` by hand after such a
  restore to shorten that window.
- **DDL between the dump and the instant** (a migration) replays as is: a
  statement the restored schema rejects stops the replay with exit 1.
- **Business validation after a restore** is `scripts/verify-restore-k8s.sh`
  (Recovery Verification); it fails when a main table (`market_candles`,
  `market_tickers`, `signals`, `audit_events`, `dlq_entries`)
  holds fewer rows than the run manifest counted at dump time (more is fine:
  PITR replays later writes; `db-retention` purging since the dump can also
  trip it). Manifests written before this have no counts (warning). The
  counts are exact `COUNT(*)` taken just before the dump, not in its
  transaction. The audit anchors (ADR-0027) are not checked.
- Events stored before 2026-10-31 hold `correlationId: null` where their hash saw no field; the
  verifier drops that null (audit-logger never hashes one), so they verify too.

## Ownership

- Backup automation: maintainer
- Restore procedure validation: CI (every run)
- Backup keys: operator key (maintainer), escrow key (project owner);
  escrow key decrypted weekly by the `Backup Key Check` workflow (ADR-0034),
  operator key quarterly by hand with `scripts/verify-backup-key.sh`, output
  kept in the operations log ([Key custody](ENCRYPTION_AT_REST.md#key-custody))
- Secrets rotation: project owner, by hand; quarterly reminder issue opened by the `Secret Rotation Reminder` workflow
- DR drill coordination: maintainer (annual)
