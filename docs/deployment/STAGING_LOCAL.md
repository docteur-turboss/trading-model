# Local staging (kind)

The GitHub environment `staging` deploys to a kind cluster on the operator's
machine. `deploy.yml` runs there on a self-hosted runner, since GitHub-hosted
runners cannot reach `127.0.0.1`. Production is unchanged: GitHub-hosted runner,
overlay `production`.

| Piece | Where |
|-------|-------|
| Cluster `trading-staging` (kind v0.27.0, as the CI `k8s` job) | `deploy/staging-local/kind.yaml` |
| MinIO (audit anchors, off-site backups) and the runner | `deploy/staging-local/docker-compose.yml`, project `trading-staging`, both on the Docker network `kind` |
| Overlay | `deploy/k8s/overlays/staging-local`: `staging` + self-signed TLS (`selfsigned-local`), Ingress allow-list `172.18.0.0/16`, audit-logger and backup CronJobs egress to MinIO `172.18.0.200:9000`, SealedSecret sealed for the kind controller, data StatefulSets held by a partition ([below](#database-pods-across-releases)) |
| Local secrets | `~/.trading-staging/env` (keys `MINIO_ROOT_USER`, `MINIO_ROOT_PASSWORD` required; `MINIO_IP`, `RUNNER_TOKEN` optional) and `~/.trading-staging/backup-age-identity.txt` (private age key of the staging backups): never committed |

The Ingress answers on `https://localhost:9443` (self-signed certificate).
The compose stack keeps `http://localhost:8449` (edge-proxy). It is deployed by the `deploy-compose.yml` workflow from a release tag (ADR-0086), which waits for a running `deploy.yml` of staging.

## Selection in deploy.yml

- Environment `staging`: keep its branch and tag rule
  ([DEPLOY.md](DEPLOY.md#prerequisites-secrets), issue #847).
- Repository variable `STAGING_RUNNER` (`trading-staging`): `runs-on` label of the
  staging job. Unset: `ubuntu-24.04`.
- Variable `K8S_OVERLAY` of the environment `staging` (`staging-local`): the
  overlay directory. Unset: the environment name.
- Variable `DEPLOY_TIMEOUT_FACTOR` of the environment `staging` (`4`): multiplies
  the MySQL, migration Job (including `activeDeadlineSeconds`) and rollout
  timeouts, since this laptop disk is slow. Unset: 1.

The cluster shares the Docker VM's memory with the compose stack. Before a deploy,
`docker stats --no-stream` must leave room: once the VM swaps, probes time out and
pods restart in a loop (issue #760). The kind node is bounded by `docker update`
(below), runner and MinIO by `mem_limit` (issue #2160). `docker update` does not
survive `kind delete cluster`: rerun it after `kind create cluster`.

Docker's data sit on a hard disk; the owner limits its wear (2026-12-02). The cluster and the overlay trade durability on a crash for fewer writes:

| Where | Setting | Lost on a crash of the Docker VM |
|-------|---------|----------------------------------|
| `kind.yaml` | etcd `--unsafe-no-fsync`, no leader election (controller-manager, scheduler), node lease 240 s | etcd may be corrupt: rebuild the cluster |
| `bootstrap.sh prereqs` | cert-manager `--leader-elect=false`, ingress-nginx `--election-ttl=120s` | nothing |
| Overlay, `mysql` | `--innodb-flush-log-at-trx-commit=2`, `--sync-binlog=0` | about 1 s of commits |
| Overlay, `mongo-audit` | `--journalCommitInterval 500` | up to 500 ms of writes |
| Overlay, `redis` | `--appendfsync no` | about 30 s of bus journal entries |

The cluster settings apply to a new cluster only; the overlay ones reach `mysql`, `mongo-audit` and `redis` when their pod takes the new template (partition, [below](#database-pods-across-releases)). Production keeps every fsync.

Disk space (#3123): this overlay shortens Prometheus retention and keeps Jaeger traces in `/tmp`. Deploys never prune: on an existing cluster, delete the old PVC once the new Jaeger pod runs (`kubectl -n trading-model delete pvc jaeger-data`).

## Setup, once

```bash
kind create cluster --config deploy/staging-local/kind.yaml
docker update --memory 12g --memory-swap 12g --cpus 12 trading-staging-control-plane   # kind has no limit setting (issue #2160)
docker compose -p trading-staging -f deploy/staging-local/docker-compose.yml --env-file ~/.trading-staging/env up -d minio
bash deploy/staging-local/bootstrap.sh prereqs      # ingress-nginx, cert-manager, VPA CRD, Sealed Secrets, metrics-server, rwx-csi
OVERLAY=staging-local bash scripts/init-sealed-secrets.sh   # then commit the overlay's sealed-secrets.yaml
bash deploy/staging-local/bootstrap.sh identities   # KUBECONFIG_STAGING_APP / _CLUSTER of the environment staging
```

MinIO: bucket `trading-staging-backup` (Object Lock compliance, 31 days, the
lifecycle rules of [BACKUP_DR.md](BACKUP_DR.md#off-site-tiers) under `staging/`),
user `staging-backup` (no delete right, ADR-0033); bucket
`trading-staging-audit-anchor` (Object Lock), user `staging-anchor` (put, get,
list, ADR-0027). Their keys and the age recipient go to the environment
`staging` (`BACKUP_S3_*`, `AUDIT_ANCHOR_*`, `BACKUP_AGE_RECIPIENTS`).

MinIO's region is `eu-west-3` (`MINIO_SITE_REGION` in the compose file), so
the checks of `backup-bucket-check.sh` and `deploy.yml` see an EU region. To
change it, in this order:

1. Restart MinIO: `docker compose -p trading-staging -f deploy/staging-local/docker-compose.yml --env-file ~/.trading-staging/env up -d minio`
2. Check: `aws --endpoint-url http://127.0.0.1:9000 s3api get-bucket-location --bucket trading-staging-backup` returns `eu-west-3`.
3. Set `BACKUP_S3_REGION` and `AUDIT_ANCHOR_REGION` to `eu-west-3` in the GitHub environment `staging`, and `BACKUP_S3_REGION` in `backup-key-check` and `sealed-secrets-key-backup`.
4. Redeploy staging. MinIO rejects signatures from another region, so the pods, `backup-key-check.yml` and `sealed-secrets-key-backup.yml` need the new value at the same time (until then `BackupOffsiteCopyFailed` fires and the audit anchors fail).

The pre-migration backup of `deploy.yml` runs the `db-backup` template of the release in place, which may not sign for this region: outside production it is not copied off-site and stays on `backup-data` (issue #2724).

## Runner

In a container, without the Docker socket. Registered once with a
registration token (valid 1 h): GitHub has no API to create the fine-grained
token an ephemeral runner needs, and no long-lived token is stored. Its
credentials stay in the volume `runner-data`, so restarts keep the registration:

```bash
RUNNER_TOKEN=$(gh api -X POST repos/docteur-turboss/trading-model/actions/runners/registration-token -q .token) \
  docker compose -p trading-staging -f deploy/staging-local/docker-compose.yml --env-file ~/.trading-staging/env up -d runner
```

Register again (same command, after `docker volume rm trading-staging_runner-data`)
if the runner is removed in Settings → Actions → Runners.

### Runner isolation

The runner is persistent (not ephemeral) and the repository is public: a fork
pull request runs its own version of the workflows, so it can add a job with
`runs-on: [self-hosted, trading-staging]`. That job would reach the Docker
network `kind` (MinIO, kind API server) and could leave a backdoor in
`/runner/data` that steals `KUBECONFIG_STAGING_APP` / `_CLUSTER` at the next
staging deploy (issue #842).

- Keep **Settings → Actions → General → "Require approval for all external
  contributors"**, and read the workflow changes of a fork run before approving it.
- `deploy.yml`, `sealed-secrets-key-backup.yml` and `backup-key-check.yml` check
  it (`scripts/check-environment-protection.mjs --fork-approval`, needs
  `ENVIRONMENT_READ_TOKEN`) in their GitHub-hosted `check-environment` job when
  they target this runner. A wrong or unreadable value fails it, so the runner
  never receives their secrets (issues #842, #860, #1135). A preflight stops
  there too.
- Runner groups need an organization, which this repository does not have: the
  approval setting is the only barrier.
- After any doubt (an unexpected job on the runner, a fork run approved by
  mistake), purge the runner: delete it in Settings → Actions → Runners, then
  `docker compose -p trading-staging -f deploy/staging-local/docker-compose.yml rm -sf runner`,
  `docker volume rm trading-staging_runner-data`, register it again (command
  above), then revoke the staging deploy tokens (a stolen one stays valid up
  to 168 h): `scripts/deploy-identity.sh app --revoke` and `cluster --revoke`
  with the arguments of `bootstrap.sh identities` (ADR-0041), then
  `bash deploy/staging-local/bootstrap.sh identities`.

**Accepted risk (project owner, 2026-11-23, issue #2182).** The runner stays
persistent (ephemeral mode needs a long-lived admin token). Once compromised it
can steal the secrets of the next job: `KUBECONFIG_STAGING_*`, the SealedSecrets
backup kubeconfig and, while `BACKUP_KEY_CHECK_RUNNER` names it, the escrow age
identity (ADR-0034). The escrow check runs here only because no GitHub-hosted
runner reaches the local MinIO. When a real off-site bucket exists, delete
`BACKUP_KEY_CHECK_RUNNER` and, once a production cluster exists,
`SEALED_SECRETS_BACKUP_RUNNER`. Never point `BACKUP_KEY_CHECK_RUNNER` at this
runner for any other bucket.

## SealedSecrets key backup

Until a production cluster exists, `sealed-secrets-key-backup.yml` (ADR-0035)
backs up the controller keys of this cluster, on the same runner (repository
variable `SEALED_SECRETS_BACKUP_RUNNER=trading-staging`; kubectl, age and
rclone are installed on it, no Docker). Environment `sealed-secrets-key-backup`:
`SEALED_SECRETS_BACKUP_KUBECONFIG` from
`bash scripts/sealed-secrets-backup-identity.sh --server https://trading-staging-control-plane:6443`
(stored by `bootstrap.sh identities`, hence also by `rebuild`, while the
variable is `trading-staging`),
the `staging-backup` MinIO user and the `BACKUP_*` variables of `staging`,
`BACKUP_MIN_RECIPIENTS=1` (one age key here). The copy lands in the local
MinIO, on the same machine: it survives the loss of the cluster, not of the
laptop. For production, delete `SEALED_SECRETS_BACKUP_RUNNER` and
`BACKUP_MIN_RECIPIENTS`, then fill the environment with the production values.

## Database pods across releases

The staging overlay runs one pod per StatefulSet, so a rolling update would cut
the database for the stop, image pull and start. The `staging-local` overlay holds
`mysql`, `redis`, `redis-sentinel`, `mongo-audit`, `grafana` and `loki` with
`updateStrategy.rollingUpdate.partition: 1` (issues #700, #709, enforced by
`tests/k8s/check-overlays.mjs`). `prometheus` and `alertmanager` keep partition 0,
so their rules and scrape jobs follow the release (issue #2323).

- a deploy never restarts the held pods, even when one is deleted or evicted: it
  comes back with the template of its revision (ConfigMaps mounted by a bare name
  are read as the last deploy left them);
- a new cluster (or a deleted StatefulSet) gets the current template;
- until restarted, they lack what the new template adds (for example exporters:
  `MySQLDown`, `RedisDown`, `MongoDBDown` then stay silent);
- except `redis`: `deploy-release.sh redis-last` updates `redis-0` through a
  temporary `redis-1` and two Sentinel failovers at each deploy (issue #2882,
  ADR-0090). From a `redis-0` older than ADR-0090, writes of one second can be
  lost once. The PVC `redis-data-redis-1` stays: delete it to free the disk.
To take a new template, plan the restart (database down meanwhile) outside a
deploy. `redis` alone needs none. Release `redis-sentinel` together with `redis`:
a node restarted alone waits for the master its sentinel still names (PR #579).

```bash
NS=trading-model-staging
for sts in redis redis-sentinel; do   # or: mysql, mongo-audit, grafana, loki (one at a time)
  kubectl -n "$NS" patch sts "$sts" -p '{"spec":{"updateStrategy":{"rollingUpdate":{"partition":0}}}}'
done
for sts in redis redis-sentinel; do kubectl -n "$NS" rollout status "sts/$sts" --timeout=1800s; done
for sts in redis redis-sentinel; do
  kubectl -n "$NS" patch sts "$sts" -p '{"spec":{"updateStrategy":{"rollingUpdate":{"partition":1}}}}'
done
```

Check the pod, not the StatefulSet status (a partition hides an old template):
`kubectl -n "$NS" get pod <x>-0 -o jsonpath='{.metadata.labels.controller-revision-hash}'`
must print `kubectl -n "$NS" get sts <x> -o jsonpath='{.status.updateRevision}'`.

If the restarted pod never turns ready, fix the template and delete the pod
(`OrderedReady`). If `redis-0` waits for a master, also
`kubectl -n "$NS" rollout restart sts/redis-sentinel`.

A failed deploy rolls `redis` back to the revision its pod ran, possibly older
than the last release: check the image of `sts/redis` before a planned restart,
and restore it with `kubectl -n "$NS" rollout undo sts/redis --to-revision=<n>`
(`kubectl -n "$NS" get controllerrevision | grep ^redis-`).

## Recreate pause (risk-execution, model-evaluator)

Both run one pod with `strategy: Recreate` (ADR-0064, ADR-0049), so their API and
bus consumption pause during a rollout. `deploy-release.sh prepull` pulls image N
onto the node first, through a throwaway pod `prepull-<deployment>`, to keep the
pull out of the pause; a failed pre-pull only warns.

## Between deploys

The cluster may be stopped between two deploys. Nothing runs and no alert fires
while it is down.

```bash
docker stop trading-staging-runner trading-staging-control-plane trading-staging-minio
```

Start MinIO first (the audit anchors and backups write to it), then the node,
then the runner:

```bash
docker start trading-staging-minio trading-staging-control-plane
kubectl --context kind-trading-staging get pods -A    # wait until every pod is Running/Ready or Completed
docker start trading-staging-runner
```

Then run the smoke test: `bash deploy/k8s/scripts/deploy-k8s.sh -n trading-model-staging smoke-test`.

While it is down:

- backups, retention and audit-chain verification do not run; the SealedSecrets
  key backup and `backup-key-check.yml` jobs that target this runner stay queued
  or fail;
- no PITR gap for a short stop; `BackupPitrGap` fires only if the stop outlasts
  the MySQL binlog retention or the MongoDB oplog window
  ([Point-in-time archives](BACKUP_DR.md#point-in-time-archives-adr-0031));
- after the start, the `*Stale` backup, retention and audit-chain alerts may
  fire until the next run;
- every pod restarts: wait for the cold start of the databases before the smoke test.

Stop it only when no backup window (02:00 to 04:00 UTC) matters to you, and
start it before a deploy: `deploy.yml` fails otherwise.

## Rebuild from scratch

`bash deploy/staging-local/bootstrap.sh rebuild <tag>`, run by the owner: asks for the cluster name, backs up the SealedSecrets key off-site, deletes and recreates the cluster, runs `prereqs` and `identities`, restores the key, runs `deploy.yml` for `<tag>`, then restores the newest MySQL/MongoDB backup of MinIO. Needs the variables of `backup-sealed-secrets-key.sh` and `~/.trading-staging/backup-age-identity.txt`. No fresh data backup is taken first: up to 24 h of MySQL/MongoDB data after the last scheduled backup is lost. Duration: not measured yet (owner to add after the first run). Check with `deploy.yml` `preflight_only=true`.

## Renewal and teardown

- The deploy tokens last 168 h: run `bootstrap.sh identities` again before a
  deploy once they have expired ("Configure kubeconfigs" fails otherwise).
- A release that adds or changes a ClusterRole or ClusterRoleBinding needs
  `bootstrap.sh identities` again, from a checkout of that release, before its
  deploy (ADR-0041); "Check overlay ClusterRoles" stops the deploy otherwise.
- A new kind cluster has a new Sealed Secrets key: seal again
  (`init-sealed-secrets.sh`) and commit.
- A release that adds a key to `trading-model-secrets` must add it here too
  (`MONGO_AUDIT_KEYFILE` is `openssl rand -hex 64`). Seal only the new keys into
  the existing file, never `init-sealed-secrets.sh` (new values would no longer
  match the initialized databases):
  `kubectl create secret generic trading-model-secrets -n trading-model-staging --from-literal=<KEY>="$(openssl rand -hex 24)" --dry-run=client -o yaml | kubeseal --controller-namespace sealed-secrets --merge-into deploy/k8s/overlays/staging-local/sealed-secrets.yaml`.
  kubeseal 0.27 rewrites the file as JSON: keep the YAML, add only the new lines.
- Teardown (Docker Desktop's disk image lives on C: and never shrinks):
  `kind delete cluster --name trading-staging` and
  `docker compose -p trading-staging -f deploy/staging-local/docker-compose.yml down`
  (add `-v` to drop MinIO's data).
