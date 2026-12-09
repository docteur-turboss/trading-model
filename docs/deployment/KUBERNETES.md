# Kubernetes Deployment Guide

Manifests: `deploy/k8s/` (Kustomize base, `overlays/<env>`, node agents in `overlays/<env>/node-agents`).

## Prerequisites

- Kubernetes cluster 1.28+ (tested with AKS, EKS, GKE, k3s)
- Ingress controller (nginx-ingress recommended)
- cert-manager for TLS certificate management
- Default StorageClass for the ReadWriteOnce PVCs (MySQL, MongoDB, Redis,
  Prometheus, Grafana, Loki, SPIRE)
- A ReadWriteMany StorageClass named `rwx-csi` (NFS, EFS, Azure Files...) for
  the trainer checkpoints PVC (`trainer-checkpoints-pvc`)
- CRDs, installed before the first deploy (operators are not installed by the manifests):
  `verticalpodautoscalers.autoscaling.k8s.io` (VPA, recommendations only: `updateMode: "Off"`,
  the HPAs own scaling, on CPU), `sealedsecrets.bitnami.com` (production), cert-manager
  (`ClusterIssuer` `letsencrypt-prod`) and an `IngressClass` named `nginx`
- metrics-server (APIService `v1beta1.metrics.k8s.io` `Available`), which the CPU HPAs read; checked when the render has an HPA
- `deploy.yml` derives these from the rendered overlay (`deploy/k8s/scripts/check-prereqs.sh`) and
  refuses, listing what is missing, before the first apply
- A CNI that enforces NetworkPolicies
- Production with 2 nodes or more: reopen [ADR-0085](../adr/0085-single-mysql-and-spire-server-pods-accepted.md)
  (option B: `minAvailable: 1` on `spire-server-pdb` in the production overlay; `mysql-pdb` already blocks drains, ADR-0092)
- One environment per cluster: the node agents (SPIRE agent, promtail) serve a
  single application namespace
- Self-hosted nodes: data disk encrypted with LUKS2 + Clevis/Tang
  ([Encryption at Rest](ENCRYPTION_AT_REST.md)); nothing in the cluster checks it:
  run `deploy/host/check-encryption.sh` on each node
- An age public key in the GitHub environment variable `BACKUP_AGE_RECIPIENTS`:
  the `db-backup` CronJob refuses to write unencrypted backups

## Quick Start

### 1. mTLS via SPIRE (default)

mTLS identities come from SPIRE ([Workload Identity](#workload-identity-spire)):
no certificate or TLS secret to create for services.

```bash
# 1. Node agents (SPIRE agent, SPIFFE CSI driver, promtail), once per cluster
kubectl kustomize deploy/k8s/overlays/staging/node-agents | kubectl apply -f -
# 2. Application overlay (jobs/ packages a script from outside its directory)
kubectl kustomize --load-restrictor LoadRestrictionsNone deploy/k8s/overlays/staging | kubectl apply -f -
# 3. Schema (scripts/migrations) once MySQL is up
bash deploy/k8s/scripts/run-migrations.sh trading-model-staging
```

### Staging secrets, PDBs and access (issue #417)

- **Secrets:** staging reads a SealedSecret (`overlays/staging/sealed-secrets.yaml`, placeholders `AgCHANGE_ME` in git). Until a human seals it with `OVERLAY=staging bash scripts/init-sealed-secrets.sh` (then commits the file), `deploy.yml` refuses to deploy staging. CI replaces it with public test values (`tests/k8s/ci-render.mjs`).
- **PDBs:** every PodDisruptionBudget uses `maxUnavailable: 1` in staging (single replicas: a stricter PDB would block `kubectl drain`). HPAs are pinned to 1 pod, so every RollingUpdate Deployment surges first (`maxUnavailable: 0`, `maxSurge: 1`, issue #699; enforced by `tests/k8s/check-overlays.mjs`).
- **Staging access:** both Ingresses carry `nginx.ingress.kubernetes.io/whitelist-source-range`, set in `overlays/staging/kustomization.yaml`. The committed value (`192.0.2.0/24`, TEST-NET-1) lets nobody in: replace it with the operators' CIDRs, comma separated.

The CI `k8s` job rehearses the release upgrade from N-1 on kind
(`tests/k8s/run-kind.sh`). On the release PR the advisory job `k8s-staging-local`
does it with the `staging-local` overlay from the version staging runs: PR body
marker `<!-- staging-deployed: vX.Y.Z -->`, else variable `STAGING_RELEASE_VERSION`
(the body is read when the PR is opened or pushed, not on an edit).

> **Public API path:** the nginx ingress controller (installed outside this
> repo) terminates TLS for the `api` host ([Set the Ingress hosts](#3-set-the-ingress-hosts))
> and forwards plain HTTP to the `edge-proxy` ([ADR-0018](../adr/0018-temporary-frontend-removal.md)).
>
> **Controller prerequisites (personal data, register activity 6):** in
> ConfigMap `ingress-nginx-controller` set `disable-access-log: "true"` (full caller IP, User-Agent
> and Referer otherwise; `deploy/staging-local/bootstrap.sh prereqs` does it; `check-prereqs.sh` fails a production deploy otherwise) and leave `use-forwarded-headers` unset, so the controller
> overwrites any `X-Forwarded-For` sent by the caller. The edge-proxy trusts that
> header only from the pod CIDR of each overlay (`realip.inc` next to its
> `kustomization.yaml`, merged into ConfigMap `edge-proxy-nginx`; set the
> production one to the cluster's real pod CIDR before the first deploy) and logs the caller IP truncated (31 days in Loki). The
> controller's `error_log` keeps no request line but may show the peer IP: keep
> node log rotation at 7 days or less.
>
> **The controller must see the caller's address.** In production expose it with
> `externalTrafficPolicy: Local` or a load balancer that keeps the source (PROXY
> protocol needs `use-proxy-protocol`), else the source is rewritten (SNAT), and
> check once with a `curl` from a known address.
>
> **Rate limit at the edge.** `limit_req` / `limit_conn` of
> `deploy/edge-proxy/default.conf` apply per edge-proxy pod; the three layers:
> [api-gateway.md](../services/api-gateway.md).

### 2. Configure secrets

See the [Sealed Secrets guide](sealed-secrets.md) (sealing, key backup,
rotation).

Secrets are rotated by hand with `scripts/rotate-secrets.sh`; no CronJob does it (issue #424). On a cluster older than v3.1.0, delete the former `secret-rotation` CronJob once by hand (add `-n <namespace>`):

```bash
kubectl delete cronjob/secret-rotation role/secret-rotator-role \
  rolebinding/secret-rotator-binding serviceaccount/secret-rotator --ignore-not-found
```

### 3. Set the Ingress hosts

Each overlay sets its public host names once, in
`deploy/k8s/overlays/<env>/ingress-hosts.yaml` (keys `api` and `grafana`).
`deploy.yml` refuses production while `example.com` is left (staging: warning).
DNS records, cert-manager and the ingress controller stay outside this repo.
The production ingress is not reachable from the Internet (home network):
the `letsencrypt-prod` ClusterIssuer must use a DNS-01 solver (zone on
Cloudflare, API token limited to DNS Edit + Zone Read on that zone), HTTP-01
cannot complete.

### 4. Deploy all resources

Staging and production deploy only through the `deploy.yml` workflow (digests, overlay, pre-checks: see [DEPLOY.md](DEPLOY.md)). `deploy-k8s.sh apply` applies the base with `:latest` tags and none of those checks, so it refuses any context but a local development cluster (`kind-*`, `k3d-*`, `minikube`, `docker-desktop`) and needs `ALLOW_DEV_APPLY=1`. Do not run `kubectl apply -k deploy/k8s/` on a shared cluster either.

```bash
# Local development cluster only
ALLOW_DEV_APPLY=1 ./deploy/k8s/scripts/deploy-k8s.sh apply
./deploy/k8s/scripts/deploy-k8s.sh status
./deploy/k8s/scripts/deploy-k8s.sh smoke-test
```

## Scaling

### Autoscaling

HPAs (min, max, CPU target) are in `deploy/k8s/config/<service>-autoscaling.yaml` (`audit-logger` and `trader-trainer` have none: two and one fixed replicas).

## Capacity and cost

Computed from `kubectl kustomize deploy/k8s/overlays/production` (overlay patches
applied), commit `c73cc1e91`. Per-pod figures sum every container that declares
resources; `spiffe-helper` declares none (it gets the LimitRange defaults, 10m / 32Mi
requests), so it is not counted.
Init containers, CronJobs, Jobs and the `trading-model-node` agents are not counted.

The ResourceQuota `compute-and-storage` (`deploy/k8s/base/resource-quota.yaml`) caps the
namespace at 16 vCPU / 28 GiB requests, 90 vCPU / 96 GiB limits and 512 GiB of volumes: a pod
beyond it fails with `exceeded quota`; raise it with any change to the figures below.

| Scenario    | CPU requests | Memory requests | CPU limits | Memory limits |
| ----------- | ------------ | --------------- | ---------- | ------------- |
| HPA minimum | 3.5 vCPU     | 8.8 GiB         | 20.1 vCPU  | 27.8 GiB      |
| HPA maximum | 4.6 vCPU     | 10.8 GiB        | 25.9 vCPU  | 31.7 GiB      |

Limits are rarely all reached; size nodes on the requests.

Recompute (per container; multiply by replicas, or the HPA min/max above, and sum):

```bash
kubectl kustomize --load-restrictor LoadRestrictionsNone deploy/k8s/overlays/production \
  | kubectl create --dry-run=client --validate=false -o json -f - \
  | jq -r 'select(.kind|IN("Deployment","StatefulSet")) | .metadata.name as $n | .spec.replicas as $r
      | .spec.template.spec.containers[]
      | [$n,$r,.name,.resources.requests.cpu,.resources.requests.memory,.resources.limits.cpu,.resources.limits.memory] | @tsv'
```

Persistent volumes: **311 GiB**, in the same rendering (`volumeClaimTemplates` × replicas, plus PVC manifests).

| Component             | Volumes          | GiB |
| --------------------- | ---------------- | --- |
| Prometheus            | 2 × 50           | 100 |
| `backup-data`         | 1 × 100          | 100 |
| Trainer checkpoints, model evaluations, risk execution | 1 × 1 each | 3 |
| MongoDB audit, Redis  | 3 × 10 each      | 60  |
| MySQL                 | 1 × 20           | 20  |
| Grafana, Loki         | 10 each          | 20  |
| Jaeger, Alertmanager (2 × 1), SPIRE | 5 + 2 + 1 | 8 |

Trainer checkpoints: about 28 KB per model (staging, 2026-11-23); 100 symbols × 20 models stay under 60 MB, so production requests 1Gi. Staging keeps its 50Gi: a bound PVC cannot shrink (issue #2393).

### External dependencies

Monthly cost and minimal return (project owner, 2026-11-23, issue #2219). Production
runs on a server at home. *Estimate*: not a quote.

| Item | Basis | € / month |
| ---- | ----- | --------- |
| Server (*estimate*, sized on the current stack) | 4 000 € over 36 months | 111.11 |
| Electricity (upper bound) | 1 000 W at high load × 730 h = 730 kWh × 0.25 €/kWh | 182.50 |
| Off-site backup and audit anchor buckets, S3 Object Lock (*estimate*) | ≤ 100 GB stored (staging holds 5.8 GB on 2026-11-23) × about 0.007-0.015 €/GB (Backblaze B2 6.95 $/TB, Scaleway Multi-AZ about 0.0146 €/GB) | ≤ 2 |
| AI agents (Claude Max subscription: orchestrator sessions, reviews, audits) | flat subscription, owner, 2026-11-26; 1 170 PRs merged 2026-10-26 to 2026-11-25, about 0.09 € per merged PR; the orchestrator weekly cap of 1 100 $ is at API list price and is not billed | 100 |
| **Total** | | **about 396** |

Allocated capital of the first live tier: 10 000 USDT (`RISK_ALLOCATED_CAPITAL`),
about 9 000 € at 1 USDT ≈ 0.90 € (*estimate*). Minimal return to pay the
infrastructure and the AI agents: 396 / 9 000 ≈ **4.4 % per month** net of fees, about 68 % per
year compounded (measure the average draw to lower the electricity bound).
Compare it with the walk-forward returns net of fees of model-evaluator
(ADR-0030, ADR-0066, `executionCostPaid`) before going live.

The other external dependencies are free under the conditions below.

| Dependency | Free only if | Where |
| ---------- | ------------ | ----- |
| GitHub Actions (CI, 16 116 job-minutes over 390 readable runs in the 4.03 days 2026-12-03 to 2026-12-07, about 1.2×10^5 per month extrapolated; re-measure: `gh run list --limit 1000 --json databaseId,createdAt`, then sum the job durations of `gh run view <id> --json jobs`) | the repository stays **public**; private repositories bill minutes | `.github/workflows/` |
| GHCR images (`ghcr.io/<owner>`) | the packages stay public | `release.yml` |
| Data sources | the source rules of ADR-0075 are kept | `services/financial-scraper/src/config/signal-registry.json`, ADR-0036, ADR-0075 |
| Off-site backup bucket (S3, Object Lock) | never: paid storage, provider not chosen | [BACKUP_DR.md](BACKUP_DR.md), ADR-0033 |
| Audit anchor bucket (S3, Object Lock) | never: paid storage, provider not chosen | ADR-0027 |

## Infrastructure Components

### Databases

Stores and users: [databases.md](../architecture/databases.md); topology:
[ADR-0020](../adr/0020-database-topology-as-deployed.md).

- MySQL: single primary, no automatic failover. `mysql-pdb` and `risk-execution-pdb`
  use `maxUnavailable: 0` ([ADR-0092](../adr/0092-blocking-pdb-for-mysql-and-risk-execution.md)):
  a drain is refused until the operator forces it
  ([runbook](../operations/runbooks/runbook-database-failover.md#loss-of-mysql-0-pod-or-node)); staging keeps 1
- Schema: Job `db-migrate` as user `migrator`; `MYSQL_MIGRATE_PASSWORD` must match
  `[A-Za-z0-9_.@%+=-]`

### Observability Stack

- **Prometheus** `kubelet` / `cadvisor` jobs: production verifies the kubelet
  certificate with the cluster CA, so nodes need `serverTLSBootstrap: true` and
  approved `kubelet-serving` CSRs; staging overlays skip the check
  ([runbook-infrastructure](../operations/runbooks/runbook-infrastructure.md))
- **Alertmanager** reads credentials from files of the Secret
  `alertmanager-credentials`, written by `deploy.yml` ([Alerting](../operations/ALERTING.md))

### Workload Identity (SPIRE)

[ADR-0011](../adr/0011-spiffe-spire-workload-identity.md) and
[ADR-0065](../adr/0065-spire-datastore-sqlite-and-4h-svid-ttl.md). The
`spire-entries` sidecar reconciles one entry per service account
(`spiffe://trading-model.local/ns/<namespace>/sa/<sa>`) every 10 minutes; the
`prometheus` identity may only `GET /metrics` on the services.

## Security

### Network Policies

All services have NetworkPolicies that restrict ingress/egress:

- Ingress: only from pods of the same namespace (`podSelector: {}`, so overlays
  in other namespaces such as `trading-model-staging` work), except api-gateway
  (ingress controller) and edge-proxy (any namespace, port 8080). edge-proxy may
  only egress to the api-gateway
- Default deny (`deploy/k8s/base/network-policies.yaml`): every pod gets DNS and
  OTLP only; each component's policy adds its own ports
- External egress: only for financial-scraper (Binance API)

### Service Accounts

Each service has a dedicated ServiceAccount with `automountServiceAccountToken: false` (no pods need K8s API access).

## Known Limitations (current version)

1. **Grafana is single-instance**
2. **Jaeger is single-instance** — Badger storage on PVC `jaeger-data`, traces kept 72 h (ADR-0055)
