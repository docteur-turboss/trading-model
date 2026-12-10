# Deployment

## Local deployment (development)

See the [quickstart](../getting-started/quickstart.md). Images and registry: [DOCKER.md](DOCKER.md#images-and-registry). Compose is a local development stack only: no workflow deploys it (the CI deploy path of ADR-0086 was retired in #3535).

## Kubernetes deployment (GitHub Actions)

Deploys run through the `Deploy` GitHub Actions workflow (`.github/workflows/deploy.yml`).

### Trigger

Open the **Actions** tab → **Deploy** → **Run workflow**, then select:

| Input | Description |
|-------|-------------|
| `environment` | `staging` or `production` |
| `image_tag` | Required: release to deploy, `v1.2.3` or `1.2.3` (prereleases too). Staging also accepts `latest` (the highest stable release); production refuses anything but a release, before the cluster is reached. Resolved to image digests before anything is applied |
| `rollback` | Full rollback to the previous release `image_tag`, with no backup or migration: see [Rollback](#rollback) |
| `preflight_only` | Run every prerequisite guard and a server-side dry-run of the apply, change nothing: see [Preflight](#preflight) |

### Preflight

`preflight_only: true` runs every guard of a real deploy (each goes on after a
failure), then a server-side dry-run of the applies, overlay and chart (`release.sh dry-run`).
Nothing is written. The run summary lists every guard (never a secret value);
the job fails when one would stop a real deploy.

- Missing GitHub environment (or production protection unreadable without
  `ENVIRONMENT_READ_TOKEN`): the preflight stops in `check-environment`, since a
  job naming the environment would make GitHub create it unprotected.
- First deploy (namespace absent): the application part of the dry-run is
  skipped with a warning.
- A protected environment still asks its reviewers to approve the preflight job.

In production a MySQL-only `db-backup` Job runs before the migrations; its end time, in the run summary, is the `--until` point of `restore-k8s.sh` after a failed migration.

### Source of the manifests and migrations

For a release `image_tag`, the workflow checks out that git tag, whatever branch
it was dispatched from: overlay, chart, node agents, migrations and scripts come from the
release (commit in the log and in annotation `trading-model.dev/git-sha`).
Staging with `latest` keeps the dispatch ref, which may not match the images.
A tag older than a script the workflow calls fails the deploy: deploy that release
with the workflow it was tagged with, or release again.

### Prerequisites (secrets)

The environment `staging` currently targets a local kind cluster through a
self-hosted runner: [STAGING_LOCAL.md](STAGING_LOCAL.md) (`STAGING_RUNNER`, `K8S_OVERLAY`).

Add the cluster kubeconfigs (two per environment, see
[Deploy identities](#deploy-identities)) as base64-encoded secrets of the GitHub
**environment** (Settings → Environments → `staging` / `production`), never as
repository secrets.

| Secret | Environment | Purpose |
|--------|-------------|---------|
| `KUBECONFIG_STAGING_APP` | `staging` | `deploy-app`: application namespace only |
| `KUBECONFIG_STAGING_CLUSTER` | `staging` | `deploy-cluster`: namespaces, ClusterRoles, node-agents |
| `KUBECONFIG_PRODUCTION_APP` | `production` | same, production cluster |
| `KUBECONFIG_PRODUCTION_CLUSTER` | `production` | same, production cluster |
| `SOPS_AGE_KEY` | `staging`, `production` | age private key of the environment's secrets file ([secrets.md](secrets.md)) |

Protect the `production` environment (Settings → Environments → `production`):

- **Required reviewers**: at least one person other than the one who starts the
  deploy; enable "Prevent self-review".
- **Deployment branches and tags**: "Selected branches and tags", with the tag
  rule `v*` only. A deploy dispatched from a working branch is then refused
  before any secret is read: pick the release tag in "Use workflow from".

These settings are made by hand, then checked by the `check-environment` job
of `deploy.yml` (`scripts/check-environment-protection.mjs`), which fails a
production deploy on any gap. It needs the repository secret
`ENVIRONMENT_READ_TOKEN` (fine-grained PAT, "Administration: read", this
repository only).

Also limit the other environments that hold secrets (issue #847):

- `staging` (`KUBECONFIG_STAGING_*`, `BACKUP_S3_*`, `AUDIT_ANCHOR_*`): "Selected
  branches and tags" with exactly the branches `development`, `main` and
  `release/*` (the orchestrator runs `preflight_only` from the release branch
  before its merge) and the tag rule `v*` (the release deploys its tag).
  A required reviewer is advised, not checked.
- `release` (approval of `release.yml` before any image is published or signed): a required
  reviewer and the tag rule `v*`. "Prevent self-review" stays off while the owner pushes
  the tags. `release.yml` checks it first (`ENVIRONMENT_READ_TOKEN`). The orchestrator approves
  the tags it pushes itself, under the owner's account (ADR-0038 §7).
- `backup-key-check` (`BACKUP_ESCROW_AGE_IDENTITY`, the key that decrypts every
  backup): "Selected branches and tags" with exactly the branch `main`, **before**
  storing the escrow key. No required reviewer: it would hold the weekly
  scheduled run until someone approves it (ADR-0034).

The expected rules are the `RULES` table of the script. `backup-key-check.yml`
checks them before the only job that reads the escrow key. For a staging deploy a
missing rule is reported as `::error::` in the preflight summary but does not block.
Exception: a staging deploy on the self-hosted runner fails unless fork pull
request workflows need approval
([STAGING_LOCAL.md](STAGING_LOCAL.md#runner-isolation), issue #842).

### Deploy identities

No admin kubeconfig is stored in GitHub (ADR-0041). With an admin kubeconfig,
once per environment and again before the token expires:

```bash
bash scripts/deploy-identity.sh app     --namespace trading-model | base64 -w0 | gh secret set KUBECONFIG_PRODUCTION_APP     --env production
bash scripts/deploy-identity.sh cluster --namespace trading-model --environment production | base64 -w0 | gh secret set KUBECONFIG_PRODUCTION_CLUSTER --env production
```

A release that changes `app-role.yaml` needs both commands again before its deploy (the identity cannot grant itself rights): the step "Check deploy-app Role" (`check-app-rbac.sh`) stops before any apply and prints the command (staging-local: `bash deploy/staging-local/bootstrap.sh identities`).

| Identity | Rights | Used by |
|----------|--------|---------|
| `deploy-app` | Role `deploy/k8s/deploy-identity/app-role.yaml` in the application namespace | every step except the ones below |
| `deploy-cluster` | ClusterRole `cluster-role.yaml` (read-only on ClusterRoles and their bindings) + a Role in the node-agents namespace | "Apply cluster-scope objects", "Check cluster prerequisites" (CRDs, StorageClass, IngressClass, ClusterIssuer), "Apply SPIFFE node components" |

- **Token rotation.** The token lasts `--duration` (default 168 h): rerun the
  script and replace the secret before expiry (an expired token fails at
  "Configure kubeconfigs", before any change). On a suspected leak add
  `--revoke`: every token issued before stops working.
- **Workload ClusterRoles** (`spire-server`, `spire-agent`, `promtail`) are
  applied by the cluster script as admin; `deploy-cluster` can only read them.
  When a release changes one, run the cluster script again before the deploy,
  or it fails (forbidden).
- **The cluster secret stays sensitive.** `deploy-cluster` deploys the node
  agents (DaemonSets in the privileged `trading-model-node` namespace): a leak
  is close to root on every node (ADR-0041). Prefer a short `--duration` for
  production (for example `24h`, renewed before each deploy).
- **Grafana access**: `GRAFANA_ALLOWED_CIDRS` ([ENV.md](ENV.md)); behind a CDN or proxy, list the proxy address. Also check by hand that the production secrets have `GRAFANA_OIDC_ENABLED=true` and a non-empty `GRAFANA_OIDC_ALLOWED_DOMAINS` (`check-grafana-oidc.sh` only checks the keys exist).
- **Human settings** (cannot be checked by the workflow): required reviewer on
  `production` (above), and a second CODEOWNER on `/.github/`, `/deploy/` and
  `/deploy/k8s/secrets/` in `.github/CODEOWNERS` (only `@docteur-turboss` today).

### Prerequisites (off-site backup bucket)

Once per environment, before the first `db-backup` run: set the bucket's
lifecycle rules and read them back
([BACKUP_DR.md, Off-site tiers](BACKUP_DR.md#off-site-tiers), ADR-0032).

### Deployment phases

```
0. Resolve the release ref (production: vX.Y.Z or vX.Y.Z-rc.N only) and check out its tag
1. Configure kubectl (two kubeconfigs: application and cluster-scope, from secrets)
2. Resolve every image tag to a digest (fails if the release was not published), verify the signatures
3. Check secrets (SOPS file decrypts with SOPS_AGE_KEY, every key, no CHANGE_ME)
   Check ingress hosts and edgeProxy.podCidr (production: no `example.com`, no `PLACEHOLDER`; staging: warning)
4. Apply cluster-scope objects (namespace, ClusterRoles), the application secrets, SPIFFE node components
5. Apply overlay (deploy/k8s/overlays/<env>: databases, observability, SPIRE, by digest; Redis held), wait for MySQL and Redis
6. Deploy the services: `release.sh app`, helm upgrade --install --atomic of deploy/helm/trading-model
   (values.yaml + values-<env>.yaml [+ values-<K8S_OVERLAY>.yaml], digests); hooks run the migrations first
7. Roll Redis, smoke test, `verify-market-data`, then `verify-release` (see "Release verification")
```

Keys and values: [secrets.md](secrets.md). Service configuration is `services.<name>.config` in
the chart values: a change rolls the pods (`checksum/config` annotation). The Helm release
`trading-model` is stored in ConfigMaps (`HELM_DRIVER=configmap`). The release version and
git SHA are Deployment annotations (`trading-model.dev/release-version`, `trading-model.dev/git-sha`).

**Ingestion during a release.** The collector surges a second pod and hands over a
Lease (ADR-0057): the gap is seconds. `Verify market data resumed` waits up to
10 min for `fs_candles_persisted_total` > 0 on the new pod (production: rollback;
staging: warning; `MARKET_DATA_RECOVERY_TIMEOUT` / `MARKET_DATA_RECOVERY_MODE=warn`).
`CollectorNoLeader` fires if no pod holds the Lease for 2 min.

Rollback on failure is automatic ([Rollback](#rollback)).

- **Failure or cancellation after "Apply overlay" started**: the rollback runs
  (Slack event `rolled-back`).
- **Failure before "Apply overlay"**: no rollback (Slack `failed-before-overlay`).
  Never undone automatically: cluster-scope objects, SPIFFE node components, the
  application secrets.

## Production deployment

### Before the first production deploy

Run the preflight (Actions → Deploy → `environment: production`, the release
tag, `preflight_only: true`) until it passes: it checks everything below that
the repository can check, and lists every gap in one run. What stays manual
(owner, with admin rights):

0. **Production-ready objective**: the deploy refuses production until the
   pinned issue labelled `objectif` reads `n/n audits` (every audit of the
   objective has a green decision and a score of at least 80).
1. **GitHub environment `production`** and `ENVIRONMENT_READ_TOKEN`:
   [Prerequisites](#prerequisites-secrets).
2. **Cluster**: the operators and classes of
   [KUBERNETES.md](KUBERNETES.md) (CRDs, `rwx-csi`, IngressClass `nginx`,
   ClusterIssuer), the production pod CIDR in `edgeProxy.podCidr` of
   `deploy/helm/trading-model/values-production.yaml` and the real Ingress hosts.
3. **Deploy identities**: both kubeconfigs, [Deploy identities](#deploy-identities).
4. **Secrets**: the age key in `SOPS_AGE_KEY` and every key encrypted in
   `deploy/k8s/overlays/production/secrets.enc.yaml` ([secrets.md](secrets.md)).
5. **Environment secrets and variables**: `ALERTMANAGER_SLACK_WEBHOOK_URL`,
   `ALERTMANAGER_DEADMAN_URL`, `ALERTMANAGER_PUSHOVER_USER_KEY`,
   `ALERTMANAGER_PUSHOVER_TOKEN` (all four required in staging and production), `SIGNAL_CONTACT_EMAIL`,
   `BACKUP_AGE_RECIPIENTS` (two distinct keys), `BACKUP_S3_*` for an Object Lock
   bucket ([Prerequisites (off-site backup bucket)](#prerequisites-off-site-backup-bucket)), `AUDIT_ANCHOR_*` for the audit
   chain anchor bucket (ADR-0027; `AUDIT_ANCHOR_REGION` is required and must be an EU region).
6. **Compliance**: the `Controller` and `Contact` fields of the
   [data processing register](../compliance/data-processing-register.md);
   the provider, region and DPA of every operator-chosen service of
   [third-party-dpas.md](../compliance/third-party-dpas.md#operator-chosen-services).

Not checked by the preflight: the register or a real rollout.

### Each production release

1. `bun run release:publish` (on `development`), merge its PR into `main`, then `bun run release:tag` ([release.md](../contributing/release.md))
2. Wait for `release.yml`
3. Run the `Deploy` workflow against `production`

### Upgrading from 3.0.x: rewrite the Redis AOF first

Redis 8.x (3.1.0 and later) crash-loops while replaying an AOF increment written
by 7.4.11 (3.0.x, issue #2407):

```
# ==> listpack.c:1788 'lpValidateNext(lp, &p, lpbytes)' is not true
```

Emptying the AOF loses the bus journal (ADR-0073): rewrite it under 7.4 before
the first start on 8.x, once per data volume, with `scripts/redis-aof-rewrite.sh`
(offline: no ACL user may run `BGREWRITEAOF`). It prints the key count; the node
on 8.x must report the same `DBSIZE`. Only nodes with the AOF on are concerned.
Rewrite on a Docker or Kubernetes volume, never on a Windows bind mount
(the rewrite fails there).

Kubernetes, before the `Deploy` of 3.1.x (the bus is down until Redis is back):

```bash
OLD=redis@sha256:ff02b58f971e7d7d156a1267e283fcbbeee91773b6aa36c49dac28ecfe28eadf   # 7.4.11
kubectl -n "$NS" scale statefulset redis --replicas=0
kubectl -n "$NS" wait --for=delete pod -l app.kubernetes.io/component=redis --timeout=120s
for i in 0 1 2; do
  kubectl -n "$NS" run "redis-aof-rewrite-$i" --rm -i --restart=Never --image="$OLD" --overrides='{"spec":{"securityContext":{"runAsNonRoot":true,"runAsUser":999,"runAsGroup":999,"fsGroup":999,"seccompProfile":{"type":"RuntimeDefault"}},"containers":[{"name":"rewrite","image":"'"$OLD"'","command":["sh","-s"],"stdin":true,"stdinOnce":true,"securityContext":{"allowPrivilegeEscalation":false,"capabilities":{"drop":["ALL"]}},"volumeMounts":[{"name":"data","mountPath":"/data"}]}],"volumes":[{"name":"data","persistentVolumeClaim":{"claimName":"redis-data-redis-'"$i"'"}}]}}' < scripts/redis-aof-rewrite.sh
done
```

Then run the `Deploy` of 3.1.x: its apply brings the StatefulSet back to 3 pods
on 8.x. A StatefulSet held by `partition` (staging-local) is restarted by hand
instead ([STAGING_LOCAL.md](STAGING_LOCAL.md#database-pods-across-releases)).

Compose, before `docker compose up` on 3.1.x:

```bash
docker compose stop redis
docker run --rm -i -u 999 -v trading-model_redis-data:/data "$OLD" sh -s < scripts/redis-aof-rewrite.sh
```

`bash tests/ops/redis-aof-upgrade.test.sh` (Docker) checks the procedure. See
"Rollback" for the way back.

## Replicas and the HPA

The chart sets no `spec.replicas` on a Deployment driven by an HPA (`api-gateway`, `edge-proxy`, `financial-scraper`). `trader-trainer` (ADR-0044, ADR-0058) and `financial-scraper-collector` (ADR-0057) have no HPA, keep `replicas: 1` and surge one pod that works only once it holds its Lease.

## Rollback

Rollback is automatic in the `Deploy` workflow:

- a failed "Deploy the services" (hook, rollout, timeout) is undone by `--atomic`: the chart returns to its previous revision;
- a later failure (Redis, smoke test, verify) runs "Rollback on failure": `helm rollback` of the chart, and `release.sh rollback-redis`, which returns the Redis StatefulSets to the revisions recorded before the overlay. Their data is not restored;
- the first Helm deploy of an environment adopts the objects of the last kustomize release (`--take-ownership`) without `--atomic`: it has no revision to return to. If it fails, deploy the previous release with the `deploy.yml` of its own tag.

The chart rollback restores the images, configuration, NetworkPolicies, PDBs, HPAs and Leases of the services. It does not restore the overlay (databases, observability, SPIRE, CronJobs), the SPIFFE node agents or the schema: migrations already applied stay applied (ADR-0040). PVCs of the chart are never deleted (`helm.sh/resource-policy: keep`).

**SPIRE order.** A SPIRE agent must not be newer than the server it talks to. The node agents are applied before the server, so a release bumps the server only; the agents (`deploy/k8s/node-agents/spire-agent.yaml`) take that version in the next release. No rollback touches the agents: to downgrade, move the agents back first, then the server.

For a complete return to N-1, run `Deploy` again with `rollback: true` and the N-1 tag: it applies the overlay of N-1, deletes the NetworkPolicies only N has outside the chart (`release.sh prune-network-policies`: N's `default-deny-all` would cut N-1 pods off DNS), then `helm upgrade --no-hooks` with the chart of N-1 (no migration), smoke and verify-release as for an upgrade (`tests/k8s/run-kind.sh upgrade` runs it). Objects that exist only in N's overlay are not deleted. It is refused when the live schema has migrations N-1 lacks: `migrate-down` first (below). Dispatch it from the tag of release N: it runs the schema, NetworkPolicy and Redis steps with N's `release.sh` (N-1's does not know N's Redis downgrade, issue #3870). A tag older than the chart cannot be redeployed this way: run the `deploy.yml` of that tag.

```bash
gh workflow run deploy.yml --ref v<N> \
  -f environment=production -f image_tag=v<N-1> -f rollback=true
```

By hand (also when GHCR or Sigstore is unavailable and the workflow fails at `Resolve image digests` / `Verify image signatures`; images stay cached on the nodes):

```bash
HELM_DRIVER=configmap helm history trading-model -n trading-model
HELM_DRIVER=configmap helm rollback trading-model <revision> -n trading-model --wait
```

`release.sh migrate-down <ns> [N|all]` rolls the schema back; pass `MIGRATE_IMAGE` of the release being rolled back.

### Release verification

After the smoke test, `deploy.yml` runs `release.sh verify-release <ns>`. Each pass checks
an API call through `edge-proxy` (200 expected, with the key of Secret `gateway-canary-key`,
GitHub secret `GATEWAY_CANARY_KEY`, never printed), a candle persisted in the last 15 min and no `severity="critical"` alert firing
(`Watchdog` excluded). Any failed pass over the window triggers "Rollback on failure";
market data may be missing until first seen, then must stay.

Critical alerts already firing before the deploy are recorded (`release.sh
firing-critical`, `VERIFY_BASELINE_FILE`): staging only reports them (same `alertname` +
`job` = same alert). Production refuses to start while one fires, unless the
`workflow_dispatch` input `allow_firing_alerts` is set (hotfix; alerts and actor logged),
which then applies the same baseline. Staging skips the market-data check and ignores
`MarketDataStale` (`VERIFY_REQUIRE_FRESH_DATA=false`).

| Variable (GitHub environment) | Default | Role |
|---|---|---|
| `VERIFY_WINDOW_SECONDS` | `600` | Observation window (`0` = one pass) |
| `VERIFY_INTERVAL_SECONDS` | `60` | Pause between passes |
| `VERIFY_EXTERNAL_URL` | unset | Optional real ingress URL (`https://host`) also called with the key, once hosts are defined |

Test: `bash tests/k8s/verify-release.test.sh`; `tests/k8s/run-kind.sh verify` runs the same command.

Schema: `release.sh migrate-down <ns> [N|all]`, see the runbook
[Database Rollback](../operations/runbooks/runbook-deployment-failure.md#database-rollback).
