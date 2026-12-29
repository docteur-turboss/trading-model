# Recovery Sheet: Total Loss of the Host

About **one day** in total ([tabletop of 2026-12-13](../compliance/dr-exercise-log.md)).
Detail: [runbook](../deployment/BACKUP_DR.md#disaster-recovery-without-a-second-region) (steps 1-10 below are its steps).

**Keys and access** (password manager: Bitwarden; values never written here):

| Need | Where |
| --- | --- |
| Operator backup key | team password manager, `trading-model backup age operator` |
| Escrow backup key, **if the operator key is lost** | owner's Bitwarden, the `AGE-SECRET-KEY-1…` entry of the escrow key ([Key custody](../deployment/ENCRYPTION_AT_REST.md#key-custody)) |
| `SOPS_AGE_KEY` (per environment) | Bitwarden; already a GitHub environment secret ([secrets](../deployment/secrets.md#set-up-an-environment)) |
| GitHub admin | Bitwarden, with second factors and recovery codes |
| Backblaze B2 keys (second backup copy, `BACKUP_S3_SECONDARY_*`) | Bitwarden, the Backblaze B2 keys entry |

| Step | Do | Measured |
| --- | --- | --- |
| 1 | Get a disk or host, then create the cluster and its prerequisites ([runbook](../deployment/BACKUP_DR.md#runbook) step 1) | disk delay unknown; steps 1-5 about half a day (estimate) |
| 2-4 | Check `SOPS_AGE_KEY`, bucket access, GitHub environment (`KUBECONFIG_STAGING`) ([runbook](../deployment/BACKUP_DR.md#runbook) 2-4) | minutes |
| 5 | GitHub → Actions → **Deploy**, `image_tag` = last release; then `kubectl -n trading-model-staging scale deployment/audit-logger deployment/financial-scraper statefulset/trader-trainer --replicas=0` (note the replica counts first) | |
| 6a | `bash scripts/fetch-offsite.sh --dest ./restore --pitr` from the B2 second copy: `BACKUP_S3_BUCKET` and `AWS_*` / `RCLONE_S3_*` set to its values (header of the script); the local MinIO is lost with the host | not measured (15 s on the local bucket) |
| 6b | `bash scripts/verify-backup-key.sh --identity ~/backup-key.txt --dir ./restore` | not measured |
| 6c | `BACKUP_DIR=./restore BACKUP_AGE_IDENTITY=~/backup-key.txt K8S_NAMESPACE=trading-model-staging bash scripts/restore-k8s.sh --until <time of the failure, UTC, e.g. 2026-12-13T11:37:54Z>` (refused if the archives stop earlier: pick an earlier instant) | 1 h 30 (4.6 GB of MySQL) |
| 6d | `kubectl -n trading-model-staging scale deployment/audit-logger deployment/financial-scraper statefulset/trader-trainer --replicas=<noted count>`, then `chain-cli.js acknowledge-loss` ([how](runbooks/runbook-audit-chain-broken.md#after-a-restore-from-an-older-backup)). **Never edit `audit_events`** | |
| 7 | `BACKUP_DIR=./restore BACKUP_AGE_IDENTITY=~/backup-key.txt K8S_NAMESPACE=trading-model-staging bash scripts/verify-restore-k8s.sh`, then `bash deploy/k8s/scripts/release.sh smoke-test trading-model-staging`; all Prometheus targets `up` | 21 s + about 8 min |
| 8 | Point DNS to the new ingress, check certificates, call `/v1` ([runbook](../deployment/BACKUP_DR.md#runbook) 8) | |
| 9 | Check that `db-backup` and `db-backup-incremental` succeed and copy off-site; lifecycle rules only on a new bucket ([runbook](../deployment/BACKUP_DR.md#runbook) 9) | |
| 10 | `audit_chain_broken` 0, `audit_chain_anchored_sequence` rising, `market_candles` fresh, dead letters as expected, `Watchdog` reaching the dead man's switch; record the exercise in the [log](../compliance/dr-exercise-log.md) ([runbook](../deployment/BACKUP_DR.md#runbook) 10) | |

Restore durations come from the full recovery drill of 2026-12-13 (2 h 06 from writers stopped to smoke test).
After using the escrow key, create new operator and escrow keys.
