# Local staging (kind)

The GitHub environment `staging` deploys to a kind cluster on the operator's
machine. `deploy.yml` runs there on a self-hosted runner, since GitHub-hosted
runners cannot reach `127.0.0.1`. There is no production target until ADR-0098 is decided.

| Piece | Where |
|-------|-------|
| Cluster `trading-staging` (kind v0.27.0, as the CI `k8s` job) | `deploy/staging-local/kind.yaml` |
| MinIO (audit anchors, off-site backups) and the runner | `deploy/staging-local/docker-compose.yml`, project `trading-staging`, both on the Docker network `kind` |
| Overlay | `deploy/k8s/overlays/staging-local`: `staging` + self-signed TLS, egress to MinIO `172.18.0.200:9000`, data StatefulSets held by a partition ([below](#database-pods-across-releases)) |
| Local secrets | `~/.trading-staging/env` (keys `MINIO_ROOT_USER`, `MINIO_ROOT_PASSWORD` required; `MINIO_IP`, `RUNNER_TOKEN` optional) and `~/.trading-staging/backup-age-identity.txt` (private age key of the staging backups): never committed |

The Ingress answers on `https://localhost:9443` (self-signed certificate).
The compose stack keeps `http://localhost:8449` (edge-proxy).

## Selection in deploy.yml

- Environment `staging`: keep its branch and tag rule
  ([DEPLOY.md](DEPLOY.md#protect-the-environments), issue #847).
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
| `kind.yaml` | etcd `--unsafe-no-fsync`, no leader election (controller-manager, scheduler), node lease 240 s with controller-manager `--node-monitor-grace-period=300s` (below that, the node goes NotReady every minute) | etcd may be corrupt: rebuild the cluster |
| `bootstrap.sh prereqs` | cert-manager `--leader-elect=false`, ingress-nginx `--election-ttl=120s` | nothing |
| Overlay, `mysql` | `--innodb-flush-log-at-trx-commit=2`, `--sync-binlog=0` | about 1 s of commits |
| Overlay, `redis` | `--appendfsync no` | about 30 s of bus journal entries |

The cluster settings apply to a new cluster only; the overlay ones reach `mysql` and `redis` when their pod takes the new template (partition, [below](#database-pods-across-releases)).

Disk space (#3123): this overlay shortens Prometheus retention and keeps Jaeger traces in `/tmp`. Deploys never prune: on an existing cluster, delete the old PVC once the new Jaeger pod runs (`kubectl -n trading-model-staging delete pvc jaeger-data`).

## Memory budget (#5275)

`%USERPROFILE%\.wslconfig` (outside the repository) caps WSL at `memory=20GB`. The permanent containers of the host stay within 16 GiB in total:

| Container | Limit |
|-----------|-------|
| `trading-staging-control-plane` (kind) | 9 GiB (pods use 4.8 GiB at the 7-day peak, requests 5.8 GiB) |
| `trading-staging-runner` | 2 GiB |
| `trading-staging-minio` | 1 GiB |
| `loguard-ci-runner-1` (lo-guard repository) | 4 GiB |

Raising one limit means lowering another. A `docker run` started on this host gets a `--memory`.

## Setup, once

```bash
kind create cluster --config deploy/staging-local/kind.yaml
docker update --memory 9g --memory-swap 9g --cpus 12 trading-staging-control-plane   # kind has no limit setting (issue #2160)
docker compose -p trading-staging -f deploy/staging-local/docker-compose.yml --env-file ~/.trading-staging/env up -d minio
bash deploy/staging-local/bootstrap.sh prereqs      # ingress-nginx, cert-manager, VPA CRD, metrics-server, rwx-csi
bash deploy/staging-local/bootstrap.sh kubeconfig   # KUBECONFIG_STAGING of the environment staging (kind admin)
```

MinIO: bucket `trading-staging-backup` (Object Lock compliance, 30 days, the
lifecycle rules of [BACKUP_DR.md](BACKUP_DR.md#off-site-tiers) under `staging/`),
user `staging-backup` (no delete right, ADR-0033); bucket
`trading-staging-audit-anchor` (Object Lock), user `staging-anchor` (put, get,
list, ADR-0027). Their keys and the age recipient go to the environment
`staging` (`BACKUP_S3_*`, `AUDIT_ANCHOR_*`, `BACKUP_AGE_RECIPIENTS`).

Second off-site bucket (`BACKUP_S3_SECONDARY_*`): Backblaze B2, `eu-central-003`
([sheet](../compliance/third-party-dpas.md#backblaze-b2-second-off-site-backup-bucket)),
with a key that cannot delete files. Its lifecycle rules keep `staging/daily/` 7 days,
not 30, to stay within the 10 GB free tier (about 0.8 GB of backups a day on 2026-12-28),
and its default Object Lock retention is 7 days too (read in the Backblaze console on
2026-12-30, #5196). `backup-bucket-check.sh` expects 30 days, so it warns, which does
not block a staging deploy. `BACKUP_S3_ALLOWED_REGIONS` lists `eu-west-3 eu-central-003`.

MinIO's region is `eu-west-3` (`MINIO_SITE_REGION` in the compose file), so
the checks of `backup-bucket-check.sh` and `deploy.yml` see an EU region. To
change it, in this order:

1. Restart MinIO: `docker compose -p trading-staging -f deploy/staging-local/docker-compose.yml --env-file ~/.trading-staging/env up -d minio`
2. Check: `aws --endpoint-url http://127.0.0.1:9000 s3api get-bucket-location --bucket trading-staging-backup` returns `eu-west-3`.
3. Set `BACKUP_S3_REGION` and `AUDIT_ANCHOR_REGION` to `eu-west-3` in the GitHub environment `staging`, and `BACKUP_S3_REGION` in `backup-key-check`.
4. Redeploy staging. MinIO rejects signatures from another region, so the pods and `backup-key-check.yml` need the new value at the same time (until then `BackupOffsiteCopyFailed` fires and the audit anchors fail).

The pre-migration backup of `deploy.yml` runs the `db-backup` template of the release in place, which may not sign for this region: outside production it is not copied off-site and stays on `backup-data` (issue #2724).

## Runner

In a container, without the Docker socket. Registered once with a
registration token (valid 1 h); no long-lived token is stored. Its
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
`/runner/data` that steals `KUBECONFIG_STAGING` at the next
staging deploy (issue #842).

- Keep **Settings → Actions → General → "Require approval for all external
  contributors"**, and read the workflow changes of a fork run before approving it.
- `deploy.yml` and `backup-key-check.yml` check
  it (`scripts/check-environment-protection.mjs --fork-approval`, needs
  `ENVIRONMENT_READ_TOKEN`) in their GitHub-hosted `check-environment` job when
  they target this runner. A wrong or unreadable value fails it, so the runner
  never receives their secrets (issues #842, #860, #1135).
- After any doubt (an unexpected job on the runner, a fork run approved by
  mistake), purge the runner: delete it in Settings → Actions → Runners, then
  `docker compose -p trading-staging -f deploy/staging-local/docker-compose.yml rm -sf runner`,
  `docker volume rm trading-staging_runner-data`, register it again (command
  above). The kind admin certificate in `KUBECONFIG_STAGING` cannot be revoked
  (valid one year): rebuild the cluster ([below](#rebuild-from-scratch)), which
  stores a new one.

**Accepted risk (project owner, 2026-11-23, issue #2182).** The runner stays
persistent. Once compromised it
can steal the secrets of the next job: `KUBECONFIG_STAGING`, `SOPS_AGE_KEY` of
`staging` and, while `BACKUP_KEY_CHECK_RUNNER` names it, the escrow age
identity (ADR-0034). When a real off-site bucket exists, delete
`BACKUP_KEY_CHECK_RUNNER`. Never point `BACKUP_KEY_CHECK_RUNNER` at this
runner for any other bucket.

## Database pods across releases

The staging overlay runs one pod per StatefulSet, so a rolling update would cut
the database for the stop, image pull and start. The `staging-local` overlay holds
`mysql` and `loki` with
`updateStrategy.rollingUpdate.partition: 1` (issues #700, #709). Prometheus and Alertmanager roll on a rules or config change
(checksum annotation, ALERTING.md). `redis` keeps partition 0: it must
load the ACL users of each release (issue #2882): a deploy that changes its template restarts it
(the bus pauses, the journal is reloaded from the AOF).

- a deploy never restarts the held pods;
- a pod deleted, evicted or restarted comes back with the template of its
  revision (ConfigMaps mounted by a bare name are read as the last deploy left
  them);
- a new cluster (or a deleted StatefulSet) gets the current template;
- until restarted, they lack what the new template adds (for example exporters:
  `MySQLDown` then stays silent).

To take a new template, plan the restart (database down meanwhile) outside a
deploy.

```bash
NS=trading-model-staging
sts=mysql   # or: loki (one at a time)
kubectl --as=trading-model-deployer -n "$NS" patch sts "$sts" -p '{"spec":{"updateStrategy":{"rollingUpdate":{"partition":0}}}}'
kubectl -n "$NS" rollout status "sts/$sts" --timeout=1800s
kubectl --as=trading-model-deployer -n "$NS" patch sts "$sts" -p '{"spec":{"updateStrategy":{"rollingUpdate":{"partition":1}}}}'
```

Check the pod, not the StatefulSet status (a partition hides an old template):
`kubectl -n "$NS" get pod <x>-0 -o jsonpath='{.metadata.labels.controller-revision-hash}'`
must print `kubectl -n "$NS" get sts <x> -o jsonpath='{.status.updateRevision}'`.

If the restarted pod never turns ready, fix the template and delete the pod
(`OrderedReady`).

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

Then run the smoke test: `bash deploy/k8s/scripts/release.sh smoke-test trading-model-staging`.

While it is down:

- backups, retention and audit-chain verification do not run; the
  `backup-key-check.yml` jobs that target this runner stay queued or fail;
- no PITR gap for a short stop; `BackupPitrGap` fires only if the stop outlasts
  the MySQL binlog retention
  ([Point-in-time archives](BACKUP_DR.md#point-in-time-archives-adr-0031));
- after the start, the `*Stale` backup, retention and audit-chain alerts may
  fire until the next run;
- every pod restarts: wait for the cold start of the databases before the smoke test.

Stop it only when no backup window (02:00 to 04:00 UTC) matters to you, and
start it before a deploy: `deploy.yml` fails otherwise.

## Rebuild from scratch

`bash deploy/staging-local/bootstrap.sh rebuild <tag>`, run by the owner: asks for the cluster name, deletes and recreates the cluster, runs `prereqs` and `kubeconfig`, runs `deploy.yml` for `<tag>` (secrets from the SOPS file), then restores the newest MySQL backup of MinIO. Needs the variables of `fetch-offsite.sh` and `~/.trading-staging/backup-age-identity.txt`. No fresh data backup is taken first: up to 24 h of MySQL data after the last scheduled backup is lost.

## Renewal and teardown

- The kind admin certificate lasts one year: run `bootstrap.sh kubeconfig`
  again before it expires ("Configure kubeconfig" fails otherwise).
- A release that adds a key to `trading-model-secrets` must add it to
  `deploy/k8s/overlays/staging-local/secrets.enc.yaml` too (`sops edit`,
  [secrets.md](secrets.md)); never draw new values for existing keys: they
  would no longer match the initialized databases.
- Teardown (why: [AGENTS.md](../../AGENTS.md)): `kind delete cluster --name trading-staging` and
  `docker compose -p trading-staging -f deploy/staging-local/docker-compose.yml down` (`-v` drops MinIO's data).
