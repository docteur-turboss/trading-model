# System Overview (C4)

Four views of the system, each node checkable in `docker-compose.yml`, `deploy/k8s/` or the code. Related: [ADR-0011](../adr/0011-spiffe-spire-workload-identity.md) (SPIRE), [ADR-0073](../adr/0073-message-bus-as-a-redis-streams-library.md) (bus), [ADR-0072](../adr/0072-dns-routing-and-majors-served-by-services.md) (DNS routing), [Databases](databases.md), [Bounded Contexts](bounded-contexts.md).

> **Paper only.** `risk-execution` owns every order, with a simulated broker. Flows between contexts: [Bounded Contexts](bounded-contexts.md).

## 1. C4 level 1 — Context

```mermaid
flowchart LR
  client["API client<br/>(API key, no frontend: ADR-0018)"]
  binance["Binance<br/>(market data REST)"]
  sig["Public signal sources<br/>(signal-registry.json: ADR-0036/0075/0080)"]
  s3["S3 buckets, Object Lock<br/>(backups, audit anchors)"]
  ops["Operator<br/>(Grafana, Alertmanager receivers)"]
  system["trading-model<br/>services + data stores + SPIRE + observability"]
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
  tt -->|"GET /candles (ADR-0078)"| fs
  tt -->|"XADD training.model.published"| redis
  re -->|"XADD risk.* events"| redis
  redis -->|"XREADGROUP (training, dlq, risk topics)"| al
  redis -->|"XREADGROUP training.model.published"| me
  me -->|"weights"| tt
  me -->|"candles for replay"| fs
  re -->|"model admission"| tt
  dc -->|"manifest + weights of promoted models"| tt
  dc -->|"candles"| fs
  dc -->|"POST /intents"| re
  re --> rpvc[("risk-execution volume<br/>state, paper ledger")]

  binance["Binance"] --> fs
  sig["Public signal sources<br/>(signal-registry.json)"] --> fs
  fs --> mysql[("MySQL<br/>market data")]
  al --> mongoA[("MongoDB audit<br/>mongo-audit in K8s")]
  al --> redis[("Redis HA<br/>sentinels in K8s")]
  tt --> ckpt[("checkpoints volume")]

  subgraph spire["SPIRE (ADR-0011)"]
    ss["spire-server"] --> spiredb[("SQLite datastore<br/>own volume (ADR-0065)")]
    sa["spire-agent"] --> ss
    sh["spiffe-helper sidecars (compose)<br/>CSI driver (K8s)"] --> sa
  end

  subgraph obs["Observability"]
    prom["Prometheus"] --> am["Alertmanager"]
    graf["Grafana"] --> prom
    loki["Loki"]
    jaeger["Jaeger + otel-collector (K8s)"]
  end
  prom -.->|"scrape /metrics"| services
```

The bus is a library linked in each service (ADR-0073): the durable message journal and the dead streams are Redis Streams (ADR-0048), consumed in process, with no broker service in between. MongoDB belongs to audit-logger: compose runs one `mongo` container (database `audit-logger`); K8s runs one StatefulSet, `mongo-audit`.

## 3. Kubernetes deployment

```mermaid
flowchart TB
  subgraph tm["namespace trading-model (Pod Security: restricted)"]
    ing["Ingress gateway / grafana"] --> edge["Deployment edge-proxy"]
    edge --> svc
    subgraph apps["Application Deployments"]
      svc["Deployments: api-gateway,<br/>financial-scraper<br/>(HPA, PDB, topologySpreadConstraints);<br/>audit-logger: 2 fixed replicas (PDB, topologySpreadConstraints);<br/>model-evaluator: 1 replica, own PVC;<br/>financial-scraper-collector: 1 replica, crons on the Lease holder only (ADR-0057)"]
      tt["Deployment trader-trainer: 1 replica,<br/>training on the Lease holder only (ADR-0058)"]
      re["Deployment risk-execution: 1 replica, own PVC"]
      dc["Deployment decision-consumer: 1 replica"]
      dc -->|"manifest + weights"| tt
      dc -->|"POST /intents"| re
      dc -->|"candles"| svc
    end
    svc --> mysql["StatefulSet mysql"]
    svc --> mA["StatefulSet mongo-audit"]
    svc --> rd["StatefulSet redis (master + 2 replicas)"]
    svc --> rs["StatefulSet redis-sentinel (3)"]
    tt & re & dc --> rd
    tt & re & dc --> rs
    ss["Deployment spire-server"] --> sspvc["PVC spire-server-data (SQLite)"]
    obs["StatefulSets prometheus, alertmanager, grafana, loki<br/>Deployments jaeger, otel-collector, blackbox-exporter"]
    jobs["CronJobs db-backup, db-backup-incremental; Job migrate"]
  end
  subgraph node["namespace trading-model-node (privileged)"]
    agent["DaemonSet spire-agent"]
    csi["DaemonSet spiffe-csi-driver"]
    pt["DaemonSet promtail"]
  end
  csi -->|"csi.spiffe.io volume (agent socket)"| apps
  agent --> ss
  csi --- agent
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
  Note over FS: only the collector pod holding the Lease financial-scraper-collector runs the cycles (ADR-0057)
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

Recoveries: dead letters can be replayed or deleted with the operator CLI `audit-dlq` (audit-logger `dlq-cli.js`); audit-logger is idempotent on `messageId`. See [runbook-message-bus-outage](../operations/runbooks/runbook-message-bus-outage.md).
