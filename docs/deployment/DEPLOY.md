# Deployment

## Local deployment (development)

See the [quickstart](../getting-started/quickstart.md). Images and registry: [DOCKER.md](DOCKER.md#images-and-registry). Compose is a local development stack only: no workflow deploys it (the CI deploy path of ADR-0086 was retired in #3535).

## Kubernetes deployment (GitHub Actions)

Deploys run through the `Deploy` GitHub Actions workflow (`.github/workflows/deploy.yml`).

### Trigger

Open the **Actions** tab → **Deploy** → **Run workflow**, then select:

| Input | Description |
|-------|-------------|
| `environment` | `staging` only: the production target is recreated once ADR-0098 is decided |
| `image_tag` | Required: release to deploy, `v1.2.3` or `1.2.3` (prereleases too). Any other tag (`latest`, free tag) fails the run. Resolved to image digests before anything is applied |
| `rollback` | Full rollback to the previous release `image_tag`, with no backup or migration: see [Rollback](#rollback) |

A MySQL-only `db-backup` Job runs before the migrations; its end time, in the run summary, is the `--until` point of `restore-k8s.sh` after a failed migration.

### Source of the manifests and migrations

For a release `image_tag`, the workflow checks out that git tag, whatever branch
it was dispatched from: overlay, chart, node agents, migrations and scripts come from the
release (commit in the log and in annotation `trading-model.dev/git-sha`).
A tag older than a script the workflow calls fails the deploy: deploy that release
with the workflow it was tagged with, or release again.

### Prerequisites (secrets)

The environment `staging` targets a local kind cluster through a
self-hosted runner: [STAGING_LOCAL.md](STAGING_LOCAL.md) (`STAGING_RUNNER`, `K8S_OVERLAY`).

Secrets of the GitHub **environment** `staging`, never repository secrets:

| Secret | Purpose |
|--------|---------|
| `KUBECONFIG_STAGING` | base64 kubeconfig, admin of the cluster acting as `trading-model-deployer`, the only account the admission policy lets write workloads (`bash deploy/staging-local/bootstrap.sh kubeconfig`, which also applies the policy): the deploy also applies CRDs, ClusterRoles and the node agents |
| `SOPS_AGE_KEY` | age private key of the environment's secrets file ([secrets.md](secrets.md)) |
| `ALERTMANAGER_SLACK_WEBHOOK_URL` | Slack webhook of the Alertmanager receiver ([ALERTING.md](../operations/ALERTING.md)) |
| `ALERTMANAGER_DEADMAN_URL` | Dead man's switch URL that receives `Watchdog` |
| `ALERTMANAGER_PUSHOVER_USER_KEY` | Pushover user key (paging receiver) |
| `ALERTMANAGER_PUSHOVER_TOKEN` | Pushover application token (paging receiver) |
| `GATEWAY_CANARY_KEY` | API key of the api-gateway canary (stored as Secret `gateway-canary-key`); the deploy fails without it |

The deploy fails before any change when an `ALERTMANAGER_*` secret is empty.

### Protect the environments

Environments that hold secrets are limited by hand (issue #847), then checked by
`scripts/check-environment-protection.mjs` (its `RULES` table), with the repository secret
`ENVIRONMENT_READ_TOKEN` (fine-grained PAT, "Administration: read", this repository only):

- `staging` (`KUBECONFIG_STAGING`, `BACKUP_S3_*`, `AUDIT_ANCHOR_*`): "Selected
  branches and tags" with exactly the branches `development`, `main` and
  `release/*` and the tag rule `v*` (the release deploys its tag).
  A gap is a warning in the `check-environment` job of `deploy.yml`, it does not block.
  Exception: a deploy on the self-hosted runner fails unless fork PR workflows need approval ([STAGING_LOCAL.md](STAGING_LOCAL.md#runner-isolation), issue #842).
- `release` (approval of `release.yml` before any image is published or signed): a required
  reviewer and the tag rule `v*`. "Prevent self-review" stays off while the owner pushes
  the tags. `release.yml` checks it first. The orchestrator approves
  the tags it pushes itself, under the owner's account (ADR-0038 §7).
- `backup-key-check` (`BACKUP_ESCROW_AGE_IDENTITY`, the key that decrypts every
  backup): "Selected branches and tags" with exactly the branch `main`, **before**
  storing the escrow key. No required reviewer: it would hold the weekly
  scheduled run until someone approves it (ADR-0034). `backup-key-check.yml`
  checks it before the only job that reads the escrow key.

Grafana is reachable only from `GRAFANA_ALLOWED_CIDRS` ([ENV.md](ENV.md)); behind a CDN or proxy, list the proxy address. Unset, the overlay's allow-list applies and none opens it to the Internet (base: private and loopback ranges; `staging`: a placeholder that lets nobody in; overlay `staging-local`: `172.18.0.0/16`, the kind network).

### Prerequisites (off-site backup bucket)

Once per environment, before the first `db-backup` run: set the bucket's
lifecycle rules and read them back
([BACKUP_DR.md, Off-site tiers](BACKUP_DR.md#off-site-tiers), ADR-0032).

### Deployment phases

```
0. Resolve the release ref and check out its tag
1. Configure kubectl (KUBECONFIG_STAGING)
2. Resolve every image tag to a digest (fails if the release was not published), verify the signatures
3. Check secrets (SOPS file decrypts with SOPS_AGE_KEY, every key, no CHANGE_ME), ingress hosts and edgeProxy.podCidr (warnings)
4. Apply the application secrets, install the cluster prerequisites (`release.sh cluster-prereqs`: Prometheus Operator CRDs, cert-manager CSI driver, admission policy of the SPIFFE identities) and check them, apply the node agents
5. Apply overlay (deploy/k8s/overlays/<env>: namespace, ClusterRoles, databases, observability, SPIFFE CA Issuer, by digest; Redis held), wait for MySQL and Redis
6. Deploy the services: `release.sh app`, helm upgrade --install (rolled back on failure) of deploy/helm/trading-model
   (values.yaml + values-<env>.yaml [+ values-<K8S_OVERLAY>.yaml], digests); hooks run the migrations first
7. Roll Redis, smoke test, `verify-market-data`, then `verify-release` (see "Release verification")
```

Keys and values: [secrets.md](secrets.md). Service configuration is `services.<name>.config` in
the chart values: a change rolls the pods (`checksum/config` annotation). The Helm release
`trading-model` is stored in ConfigMaps (`HELM_DRIVER=configmap`). The release version and
git SHA are Deployment annotations (`trading-model.dev/release-version`, `trading-model.dev/git-sha`).

**Ingestion during a release.** financial-scraper and trader-trainer run one pod with
strategy `Recreate` (trader-trainer: StatefulSet): the old pod stops before the new one starts, so their API and
collection pause about a minute (candles are backfilled, order books of the gap are lost);
`release.sh app` pulls the images on every node first (DaemonSet `image-prepull`), so the
pause holds no layer download (one pull at a time held them down 3 min, issue #4261).
risk-execution is a StatefulSet like trader-trainer (ADR-0094, one pod, old one stops first): its API and bus consumption pause.
`Verify market data resumed` waits up to
10 min for `fs_candles_persisted_total` > 0 on the new pod, then only warns
(`MARKET_DATA_RECOVERY_TIMEOUT` / `MARKET_DATA_RECOVERY_MODE=warn`).

Rollback on failure is automatic ([Rollback](#rollback)).

- **Failure or cancellation after "Apply overlay" started**: the rollback runs
  (Slack event `rolled-back`).
- **Failure before "Apply overlay"**: no rollback (Slack `failed-before-overlay`).
  Never undone automatically: the application secrets, the cluster prerequisites,
  the node agents.

## Replicas and the HPA

The chart sets no `spec.replicas` on a Deployment driven by an HPA (`api-gateway`, `edge-proxy`). `financial-scraper`, `trader-trainer` (ADR-0044) and `risk-execution` run one pod (`singleton`); the last two are StatefulSets (ADR-0094), `financial-scraper` is `Recreate`.

## Rollback

Rollback is automatic in the `Deploy` workflow:

- a failed "Deploy the services" (hook, rollout, timeout) is undone by `release.sh app`: it stops the trader-trainer and risk-execution StatefulSets (`stop-statefulsets`), then the chart returns to its previous revision (`helm rollback`; same stop before "Rollback on failure" and the full rollback);
- a later failure (Redis, smoke test, verify) runs "Rollback on failure": `helm rollback` of the chart, and `release.sh rollback-redis`, which returns the Redis StatefulSets to the revisions recorded before the overlay. Their data is not restored;

The chart rollback restores the images, configuration, NetworkPolicies, PDBs and HPAs of the services. It does not restore the overlay (databases, observability, SPIFFE CA Issuer, CronJobs), the node agents, the CSI driver or the schema: migrations already applied stay applied (ADR-0040). PVCs of the chart are never deleted (`helm.sh/resource-policy: keep`).

For a complete return to N-1, run `Deploy` again with `rollback: true` and the N-1 tag: it applies the overlay of N-1, deletes the NetworkPolicies only N has outside the chart (`release.sh prune-network-policies`: N's `default-deny-all` would cut N-1 pods off DNS), then `helm upgrade --no-hooks` with the chart of N-1 (no migration), smoke (N-1's script) and verify-release (N's script: N-1's queries a Prometheus its operator can no longer create under the admission policy) as for an upgrade (`tests/k8s/run-kind.sh upgrade` runs both). Objects that exist only in N's overlay are not deleted. It is refused when the live schema has a migration N-1 lacks whose file in N carries a `-- contract:` line (or is missing): `migrate-down` first (below). Additive migrations stay: N-1 runs on them (ADR-0040). Dispatch it from the tag of release N: it runs the schema, NetworkPolicy, Redis and verify-release steps with N's `release.sh` (N-1's does not know N's Redis downgrade, issue #3870). A tag older than the chart cannot be redeployed this way: run the `deploy.yml` of that tag.

```bash
gh workflow run deploy.yml --ref v<N> \
  -f environment=staging -f image_tag=v<N-1> -f rollback=true
```

By hand (also when GHCR or Sigstore is unavailable and the workflow fails at `Resolve and verify image digests`; images stay cached on the nodes):

```bash
HELM_DRIVER=configmap helm history trading-model -n trading-model-staging
HELM_DRIVER=configmap helm rollback trading-model <revision> -n trading-model-staging --wait
```

`release.sh migrate-down <ns> [N|all]` rolls the schema back: see [Database rollback](#database-rollback).

### Release verification

After the smoke test, `deploy.yml` runs `release.sh verify-release <ns>`. Each pass checks
an API call through `edge-proxy` (200 expected, with the key of Secret `gateway-canary-key`,
GitHub secret `GATEWAY_CANARY_KEY`, never printed) and no `severity="critical"` alert firing
(`Watchdog` excluded). Any failed pass over the window triggers "Rollback on failure".

Critical alerts already firing before the deploy are recorded (`release.sh
firing-critical`, `VERIFY_BASELINE_FILE`) and only reported (same `alertname` +
`job` = same alert). By default the market-data check only warns and
`MarketDataStale` is ignored (`MARKET_DATA_RECOVERY_MODE=warn`, `VERIFY_REQUIRE_FRESH_DATA=false`).

| Variable (GitHub environment) | Default | Role |
|---|---|---|
| `VERIFY_WINDOW_SECONDS` | `600` | Observation window (`0` = one pass) |
| `VERIFY_INTERVAL_SECONDS` | `60` | Pause between passes |
| `MARKET_DATA_RECOVERY_MODE` | `warn` | Candles not back in time: `warn` or `fail` (`release.sh verify-market-data`) |
| `VERIFY_REQUIRE_FRESH_DATA` | `false` | `true` makes stale market data (`MarketDataStale`) fail the gate |
| `VERIFY_EXTERNAL_URL` | unset | Optional real ingress URL (`https://host`) also called with the key, once hosts are defined |

Test: `bash tests/k8s/verify-release.test.sh`; `tests/k8s/run-kind.sh verify` runs the same command.

### Database rollback

The automatic rollback never touches the schema. Roll it back only if the N+1 migrations broke N, once the services run N again, with a recent backup, and with `MIGRATE_TAG` set to the release that **applied** the migrations (an older image lacks the `.down.sql` of newer ones; its digest is resolved and cosign-verified; or pin `MIGRATE_IMAGE`):

```bash
NS=trading-model-staging
# Applied migrations
kubectl exec -n "$NS" mysql-0 -c mysql -- sh -c 'MYSQL_PWD="$MYSQL_ROOT_PASSWORD" mysql -uroot -N -e "SELECT id FROM financial_scraper._migrations ORDER BY id"'
# Roll back the last N migrations (default 1), or all
IMAGE_REGISTRY=ghcr.io/<owner> GITHUB_REPOSITORY=<owner>/<repo> MIGRATE_TAG=vX.Y.Z bash deploy/k8s/scripts/release.sh migrate-down "$NS" [N|all]
```

Verify: rerun the `SELECT` (rolled-back ids are gone), read `kubectl logs -n "$NS" job/db-migrate-down`, run the smoke test.

- Destructive migrations do not return data: `004_fix_market_data_primary_keys` down re-adds `id` to the primary keys, not what the up step discarded. Restore instead (`restore-k8s.sh --until <instant>`, [BACKUP_DR.md](BACKUP_DR.md#point-in-time-restore---until-adr-0031)).
- A failed run resumes at the failed statement: check `_migration_steps` before rerunning.
- `Lock schema_migrations not obtained within 120s`: `SELECT IS_USED_LOCK('schema_migrations')` gives the holder's connection id; wait for it, or `KILL <id>` if that run is dead.
- `Applied migrations changed since they ran`: never edit an applied migration; restore the file and put the change in a new one ([ADR-0040](../adr/0040-locked-resumable-migrations-and-expand-contract.md)).

After any rollback: health endpoints return 200, the smoke test passes (`bash deploy/k8s/scripts/release.sh smoke-test "$NS"`), alerts resolve, post-mortem written. Redeploy only once the cause is fixed and CI is green. To see what changed: `helm history` above, and `kubectl kustomize --load-restrictor LoadRestrictionsNone deploy/k8s/overlays/<env> | kubectl diff -n "$NS" -f -` for the overlay.
