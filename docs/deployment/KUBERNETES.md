# Kubernetes Deployment Guide

Manifests: `deploy/k8s/` (Kustomize base, `overlays/<env>`, node agents in `overlays/<env>/node-agents`).

## Prerequisites

- Kubernetes cluster 1.28+ (tested with AKS, EKS, GKE, k3s)
- Ingress controller (nginx-ingress recommended)
- cert-manager for TLS certificate management; its CSI driver for the pods' SPIFFE certificates
  is applied by `bash scripts/deploy-identity.sh cluster` (chart `cert-manager-csi-driver`,
  `deploy/k8s/csi-driver/values.yaml`; rerun it when the chart version changes)
- Default StorageClass for the ReadWriteOnce PVCs (MySQL, Redis,
  Prometheus, Grafana, Loki)
- A ReadWriteMany StorageClass named `rwx-csi` (NFS, EFS, Azure Files...) for
  the trainer checkpoints PVC (`trainer-checkpoints-pvc`)
- CRDs, installed before the first deploy (operators are not installed by the manifests):
  `verticalpodautoscalers.autoscaling.k8s.io` (VPA, recommendations only: `updateMode: "Off"`,
  the HPAs own scaling, on CPU), cert-manager
  (`ClusterIssuer` `letsencrypt-prod`) and an `IngressClass` named `nginx`
- Prometheus Operator CRDs: `bash scripts/deploy-identity.sh cluster` applies them at the chart's operator version (Helm never upgrades CRDs); rerun it when `deploy/k8s/scripts/release.sh` changes the kube-prometheus-stack version
- CSIDriver `csi.cert-manager.io` (SPIFFE volumes of every pod, ADR-0011): `bash scripts/deploy-identity.sh cluster` installs it
- metrics-server (APIService `v1beta1.metrics.k8s.io` `Available`), which the CPU HPAs read; checked when the render has an HPA
- `deploy.yml` derives these from the rendered overlay (`deploy/k8s/scripts/check-prereqs.sh`) and
  refuses, listing what is missing, before the first apply
- A CNI that enforces NetworkPolicies
- Production with 2 nodes or more: reopen [ADR-0085](../adr/0085-single-mysql-pod-accepted.md)
  (`mysql-pdb` already blocks drains, ADR-0092)
- One environment per cluster: the node agents (promtail) serve a
  single application namespace
- Self-hosted nodes: data disk encrypted with LUKS2 + Clevis/Tang
  ([Encryption at Rest](ENCRYPTION_AT_REST.md)); nothing in the cluster checks it:
  run `deploy/host/check-encryption.sh` on each node
- An age public key in the GitHub environment variable `BACKUP_AGE_RECIPIENTS`:
  the `db-backup` CronJob refuses to write unencrypted backups

## Quick Start

### 1. Deploy (mTLS by default)

mTLS identities come from cert-manager ([Workload Identity](#workload-identity)):
no certificate or TLS secret to create for services.

```bash
# 1. Node agents (promtail, node-exporter), once per cluster
kubectl kustomize deploy/k8s/overlays/staging/node-agents | kubectl apply -f -
# 2. Databases, observability, the SPIFFE CA Issuer (jobs/ packages a script from outside its directory)
kubectl kustomize --load-restrictor LoadRestrictionsNone deploy/k8s/overlays/staging | kubectl apply -f -
# 3. Services (Helm chart; its hooks run the migrations once MySQL is up)
bash deploy/k8s/scripts/release.sh app trading-model-staging ghcr.io/trading-model <digests-file> staging
```

### Staging secrets, PDBs and access (issue #417)

- **Secrets:** `overlays/<env>/secrets.enc.yaml` (SOPS, [secrets.md](secrets.md)); `deploy.yml` refuses a file that does not decrypt or holds `CHANGE_ME`. CI deploys public test values (`tests/k8s/ci-render.mjs`).
- **PDBs:** every PodDisruptionBudget uses `maxUnavailable: 1` in staging (single replicas: a stricter PDB would block `kubectl drain`). HPAs are pinned to 1 pod, so every RollingUpdate Deployment surges first (`maxUnavailable: 0`, `maxSurge: 1`, issue #699; the chart default).
- **Staging access:** both Ingresses carry `nginx.ingress.kubernetes.io/whitelist-source-range`, set in `overlays/staging/kustomization.yaml`. The committed value (`192.0.2.0/24`, TEST-NET-1) lets nobody in: replace it with the operators' CIDRs, comma separated.

The CI `k8s` job rehearses the release upgrade from N-1 on kind (`tests/k8s/run-kind.sh`); on the release PR its advisory group `staging-local` starts from the version staging runs (`ci.yml`).

> **Public API path:** the nginx ingress controller (installed outside this
> repo) terminates TLS for the `api` host ([Set the Ingress hosts](#3-set-the-ingress-hosts))
> and forwards plain HTTP to the `edge-proxy` ([ADR-0018](../adr/0018-temporary-frontend-removal.md)).
>
> **Controller prerequisites (personal data, register activity 6):** in
> ConfigMap `ingress-nginx-controller` set `disable-access-log: "true"` (full caller IP, User-Agent
> and Referer otherwise; `deploy/staging-local/bootstrap.sh prereqs` does it; `check-prereqs.sh` fails a production deploy otherwise) and leave `use-forwarded-headers` unset, so the controller
> overwrites any `X-Forwarded-For` sent by the caller. The edge-proxy trusts that
> header only from the pod CIDR of each environment (`edgeProxy.podCidr` of
> `deploy/helm/trading-model/values-<env>.yaml`; set the production one to the
> cluster's real pod CIDR before the first deploy) and logs the caller IP truncated (31 days in Loki). The
> controller's `error_log` keeps no request line but may show the peer IP: keep
> node log rotation at 7 days or less.
>
> **The controller must see the caller's address.** In production expose it with
> `externalTrafficPolicy: Local` or a load balancer that keeps the source (PROXY
> protocol needs `use-proxy-protocol`), else the source is rewritten (SNAT), and
> check once with a `curl` from a known address.
>
> **Rate limit at the edge.** `limit_req` / `limit_conn` of
> `deploy/helm/trading-model/files/edge-proxy/default.conf` apply per edge-proxy pod; the three layers:
> [api-gateway.md](../services/api-gateway.md).

### 2. Configure secrets

See [secrets.md](secrets.md) (SOPS files, keys, rotation).

Secrets are rotated by hand with `scripts/rotate-secrets.sh`; no CronJob does it (issue #424).

### 3. Set the Ingress hosts

Each overlay sets its public host names once, in
`deploy/k8s/overlays/<env>/ingress-hosts.yaml` (keys `api` and `grafana`).
`deploy.yml` refuses production while `example.com` is left (staging: warning).
DNS records, cert-manager and the ingress controller stay outside this repo.
The production ingress is not reachable from the Internet (home network):
the `letsencrypt-prod` ClusterIssuer must use a DNS-01 solver (zone on
Cloudflare, API token limited to DNS Edit + Zone Read on that zone), HTTP-01
cannot complete.

### 4. Deploy

Staging and production deploy only through the `deploy.yml` workflow (digests, overlay, chart, pre-checks: see [DEPLOY.md](DEPLOY.md)).

## Scaling

HPAs (min, max, CPU target) are `services.<name>.hpa` in `deploy/helm/trading-model/values.yaml` (`audit-logger` and `trader-trainer` have none: two and one fixed replicas).

## Capacity and cost

Computed from the production overlay and chart, commit `c73cc1e91`. Per-pod figures sum every container that declares
resources.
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
{ kubectl kustomize --load-restrictor LoadRestrictionsNone deploy/k8s/overlays/production; echo ---
  helm template t deploy/helm/trading-model -f deploy/helm/trading-model/values-production.yaml --set signalRegistry=x; } \
  | kubectl create --dry-run=client --validate=false -o json -f - \
  | jq -r 'select(.kind|IN("Deployment","StatefulSet")) | .metadata.name as $n | .spec.replicas as $r
      | .spec.template.spec.containers[]
      | [$n,$r,.name,.resources.requests.cpu,.resources.requests.memory,.resources.limits.cpu,.resources.limits.memory] | @tsv'
```

Persistent volumes: **260 GiB**, in the same rendering (`volumeClaimTemplates` × replicas, plus PVC manifests).

| Component             | Volumes          | GiB |
| --------------------- | ---------------- | --- |
| Prometheus            | 2 × 50           | 100 |
| `backup-data`         | 1 × 100          | 100 |
| Trainer checkpoints, model evaluations, risk execution | 1 × 1 each | 3 |
| Redis                 | 1 × 10           | 10  |
| MySQL                 | 1 × 20           | 20  |
| Grafana, Loki         | 10 each          | 20  |
| Jaeger, Alertmanager (2 × 1) | 5 + 2 | 7 |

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

- Charts kube-prometheus-stack (Prometheus Operator, Prometheus, Alertmanager, Grafana,
  kube-state-metrics) and prometheus-blackbox-exporter, pinned in `release.sh render`;
  Loki, Jaeger, the OTel collector, node-exporter and promtail stay plain manifests
- **Prometheus** `kubelet` / `cadvisor` jobs: production verifies the kubelet
  certificate with the cluster CA, so nodes need `serverTLSBootstrap: true` and
  approved `kubelet-serving` CSRs; staging overlays skip the check
  ([runbook-infrastructure](../operations/runbooks/runbook-infrastructure.md))
- **Alertmanager** reads credentials from files of the Secret
  `alertmanager-credentials`, written by `deploy.yml` ([Alerting](../operations/ALERTING.md))

### Workload Identity

[ADR-0011](../adr/0011-spiffe-workload-identity.md). Each pod mounts a
`csi.cert-manager.io` volume: certificate `spiffe://trading-model.local/ns/<namespace>/sa/<service>`
(DNS SAN `<service>`) from the CA Issuer `spiffe-ca` of the namespace, 1 h, renewed
20 min before expiry. The `prometheus` identity may only `GET /metrics` on the services.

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
