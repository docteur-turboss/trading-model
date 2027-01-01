# DR Exercise Log

| Field | Value |
|---|---|
| **Document owner** | Maintainer (single role) |
| **Purpose** | Versioned record of every disaster-recovery exercise and restore drill: when, which scenario, how long each step took, and how that compares with the RTO / RPO |
| **Policy** | [Business Continuity Policy](business-continuity-policy.md) § 7 (annual tabletop exercise and full recovery drill) |
| **Targets** | [BACKUP_DR.md](../deployment/BACKUP_DR.md) (data-store RTO / RPO) and [Business Continuity Policy](business-continuity-policy.md) § 2.2 (service-tier RTO) |

Add one entry per exercise, newest first, in the pull request that follows it.
Never edit a past entry: add a correction under it.

## Two kinds of entries

- **Annual exercises** (tabletop, full recovery drill): organisational, run by
  people on a real or production-like environment. Durations are those of the
  exercise, compared with the RTO of the tier / data store involved.
- **Automated drills**: the restore drill of CI (`k8s` job of `ci.yml`,
  `tests/k8s/run-kind.sh` `verify_backup`). It runs on every push
  to `development` and on pull requests touching databases or backups.
  It publishes its timings itself (job summary and the artifact
  `restore-drill-timings-kind`, file
  `restore-drill-timings.json`). They are **not** logged one by one here. Log
  one when the timings change the picture: a budget exceeded, a step that
  doubled, a trend worth a decision. `restore_mysql` and `fetch_offsite`
  should be read as a trend, run after run (market data is purged by
  `db-retention`, ADR-0051).

What the drills measure, their steps and budget: [BACKUP_DR.md](../deployment/BACKUP_DR.md#backup-verification-cicd).

## Entry template

```markdown
### YYYY-MM-DD — <scenario>

| Field | Value |
|---|---|
| **Type** | Tabletop / Full recovery drill / Automated drill (budget exceeded, trend…) |
| **Environment** | production-like / staging / kind / Docker |
| **Participants** | roles |
| **Scenario** | what was lost (e.g. total loss of the cluster; the MySQL volume), starting state |
| **Data restored from** | backup run `<timestamp>`, off-site bucket, point in time `<instant>` or latest |

| Step | Duration | Target | Gap |
|---|---|---|---|
| Detection and decision | | | |
| Fetch from the off-site bucket | | | |
| Restore MySQL (market data, audit trail) | | | |
| Restore checkpoints | | | |
| Restore risk-execution state | | | |
| Checks (data, audit chain, mTLS) | | | |
| Services back (tier T1 / T2 / T3) | | | |
| **Total** | | RTO of the tier / data store | |

- **RTO gap:** met / exceeded by …, which step.
- **RPO gap:** data lost between the last backup or archive and the incident (hours), against the RPO of the data store.
- **Deviations:** what did not go as the runbook says.
- **Actions:** each with an owner and a date or issue number.
```

## Entries

### 2026-12-13 — Tabletop: loss of the host and of the operator key (issue #1136)

| Field | Value |
|---|---|
| **Type** | Tabletop |
| **Environment** | production as planned at launch: one host on the home network, off-site bucket at an outside provider (issue #1148 done) |
| **Participants** | Maintainer; an agent session as facilitator |
| **Scenario** | Saturday 09:00, the host disk dies: cluster, volumes, `backup-data` and the workstation (same PC) lost, operator age key with them. Left: GitHub, the off-site bucket, the password manager, the phone |
| **Data restored from** | not exercised (restore figures from the full recovery drill below) |

| Step | Duration | Target | Gap |
|---|---|---|---|
| Detection and decision | unknown (dead man's switch delay not known) | | |
| Keys and access (escrow key, GitHub, `SOPS_AGE_KEY`) | minutes, from the phone | | |
| New disk | unknown (choice: repair the host) | | |
| Host, cluster, prerequisites, deploy | about half a day (estimate, same as the staging rebuild of 2026-12-02) | | |
| Fetch and restore | 2 h 06 (full recovery drill below) | | |
| Checks and services back | not known without the runbook | | |
| **Total** | 6 to 8 h plus the disk delay | RTO 4 h (data store) + cluster creation | exceeded: the 4 h hold only once a cluster is up |

- **RTO gap:** for the loss of the host, realistic recovery is about one day.
  The 4 h data-store RTO excludes cluster creation (Business Continuity Policy
  § 2.2 and BACKUP_DR.md say so); the rebuild alone takes about half a day.
- **RPO gap:** MySQL and the audit trail 1 h (hourly archives). Trainer
  checkpoints, the only data the maintainer wants back, are saved once a day
  (`db-backup-volumes`): up to 24 h of models lost.
- **Deviations (answers that differ from the runbooks):**
  1. Today the "off-site" bucket is a MinIO on the same host: the loss of the
     host loses every backup (accepted risk #1943, to close with #1148 before
     the first production deploy).
  2. The escrow key has no offline copy, only the password manager (ENCRYPTION_AT_REST.md
     described a safe and a USB copy: corrected in this pull request, risk
     accepted).
  3. Not known without reading: using the escrow key when the operator key is
     lost, the `--until` instant (the time of the failure), the audit chain
     after a restore (never edit `audit_events`; `chain-cli.js acknowledge-loss`),
     the checks before closing (runbook steps 9-10).
  4. The kill switch runs in the cluster: with the host dead, open positions at
     a live broker cannot be closed by the platform.
  5. (Closed 2026-12-31, issue #5358: anchors copied daily to the second bucket.) The audit anchor bucket had no replica: if its provider was down, the
     restored chain cannot be checked against its anchors.
  6. Who to warn is not defined.
  7. The maintainer's password-reset procedure after a suspected leak takes 1 to
     3 days; second factors and recovery codes are available at once, so the
     restore is not blocked by it.
- **Actions** (owner: maintainer, before the first production deploy):
  - a one-page recovery sheet readable from the phone: order of the steps,
    where each key and credential is, `--until`, audit chain, closing checks;
  - write down the dead man's switch delay;
  - a spare disk, or a rule "no disk after X h: rebuild elsewhere";
  - the list of API key holders (`GATEWAY_AUTH_TOKENS`) and how to warn them;
  - a broker-side procedure to close positions from the phone (before any live
    broker, ADR-0064);
  - the admin credentials of the production bucket account in the password
    manager (#1148);
  - checkpoints: accept 24 h of models lost, or save them after each training;
  - anchor bucket replica: done (#5358);
  - after a restore with the escrow key: new escrow and operator keys
    (decided by the maintainer).

### 2026-12-13 — Total loss of the data, restored from the off-site bucket (issue #1136)

| Field | Value |
|---|---|
| **Type** | Full recovery drill |
| **Environment** | staging (local kind cluster `trading-staging`, release v3.6.0, Docker data on an HDD; off-site bucket = MinIO on the same host) |
| **Participants** | Maintainer (delegated run, with an agent session) |
| **Scenario** | `market_candles` loaded with 5 years of 1-minute candles for 6 synthetic symbols (15.78 M rows, 4.6 GB on disk: 2.1 GB data, 2.5 GB indexes). Writers stopped at 11:38:48 UTC, then everything restored from the bucket by a pod with no `backup-data` mount (`fetch-offsite.sh --pitr` into an `emptyDir`, then `restore-k8s.sh --until`), as after the loss of the cluster. The cluster itself was kept: its creation and deploy are not measured |
| **Data restored from** | run `2026-12-13_113443` (dump 739 MB, gzip + age) + binlog/oplog archives, point in time `2026-12-13T11:37:54Z` |

| Step | Duration | Target | Gap |
|---|---|---|---|
| Detection and decision | not exercised (alerts did fire, see deviations) | | |
| Restore pod ready | 2 s | | |
| Fetch from the off-site bucket (739 MB, local MinIO) | 15 s | | |
| Checks before the first write (key, every archive) | 22 s | | |
| Restore MongoDB (audit trail) | 13 s | | |
| Restore MySQL (dump + binlog replay to the instant) | 4421 s (73 min 41 s) | | largest step |
| Post-restore retention Job | 687 s, failed | | deviation 2 |
| Restore checkpoints | 0 s | | |
| Restore SPIRE server | 93 s | | |
| Restore risk-execution state | 229 s, not ready | | deviation 1 |
| `restore-k8s.sh` total | 5443 s (90 min 43 s) | | |
| SPIRE repair (second restore from run `2026-12-11_020004`, agents restarted) | ~15 min | | deviation 1 |
| Writers back (after the kindnet restart) | ~12 min | | deviation 2 |
| Checks (`verify-restore-k8s.sh`: audit chain intact, 14 events) | 21 s | | |
| Services back (stale SVIDs restarted, smoke test: all healthy, API 200) | ~8 min | | deviation 3 |
| **Total** (writers stopped to smoke test passed) | 2 h 05 min 55 s | RTO 4 h (data store) | met, 1 h 54 min left |

Backup side, same data: daily `mysqldump` 2 min 08 s, off-site copy 30 s.

- **RTO gap:** met. MySQL replay runs at about 1 GB of table on disk per 16 min
  (single `mysql` client through `kubectl exec`, 128 MB buffer pool, HDD). At
  that rate, with the other steps unchanged, the 4 h budget is reached at about
  11 GB of tables. Cluster creation and deploy are not included.
- **RPO gap:** none beyond the instant chosen. Marker rows written 5 s before
  and 5 s after `11:37:54Z`: the first is restored, the second is not. In
  production the bound is the hourly archive (1 h); here an incremental run was
  started by hand after the instant.
- **Deviations:**
  1. The staging Docker VM clock had jumped about 16 days ahead, then come back
     (around 2026-12-12 18:20 UTC). SPIRE had minted CAs dated in the future
     (`notBefore` 2026-12-14 and 2026-12-29), so they were in the backed-up
     journal. After the restore the server activated the CA of 2026-12-29: the
     agents refused it ("certificate signed by unknown authority") and did not
     bootstrap again on their own, unlike what the runbook says. Fixed by
     restoring SPIRE from run `2026-12-11_020004` (CA of 2026-12-09, valid) and
     `kubectl -n trading-model-node rollout restart daemonset/spire-agent`.
     SPIRE is removed after v3.6.0 (cert-manager CSI driver), so the runbook was
     not changed. A clock jump also affects certificates issued by cert-manager.
  2. The same clock jump left kindnet with a rejected token
     (`Unauthorized` on every list): its NetworkPolicy cache was frozen and new
     pods could not reach MySQL (`Can't connect to MySQL server on
     'mysql-primary:3306' (110)`). It had already broken the daily
     `db-retention` and market data collection (last candle 2026-12-12 18:20)
     before the drill. Fixed by `kubectl -n kube-system rollout restart
     ds/kindnet`. This is specific to kind.
  3. Pods started during the clock jump still served SVIDs that were "not yet
     valid" (api-gateway, edge-proxy, trader-trainer, decision-consumer,
     model-evaluator, blackbox-exporter): they were restarted.
  4. Operator error: the first manual `db-backup` was started without a fresh
     `db-backup-volumes` run, against the "Manual run" order of BACKUP_DR.md.
     Its `backoffLimit: 2` then ran the full dump three times.
  5. At v3.6.0, `verify-restore-k8s.sh` and the smoke test
     (`deploy-k8s.sh -n <ns> smoke-test`) need the whole repository tree of the
     release, not only the `backup-scripts` ConfigMap.
- **Actions:**
  - Measure the MySQL restore again when the production `market_candles` table
    is larger than 6 GB. If the projection passes 4 h, open the issue for a
    parallel restore (`mydumper`/`myloader`), as #1136 says (owner: maintainer).
  - The tabletop exercise of #1136 (loss of the cluster and of the operator
    key): done, entry above.

### 2026-11-03 — First automated timings (issue #329)

| Field | Value |
|---|---|
| **Type** | Automated drill |
| **Environment** | kind (`ci.yml`, job `k8s`, run 41643357917), GitHub-hosted runner |
| **Scenario** | The drill times every step: audit database, markers, `market_candles` and the SPIRE server volume destroyed, restored from the in-cluster S3 to an instant |
| **Data restored from** | the backup run of the drill (kind: daily dump plus incremental archives, `--until` the recorded instant) |

kind (seconds):

| Step | Duration |
|---|---|
| `backup_daily` | 19 |
| `backup_incremental` | 14 |
| `disaster` | 74 |
| `fetch_offsite` | 1 |
| `restore_mongodb` | 4 |
| `restore_mysql` | 2 |
| `restore_checkpoints` | 1 |
| `restore_spire` | 60 |
| `restore_total` | 67 |
| `verify_data` | 9 |
| `spire_agents_reattest` | 13 |
| `verify_services` | 46 |
| **total** | 722 |
| **recovery (disaster to checks)** | 252 |

- **RTO gap:** none. 252 s against the 4 h data-store RTO of
  [BACKUP_DR.md](../deployment/BACKUP_DR.md). Not representative: kind on a
  shared runner, a few MB of data, no real off-site latency, and the market-data
  dump is not purged, so `restore_mysql` and `fetch_offsite` will grow. The
  largest step is `restore_spire` (60 s).
- **RPO gap:** not measured by this drill beyond the instant restored to.
- **Deviations:** none.
- **Actions:** default budgets set from these figures (1200 s, see above); read `restore_mysql` and `fetch_offsite` as a trend in
  later runs.
- **Correction (2026-12-02):** market data is purged by `db-retention` (ADR-0051).

The first tabletop exercise and full recovery drill are recorded above
(2026-12-13).
