# Bounded Contexts — trading-model

## Context Map

```mermaid
graph TD
    subgraph "Market Data Context"
        FS["financial-scraper"]
    end
    subgraph "Training Context"
        TT["trader-trainer"]
        ME["model-evaluator"]
    end
    subgraph "Messaging Context"
        BUS["bus library (Redis Streams)"]
        DS2["dead streams + dlq-cli"]
    end
    subgraph "Security Context"
        SP["cert-manager + CSI driver / certs job"]
    end
    subgraph "Observability Context"
        AL["audit-logger"]
    end
    subgraph "Gateway Context"
        GW["api-gateway"]
    end
    subgraph "Execution Context"
        RE["risk-execution"]
    end
    subgraph "Decision Context"
        DC["decision-consumer (paper, ADR-0087)"]
    end

    TT -->|"training.model.published"| BUS
    TT -->|"GET /candles (ADR-0078)"| FS
    BUS -->|"training.model.published"| ME
    ME -.->|"artifact volume (RO, ADR-0089)"| TT
    ME -->|"candles for replay"| FS
    BUS -->|"events"| AL
    AL -.->|"subscribe (training, dlq, risk, decision topics)"| BUS
    BUS -->|"dead letters"| DS2
    DS2 -->|"replay"| BUS
    RE -->|"risk.* events"| BUS
    RE -.->|"artifact volume (RO, ADR-0089)"| TT
    DC -.->|"artifact volume (RO, ADR-0089)"| TT
    DC -->|"candles"| FS
    DC -->|"POST /intents"| RE
    DC -->|"decision.promotion.loaded"| BUS
```

## Contexts Defined

### 1. Market Data Context

- **Owner:** `financial-scraper`
- **Core entities:** Candle, Ticker, OrderBook
- **External dependencies:** Binance API (market data); the public signal sources of `services/financial-scraper/src/config/signal-registry.json` (ADR-0036, ADR-0075, ADR-0080)
- **Publishes:** nothing since ADR-0078: the trainer reads candles through the scraper API.
- **Signals (ADR-0036):** collected and served at `GET /v2/financial-scraper/signals/assets/:assetId`; trader-trainer reads the same history from the scraper directly, and feeds it to the network only when `FEATURE_SIGNAL_INPUTS` is on (default off, ADR-0081, input mask ADR-0082).

### 2. Training Context

- **Owner:** `trader-trainer`
- **Sub-contexts:** `genetic-algorithm` (population evolution), `neural-network` (agent learning)
- **Core entities:** Genome, Agent, Wallet, Experience
- **Consumes:** no topic; reads the stored candle window from `GET /candles/symbols/:symbol` at each session (ADR-0078)
- **Publishes:** `training.model.published` after each versioned artifact (ADR-0022)
- **Consumers:** audit-logger (chain) and `model-evaluator` (offline replay, ADR-0049 option B, ADR-0079). `decision-consumer` does not subscribe: it reads the artifact volume (paper decisions with `admissible` models of `PROMOTED_MODELS`, [ADR-0087](../adr/0087-paper-decision-consumer.md))

### 3. Messaging Context

- **Owner:** `@trading-model/messaging-client`, a library the 5 bus services link (ADR-0073); the operator CLI `dlq-cli` lives in audit-logger
- **Core entities:** Message, ConsumerGroup, DeliveryAttempt, DeadLetterEntry
- **Responsibilities:** Publish (`XADD`), in-process consumption per consumer group, retry with backoff, dead-letter storage in dead streams, replay by the operator CLI. Accepted messages stay in the Redis Streams journal until delivered (ADR-0048, ADR-0073)
- **Publishes (library and `dlq-cli`):** `dlq.entry.added`, `dlq.replay.completed`, `dlq.entries.deleted`

### 4. Security Context

- **Owner:** SPIFFE (ADR-0011) — cert-manager and its CSI driver (K8s), `certs` job (compose)
- **Core entities:** SVID, SPIFFE CA
- **Responsibilities:** X.509 SVID issuance/rotation, SPIFFE identity

### 5. Observability Context

- **Owner:** `audit-logger`
- **Core entities:** AuditEvent
- **Consumes:** the topics of `EVENT_SUBSCRIBERS` (`@trading-model/contracts/event-routes`): training, dlq, `risk.*` and `decision.*` (market data is not chained)

### 6. Gateway Context

- **Owner:** `api-gateway`
- **Core entities:** Route
- **Responsibilities:** Auth, rate limiting, proxying

### 7. Execution Context

- **Owner:** `risk-execution` ([ADR-0064](../adr/0064-risk-and-execution-context-before-order-flow.md)), separate from the model and from the decision consumer
- **Core entities:** Intent, Order, Position, KillSwitch
- **Responsibilities:** pre-trade checks, order lifecycle, kill switch, reconciliation; paper only (simulated broker, no live adapter)
- **Consumes:** intents over HTTP (`POST /intents`), only `decision-consumer` sends them ([ADR-0049](../adr/0049-downstream-context-for-models-and-signals.md), [ADR-0087](../adr/0087-paper-decision-consumer.md)); the last closed candle of each instrument from financial-scraper (`SCRAPER_API.candlesLatest`)
- **Publishes:** `risk.*` events (order transitions, kill switch), chained by audit-logger

Event enums: `@trading-model/contracts/training-events`, `@trading-model/contracts/dlq-events`, `@trading-model/contracts/risk-events`, `@trading-model/contracts/decision-events`.
