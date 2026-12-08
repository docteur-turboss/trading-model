# Deployment

## Local deployment (development)

See the [quickstart](../getting-started/quickstart.md). The base `docker-compose.yml` only references released images (`IMAGE_REGISTRY`, `IMAGE_TAG`); build from sources with `-f docker-compose.build.yml`. The long-running compose stack is deployed by the `deploy-compose.yml` workflow from a release tag, never by `git checkout` + `docker compose up` on the host (ADR-0086).

## Kubernetes deployment (GitHub Actions)

Deploys run through the `Deploy` GitHub Actions workflow (`.github/workflows/deploy.yml`).

### Trigger

Open the **Actions** tab → **Deploy** → **Run workflow**, then select:

| Input | Description |
|-------|-------------|
| `environment` | `staging` or `production` |
| `image_tag` | Required: release to deploy, `v1.2.3` or `1.2.3` (prerelease `v1.2.3-rc.1` or `1.2.3-rc.1` too). Staging also accepts `latest` (the highest stable release); production refuses anything but a release, before the cluster is reached. Resolved to image digests before anything is applied |
| `canary` | Run canary + smoke test with automatic rollback on failure |
| `rollback` | Full rollback: `image_tag` is the previous release; applies the whole overlay of that tag and waits, smoke and verify-release as an upgrade, with no backup, migration or canary. Refused when the live schema has migrations that tag lacks (run `migrate-down` first, never automatic). Deployments get annotation `trading-model.dev/rollback-of` |
| `preflight_only` | Run every prerequisite guard and a server-side dry-run of the apply, change nothing: see [Preflight](#preflight) |

### Preflight

`preflight_only: true` runs every guard of a real deploy (each goes on after a
failure), then a server-side dry-run of the three applies (`deploy-release.sh dry-run`).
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
it was dispatched from: overlay, node agents, migrations and scripts come from the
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
repository secrets: a repository secret can be read by any workflow of any
branch, an environment secret only by a job that passes the environment's
protection rules.

| Secret | Environment | Purpose |
|--------|-------------|---------|
| `KUBECONFIG_STAGING_APP` | `staging` | `deploy-app`: application namespace only |
| `KUBECONFIG_STAGING_CLUSTER` | `staging` | `deploy-cluster`: namespaces, ClusterRoles, node-agents |
| `KUBECONFIG_PRODUCTION_APP` | `production` | same, production cluster |
| `KUBECONFIG_PRODUCTION_CLUSTER` | `production` | same, production cluster |

Protect the `production` environment (Settings → Environments → `production`):

- **Required reviewers**: at least one person other than the one who starts the
  deploy; enable "Prevent self-review".
- **Deployment branches and tags**: "Selected branches and tags", with the tag
  rule `v*` only. A deploy dispatched from a working branch is then refused
  before any secret is read: pick the release tag in "Use workflow from".

These settings are made by hand in GitHub, then checked: the `check-environment`
job of `deploy.yml` (no `environment:`, so it runs before any approval or
secret) fails a production deploy when the environment is missing, has no
required reviewer, allows self-review or has no `v*` tag rule
(`scripts/check-environment-protection.mjs`). Reading these settings needs
admin rights, so create the repository secret `ENVIRONMENT_READ_TOKEN`
(fine-grained PAT, repository permission "Administration: read", this
repository only).

Also limit the other two environments that hold secrets (issue #847; without a
branch rule anyone with write access can push a branch whose workflow names the
environment and prints its secrets):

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
| `deploy-app` | Role `deploy/k8s/deploy-identity/app-role.yaml` in the application namespace | every step except the four below |
| `deploy-cluster` | ClusterRole `cluster-role.yaml` (read-only on ClusterRoles and their bindings) + Roles in the node-agents and Sealed Secrets namespaces | "Apply cluster-scope objects", "Check sealed secrets" (CRD, controller), "Check cluster prerequisites" (CRDs, StorageClass, IngressClass, ClusterIssuer), "Apply SPIFFE node components" |

- **Token rotation.** The token is bounded (`--duration`, default 168 h; the
  API server may cap it). Rerun the script and replace the secret before expiry.
  An expired token fails the deploy at "Configure kubeconfigs", before any
  change. On a suspected leak add `--revoke`: the ServiceAccount is recreated and every
  token issued before stops working.
- **Workload ClusterRoles.** The cluster script also applies, as admin, the
  ClusterRoles and ClusterRoleBindings of the overlays of `--environment`
  (`spire-server`, `spire-agent`, `promtail`): `deploy-cluster` can only read
  them, so it cannot grant itself `nodes/proxy` (kubelet API). When a release
  changes one of them, run the cluster script again before the deploy, or it
  fails at "Apply cluster-scope objects" / "Apply SPIFFE node components"
  (forbidden).
- **The cluster secret stays sensitive.** `deploy-cluster` deploys the node
  agents (DaemonSets in the privileged `trading-model-node` namespace): a leak
  is close to root on every node (ADR-0041). Prefer a short `--duration` for
  production (for example `24h`, renewed before each deploy).
- **A new kind in an overlay** fails `node tests/k8s/check-overlays.mjs` until
  the role file lists it; rerun the script to update the Role in the cluster.
- **OIDC** (recommended when the provider allows it): bind the GitHub Actions
  `repo` + `environment` claims to the same Role and ClusterRole and drop the
  static secrets. Not done by the repository.
- **Grafana access**: the `production` variable `GRAFANA_ALLOWED_CIDRS` (comma-separated CIDRs, no spaces) is the only source range `grafana-ingress` accepts; `deploy.yml` refuses production without it. Behind a CDN or proxy the controller sees the proxy address: list that. Also check by hand that the sealed Secret has `GRAFANA_OIDC_ENABLED=true` and a non-empty `GRAFANA_OIDC_ALLOWED_DOMAINS` (`check-grafana-oidc.sh` only checks the keys exist).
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
2. Resolve every image tag to a digest (fails if the release was not published)
3. Check sealed secrets (production: controller CRD present, no placeholder)
   Check ingress hosts and `realip.inc` (production: no `example.com`, no `PLACEHOLDER`; staging: warning)
4. Apply cluster-scope objects (namespace, ClusterRoles), SPIFFE node components, run database migrations
5. Canary gate on live traffic (if enabled)
6. Apply overlay (deploy/k8s/overlays/<env>, images pinned by digest; namespaced part, application identity)
7. Wait for rollout of all services, smoke test, `verify-market-data`, then `verify-release` (see "Release verification")
```

Seal `MYSQL_MIGRATE_PASSWORD` before step 4: the deploy fails with an explicit error otherwise. Without `MYSQL_RETENTION_PASSWORD` the deploy passes, but `db-retention` fails. Add ONLY the missing key to an existing file ([Adding one key](sealed-secrets.md#adding-one-key-to-an-existing-sealedsecret)); never rerun `init-sealed-secrets.sh`, which draws new values for every key not provided, `MYSQL_ROOT_PASSWORD` included.

**Ingestion during a release.** The collector surges a second pod and hands over a
Lease (ADR-0057): the gap is seconds. `Verify market data resumed` waits up to
10 min for `fs_candles_persisted_total` > 0 on the new pod (production: rollback;
staging: warning; `MARKET_DATA_RECOVERY_TIMEOUT` / `MARKET_DATA_RECOVERY_MODE=warn`).
`CollectorNoLeader` fires if no pod holds the Lease for 2 min.

Rollback on failure is automatic ([Rollback](#rollback)). The recorded revisions
stay in ConfigMap `deploy-revisions` until a deploy or a rollback succeeds, so a
re-run after an unfinished rollback still returns to them; after repairing the
cluster by hand, delete it (`deploy-release.sh forget <ns>`). A re-run refuses a
record whose revisions left the history.

- **Failure or cancellation after "Apply overlay" started**: the rollback runs
  (Slack event `rolled-back`).
- **Failure before "Apply overlay"**: no rollback (Slack `failed-before-overlay`).
  Never undone automatically: cluster-scope objects, SPIFFE node components, a
  SealedSecret applied for new keys, expand migrations (ADR-0040), Mongo init Jobs.

## Production deployment

### Before the first production deploy

Run the preflight (Actions → Deploy → `environment: production`, the release
tag, `preflight_only: true`) until it passes: it checks everything below that
the repository can check, and lists every gap in one run. What stays manual
(owner, with admin rights):

0. **Production-ready objective**: the deploy refuses production until the
   pinned issue labelled `objectif` reads `n/n audits` (every audit of the
   objective has a green decision and a score of at least 80). A stable
   `vX.Y.Z` tag says the version is stable (expand/contract, contract
   baseline), not that production is ready: releases ship to staging before
   the objective is met.
1. **GitHub environment `production`** and `ENVIRONMENT_READ_TOKEN`:
   [Prerequisites](#prerequisites-secrets).
2. **Cluster**: the operators and classes of
   [KUBERNETES.md](KUBERNETES.md) (CRDs, `rwx-csi`, IngressClass `nginx`,
   ClusterIssuer), the Sealed Secrets controller in namespace `sealed-secrets`
   (`scripts/install-sealed-secrets.sh`), the production pod CIDR in
   `realip.inc` and the real Ingress hosts.
3. **Deploy identities**: both kubeconfigs, [Deploy identities](#deploy-identities).
4. **Sealed secrets**: `bash scripts/init-sealed-secrets.sh` then commit
   `deploy/k8s/secrets` (every key, including `MYSQL_MIGRATE_PASSWORD`,
   `MYSQL_RETENTION_PASSWORD`, the Redis ACL and exporter passwords:
   [sealed-secrets.md](sealed-secrets.md), [BACKUP_DR.md](BACKUP_DR.md#retention-job), ADR-0056).
5. **Environment secrets and variables**: `ALERTMANAGER_SLACK_WEBHOOK_URL`,
   `ALERTMANAGER_DEADMAN_URL`, `ALERTMANAGER_PUSHOVER_USER_KEY`,
   `ALERTMANAGER_PUSHOVER_TOKEN` (all four required in staging and production), `SIGNAL_CONTACT_EMAIL`,
   `BACKUP_AGE_RECIPIENTS` (two distinct keys), `BACKUP_S3_*` for an Object Lock
   bucket ([Prerequisites (off-site backup bucket)](#prerequisites-off-site-backup-bucket)), `AUDIT_ANCHOR_*` for the audit
   chain anchor bucket (ADR-0027; `AUDIT_ANCHOR_REGION` is required and must be an EU region).
6. **Compliance**: the `Controller` and `Contact` fields of the
   [data processing register](../compliance/data-processing-register.md);
   the provider, region and DPA of every operator-chosen service of
   [third-party-dpas.md](../compliance/third-party-dpas.md#operator-chosen-services)
   (no "to be confirmed by the operator" left).

Not checked by the preflight: the register, a canary or a real rollout.

### Each production release

1. `bun run release:publish` (on `development`), merge its PR into `main`, then `bun run release:tag` ([release.md](../contributing/release.md))
2. Wait for `release.yml` (publishes the scanned digests of the tag's tree)
3. Run the `Deploy` workflow against `production`, canary enabled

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

A Deployment driven by an HPA carries no `spec.replicas` in `deploy/k8s/services/` (an apply must not reset the pod count). `trader-trainer` (ADR-0044, ADR-0058) and `financial-scraper-collector` (ADR-0057) have no HPA, keep `replicas: 1` and surge one pod that works only once it holds its Lease. `check-overlays.mjs` enforces these rules. A tag older than ADR-0044 brings `trader-trainer-hpa` back and nothing removes it (issue #2655): delete it by hand.

Moving an existing cluster over: `deploy.yml` removes `spec.replicas` from the `last-applied-configuration` annotation before the apply. By hand: `kubectl apply edit-last-applied deployment/<name> -n <ns>` and delete the `replicas` line before applying the new overlay, else the Deployment drops to 1 pod.

## Rollback

Rollback is automatic on failure in the `Deploy` workflow: each Deployment goes
back to the revision recorded before the overlay (`rollout undo --to-revision`,
`deploy/k8s/scripts/deploy-release.sh`, exercised by the CI `k8s` job).

**SPIRE order.** A SPIRE agent must not be newer than the server it talks to. The node agents are applied before the server, so a release bumps the server only; the agents (`deploy/k8s/node-agents/spire-agent.yaml`) take that version in the next release. The rollback above does not touch the agents: to downgrade, move the agents back first, then the server. `tests/k8s/check-overlays.mjs` fails when the agent minor is higher than the server's.

"Wait for rollout" gives each Deployment 180 s plus its
`terminationGracePeriodSeconds`.

What the rollback restores:

- the image of every Deployment (by digest);
- the Redis and Redis Sentinel StatefulSets, rolled back first (ADR-0047), and
  deletes their pods of the failed release that never turned ready. Their data
  is not restored: 7.4.11 cannot read an AOF rewritten by 8.x, so across
  3.0.x / 3.1.x fix forward and keep the Redis of 3.1.x (issue #2407);
- the service configuration: pod templates name content-hashed ConfigMaps
  (`<service>-config`, edge-proxy nginx), which are never pruned.

The automatic rollback restores Deployments and Redis only. For a complete return to N-1, run `Deploy` again with `rollback: true` and the N-1 tag (it applies everything N-1 defines: StatefulSets, NetworkPolicies, CronJobs, HPAs, PDBs, ConfigMaps; `tests/k8s/run-kind.sh upgrade` runs it). Objects that exist only in N are not deleted, except NetworkPolicies (`deploy-release.sh prune-network-policies`, run with `schema-check` from the workflow's own revision, so any published tag is a valid target): N's `default-deny-all` would cut N-1 pods off DNS. It is refused when the live schema has migrations N-1 lacks: `migrate-down` first (below). Dispatch it from the tag of release N, whose workflow has the `rollback` input:

```bash
gh workflow run deploy.yml --ref v<N> \
  -f environment=production -f image_tag=v<N-1> -f rollback=true
```

What the automatic rollback does not restore (still at N+1):

- the other Deployments (`spire-server`, whose `spire-entries` sidecar runs the
  `spire-tools` image of the release, and the infrastructure ones);
- the other StatefulSets (MySQL, MongoDB...), CronJobs, Jobs, HPAs, PDBs,
  NetworkPolicies, Services, the SPIFFE node agents (`trading-model-node`) and
  the fixed-name ConfigMaps (`backup-encryption`, `mysql-client-tls`);
- the database schema: migrations already applied stay applied;
- the `last-applied-configuration` annotation (still the manifest of N+1;
  `kubectl` warns, the next apply works).

A Deployment created by the failed deploy has no earlier revision: the step
deletes it (the next deploy recreates it).

By hand, per service (also when GHCR or Sigstore is unavailable and the
workflow fails at `Resolve image digests` / `Verify image signatures`; images
stay cached on the nodes). `kubectl set image` would only change the image and
keep the new configuration. Each service's `<route>`:
[on-call.md](../operations/on-call.md#health-check-endpoints).

```bash
kubectl rollout history -n trading-model deployment/<service-name>
# Previous revision, image and its hashed ConfigMap (--to-revision=<N> for another one)
kubectl rollout undo -n trading-model deployment/<service-name>
kubectl rollout status -n trading-model deployment/<service-name>
kubectl exec -n trading-model deployment/<service-name> -c <service-name> -- \
  wget -qO- http://localhost:3001/<route>
```

The canary (`deploy-k8s.sh canary`) copies the running pod template, so it runs
the new image with the configuration of the current release, not the new one. With `CANARY_DIGESTS_FILE` (set by `deploy.yml` to the cosign-verified `image-digests`) it runs only the digest listed there for the service and fails when it is missing; without it (manual use) it resolves the tag, falling back to the tag.

`deploy-k8s.sh migrate-down` provisions `migrator` itself (job `db-migrate-user`) before rolling the schema back; pass `MIGRATE_IMAGE` of the release being rolled back. Outside `deploy.yml`, set `SEALED_SECRETS_FILE` (the environment's SealedSecret file) when it carries a key the live Secret lacks: it is applied and waited for before the Jobs. `SEED_MIGRATE_PASSWORD=true` (random password) exists for the kind CI only, which has no Sealed Secrets controller.

Redeploying an old tag runs that tag's own `deploy.yml` and manifests, not the current ones.

### Canary gate

`deploy.yml` runs `deploy-k8s.sh canary-all`: 6 canaries in parallel over one
window. The singletons (`trader-trainer`, `financial-scraper-collector`) get none.
Every canary is removed if one gate fails.

| GitHub variable | Default | Meaning |
|---|---|---|
| `CANARY_GATE_SECONDS` | `120` | Observation window |
| `CANARY_MIN_REQUESTS` | `20` | Real requests a canary must serve: fewer is a failure (no signal is not a pass) |
| `CANARY_ERROR_THRESHOLD_PCT` | `5` | Maximum 4xx/5xx share |
| `CANARY_READINESS_ONLY` | empty | Comma-separated services whose gate checks readiness and routing only |

`canary_start api-gateway` restarts `edge-proxy` so its keep-alive pool does not
pin traffic to the old pods (a failed restart aborts the canary). Add a service to
`CANARY_READINESS_ONLY` only when a healthy environment gives it no traffic.
Test: `bash tests/k8s/canary-gate.test.sh`.

### Release verification

After the smoke test, `deploy.yml` runs `deploy-k8s.sh verify-release`. Each pass checks
an API call through `edge-proxy` (200 expected, with the first `AUTH_TOKENS` key, never
printed), a candle persisted in the last 15 min and no `severity="critical"` alert firing
(`Watchdog` excluded). Any failed pass over the window triggers "Rollback on failure";
market data may be missing until first seen, then must stay.

Critical alerts already firing before the deploy are recorded (`deploy-k8s.sh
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

Schema: `deploy-k8s.sh migrate-down [N|all]`, see the runbook
[Database Rollback](../operations/runbooks/runbook-deployment-failure.md#database-rollback).
