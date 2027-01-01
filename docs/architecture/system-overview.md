# System Overview (C4)

Four views of the system, each node checkable in `docker-compose.yml`, `deploy/k8s/` or the code. Related: [ADR-0011](../adr/0011-spiffe-workload-identity.md) (SPIFFE identity), [ADR-0073](../adr/0073-message-bus-as-a-redis-streams-library.md) (bus), [ADR-0072](../adr/0072-dns-routing-and-majors-served-by-services.md) (DNS routing), [Databases](databases.md), [Bounded Contexts](bounded-contexts.md).

> **Paper only.** `risk-execution` owns every order, with a simulated broker.

## 1. C4 level 1 — Context

```mermaid
flowchart LR
  client["API client<br/>(API key; owner console: ADR-0100)"]
  binance["Binance<br/>(market data REST)"]
  sig["Public signal sources<br/>(signal-registry.json: ADR-0036/0075/0080)"]
  s3["S3 buckets, Object Lock<br/>(backups, audit anchors)"]
  ops["Operator<br/>(Grafana, Alertmanager receivers)"]
  system["trading-model<br/>services + data stores + SPIFFE CA + observability"]
  client -->|HTTPS /v1| system
  system -->|scrape candles| binance
  system -->|"collect signals"| sig
  system -->|age-encrypted backups, audit anchors| s3
  system -->|alerts, dashboards| ops
```

## 2. C4 level 2 — Containers

```mermaid
flowchart TB
  client["API client"] -->|"HTTPS :8449 (compose)"| edge["edge-proxy<br/>nginx"]
  edge -->|"/v1, own SVID"| gw["api-gateway"]

  subgraph services["Services (HTTPS :3000, SPIFFE mTLS)"]
    gw
    fs["financial-scraper"]
    tt["trader-trainer<br/>(npm name trader-trainer)"]
    al["audit-logger"]
    me["model-evaluator"]
    re["risk-execution<br/>(paper broker, kill switch)"]
    dc["decision-consumer<br/>(ADR-0087)"]
  end

  gw -->|"PUBLIC_ROUTES only"| al
  gw --> fs
  gw --> tt
  tt -->|"GET /candles, order books, trade bars (ADR-0099)"| fs
  tt -->|"XADD training.model.published"| redis
  re -->|"XADD risk.* events"| redis
  dc -->|"XADD decision.promotion.loaded, decision.allocation.decided"| redis
  redis -->|"XREADGROUP (training, dlq, risk, decision topics)"| al
  redis -->|"XREADGROUP training.model.published"| me
  ckpt -->|"models, read-only (ADR-0089)"| me
  me -->|"candles for replay"| fs
  ckpt -->|"models, read-only"| re
  ckpt -->|"models, read-only"| dc
  dc -->|"candles"| fs
  re -->|"last closed candle (stale_data kill switch)"| fs
  dc -->|"POST /intents"| re
  re --> rpvc[("risk-execution volume<br/>state, paper ledger")]

  binance["Binance"] --> fs
  sig["Public signal sources<br/>(signal-registry.json)"] --> fs
  fs --> mysql[("MySQL<br/>market data, audit trail")]
  al --> mysql
  al --> redis[("Redis<br/>bus journal")]
  tt --> ckpt[("checkpoints volume")]

  subgraph spiffe["SPIFFE identity (ADR-0011)"]
    ca["SPIFFE CA<br/>Issuer spiffe-ca (K8s), certs job (compose)"]
  end

  subgraph obs["Observability"]
    prom["Prometheus"] --> am["Alertmanager"]
    graf["Grafana"] --> prom
    loki["Loki"]
    jaeger["Jaeger + otel-collector (K8s)"]
  end
  prom -.->|"scrape /metrics"| services
```

The bus is a library in the 6 bus services (audit-logger, trader-trainer, model-evaluator, decision-consumer, risk-execution, admin-interface), over Redis Streams (ADR-0073). MySQL holds the market data and the audit trail of audit-logger.

## 3. Kubernetes deployment

```mermaid
flowchart TB
  subgraph tm["namespace trading-model (Pod Security: restricted)"]
    ing["Ingress gateway / grafana"] --> edge["Deployment edge-proxy"]
    edge --> gw
    subgraph apps["Application Deployments"]
      gw["Deployment api-gateway<br/>(HPA, PDB, topologySpreadConstraints)"]
      al["Deployment audit-logger: 2 fixed replicas<br/>(PDB, topologySpreadConstraints)"]
      me["Deployment model-evaluator: 1 replica"]
      fs["Deployment financial-scraper: 1 replica,<br/>Recreate, API and crons"]
      tt["StatefulSet trader-trainer: 1 replica"]
      re["StatefulSet risk-execution: 1 replica, own PVC"]
      dc["Deployment decision-consumer: 1 replica"]
      dc -->|"POST /intents"| re
      dc -->|"candles"| fs
    end
    al & fs --> mysql["StatefulSet mysql"]
    al & me & tt & re & dc --> rd["StatefulSet redis (1 pod)"]
    ca["Issuer spiffe-ca (cert-manager)"]
    obs["Prometheus, Alertmanager, kube-state-metrics (chart prometheus), Grafana<br/>StatefulSet loki; Deployments jaeger, otel-collector, blackbox-exporter"]
    jobs["CronJobs db-backup, db-backup-incremental, db-retention; Job db-migrate"]
  end
  subgraph node["namespace trading-model-node (privileged)"]
    pt["DaemonSets alloy, node-exporter"]
  end
  subgraph cm["namespace cert-manager"]
    csi["DaemonSet cert-manager-csi-driver"]
  end
  csi -->|"csi.cert-manager.io volume (SVID)"| apps
  csi --> ca
  pt --> loki["Loki"]
```

The restricted namespace forbids `hostPath`, so every host-level agent lives in `trading-model-node` (see `deploy/k8s/node-agents`).

## 4. Market data flow

```mermaid
sequenceDiagram
  participant B as Binance
  participant FS as financial-scraper
  participant DB as MySQL
  participant R as Redis journal
  participant TT as trader-trainer
  loop each scrape cycle, per symbol
    FS->>B: fetch candles
    FS->>DB: persist candles
  end
  opt each training session of the trainer
    TT->>FS: GET /candles/symbols/:symbol (from, to = session start, keyset pages)
    FS->>DB: read the stored candles
    Note over TT: the candle window comes from MySQL, not from the bus (ADR-0044)
  end
  opt a subscriber keeps failing (at-least-once, 10 attempts)
    R->>R: entry moved to the dead stream of its topic
    Note over R: listed and replayed with the audit-logger dlq-cli
  end
```

Dead letters: [runbook-message-bus-outage](../operations/runbooks/runbook-message-bus-outage.md); audit-logger is idempotent on `messageId`.
