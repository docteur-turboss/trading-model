# Algorithmic Trading Compliance — MiFID II & MAR

> **Applies to:** trader-trainer service (GA + DQN agents), financial-scraper (market data inputs), risk-execution, decision-consumer  
> **Regulatory framework:** MiFID II (Art. 17, RTS 6 = Delegated Regulation (EU) 2017/589), MAR (Art. 12, 16), MiCA title VI (Art. 86-92), ESMA guidelines  
> **Last review:** 2026-11-19

> **⚠️ No live execution.** The platform places no real order and must not do so until every prerequisite of §6 is met. No model passes the admission verdict today, so no real capital may be committed. The controls marked "Not implemented" below do not exist in the code.

## 1. Scope

**Classification:** research infrastructure; deployed in production it would be an **algorithmic trading system** (MiFID II Art. 17(1)).

## 2. System Characterisation (RTS 6 Art. 1)

| Requirement | Platform Implementation | Status |
|---|---|---|
| **Art. 1(1)** — Clearly describe system design and operation | Architecture documented in `docs/architecture/`, ADRs in `docs/adr/`, agent topology defined in `services/trader-trainer/src/domain/neural-network/` | ✅ Documented |
| **Art. 1(2)** — Identify trading algorithms, logic, constraints | GA population evolution + DQN policy network. Constraints: position sizing, market data window (`TRAINER_DATA_WINDOW` candles), train/validation/test split (`TRAINER_TEST_SPLIT` cut first, then `TRAINER_VALIDATION_SPLIT`) | ✅ Implemented |
| **Art. 1(3)** — Risk management controls pre-deployment | Timeouts and bounded retries on service-to-service calls (`packages/runtime-http/src/http-client.ts`), exposure cap `maxExposureFraction` (0.1 in training). Order frequency limit and kill switch in `risk-execution` (paper only); none in the trainer simulation | 🟡 Partial |
| **Art. 1(4)** — Business continuity arrangements | Docker Compose health checks, K8s HPA + PDB, database failover runbooks (`docs/operations/runbooks/runbook-database-failover.md`) | ✅ Documented |

## 3. Governance & Testing Requirements (RTS 6 Art. 3-5)

### 3.1 Conformance Testing (Art. 3)

The platform must demonstrate that algorithmic trading systems conform to specified design parameters:

| Test | Implementation | Evidence |
|---|---|---|
| **Market data integrity** — input validation and sanitisation | No schema validation of Binance responses: the normalizers check candles (invalid ones dropped) and aggregate trades, prices and volumes must be finite and non-negative (`services/financial-scraper/src/adapters/outbound/binance/normalizers/`) | Unit tests (`services/financial-scraper/tests/unit/adapters/outbound/binance/`) |
| **Agent behaviour bounds** — max exposure only | `maxExposureFraction` (0.1, manifest `riskLimits`) reduces a buy to that fraction of the initial cash at the fill price (refused only when nothing is left) (`packages/model-runtime/src/env/multi-asset-wallet.ts`, validated in `wallet-config.ts`). No order frequency limit in this wallet | Unit tests |
| **Order generation validation** — no erroneous orders | Training is simulation only; `risk-execution` pre-trade control on paper orders, see §4.1 | Paper only, no live adapter |
| **Kill functionality** — ability to halt trading | Implemented in `risk-execution`, paper only, see [Loss Limits and Kill Switch Policy](risk-limits-policy.md) §8 (Status) | ⚠️ Paper only, no live adapter |

### 3.2 Stress Testing (Art. 5)

| Scenario | Platform Response |
|---|---|
| **Market data feed loss** — Binance API unavailable or geo-blocked ([ADR-0026](../adr/0026-binance-public-market-data-kept.md)) | Retries, alerts, fallbacks: [runbook-market-data-stale](../operations/runbooks/runbook-market-data-stale.md); no circuit breaker on the Binance client. The trainer skips a symbol whose newest candle is older than `TRAINER_MAX_DATA_AGE_MS` |
| **Extreme volatility** — rapid price movements | Agent uses normalised feature vectors; no outlier detection (signal inputs are clamped, `signal-features.ts`; inconsistent candles are dropped, `isConsistentCandle`). No live execution risk in simulation |
| **High message volume** — message bus over Redis Streams ([ADR-0073](../adr/0073-message-bus-as-a-redis-streams-library.md)) | No circuit breaker; exponential backoff (10 attempts), dead letters counted and alerted (`BusDeadLetters`). Accepted messages are journaled in Redis (AOF, `appendfsync everysec`): none is lost on a process restart, up to about 1 s on a node crash |

### 3.3 Annual Self-Assessment (Art. 6)

The platform should undergo an annual review covering:
- Agent fitness function stability and convergence behaviour
- Market data feature engineering correctness
- Training checkpoint integrity (`file-model-artifact-store.ts`)
- Validation methodology (train/validation split adequacy)
- MT4 walk-forward state (§6 item 11)

## 4. Algorithmic Trading-Specific Risk Controls (RTS 6 Art. 12-18)

### 4.1 Order & Execution Controls

| Control | Implementation |
|---|---|
| **Max order volume/ value** | Partial: exposure cap `maxExposureFraction` only (§3.1) in training; `risk-execution` caps leverage at `maxLeverage` (default 1: none; above 1 only with `FEATURE_ALLOCATOR_LEVERAGE`) and limits the order notional (paper only) |
| **Max order frequency** | Implemented in `risk-execution` (orders per minute per symbol and global, ADR-0064 §2), paper only; the trainer simulation keeps no limit |
| **Dual-channel price validation** | Not implemented — simulation only. For production: requires independent price feed comparison |
| **Pre-trade risk checks** | Implemented in `risk-execution` (paper only, simulated broker), required before any order flow: [ADR-0064](../adr/0064-risk-and-execution-context-before-order-flow.md) (Accepted, option A) |

### 4.2 Market Making Obligations (RTS 6 Art. 17-18)

Not applicable — the platform does not implement market making strategies.

## 5. Market Abuse Compliance (MiCA Title VI and MAR)

The traded pairs are crypto-assets: MiCA Title VI (Regulation (EU) 2023/1114, Art. 86-92) market abuse prohibitions apply from the first real trade; MAR (Art. 12, 16) covers only financial instruments. Below, MAR Art. 12 patterns are the baseline; counsel confirms applicability (Binance side: [third-party-dpas.md](third-party-dpas.md)).

### 5.1 Detection & Reporting (Art. 16)

| Requirement | Status |
|---|---|
| **Suspicious transaction detection** | Not implemented — simulation only. For production: pattern detection in agent behaviour required |
| **Order book surveillance** | Depth data ingested (`GET /api/v3/depth`) but no surveillance logic implemented |
| **Record-keeping for surveillance** | Audit-logger records all training events. 5-year retention (1827 days) implemented |

### 5.2 Algorithmic Trading-Specific MAR Risks

| Risk | Mitigation |
|---|---|
| **Spoofing / Layering** — placing orders with intent to cancel | Simulation-only; no real orders placed. Production: order-to-trade ratio monitoring required |
| **Quote stuffing** — high-frequency order submission | Order rate caps in `risk-execution` (ADR-0064 §2); the trainer simulation keeps no cadence limit. No real orders placed |
| **Marking the close** — manipulating closing prices | Agent does not prioritise end-of-day positioning. No real execution |

## 6. Deployment Checklist for Regulated Production

When transitioning from research/simulation to production algorithmic trading, the following must be addressed:

| # | Requirement | Implementation Guide |
|---|---|---|
| 1 | Register with competent authority as algorithmic trading firm | N/A — infrastructure provider responsibility |
| 2 | Implement pre-trade risk controls (Art. 12-15) | In a Risk/Execution service separate from the model and the decision consumer, never in the api-gateway (the order path does not cross it): [ADR-0064](../adr/0064-risk-and-execution-context-before-order-flow.md) §2 (Accepted, option A) |
| 3 | Deploy market-making obligations if applicable (Art. 17-18) | Not planned |
| 4 | Implement kill switch functionality | Implemented in `risk-execution` (paper): [Loss Limits and Kill Switch Policy](risk-limits-policy.md) §8. The volume of its event outbox must be backed up (#1933) |
| 5 | Annual RTS 6 conformance testing | Schedule via CI/CD pipeline |
| 6 | MiCA Title VI market abuse assessment of the agents (crypto-assets) and MAR suspicious transaction reporting (financial instruments) | Integrate audit-logger with regulatory reporting |
| 7 | Maintain algorithmic trading register | None for paper: MiFID II / MAR not applicable ([compliance-framework.md](compliance-framework.md)) |
| 8 | Ensure latency monitoring | Implement Prometheus metrics for agent inference time |
| 9 | Establish Binance terms of use for trading on `api.binance.com`, and Twelve Data terms (rank 2 `non-commercial`) for any commercial use | Not established, see [third-party-dpas.md](third-party-dpas.md) |
| 10 | Annual review of this document | Last review 2026-11-19 |
| 11 | **Blocking:** demonstrated edge: the MT4 walk-forward passes every criterion of [ADR-0030](../adr/0030-mt4-point-in-time-features-and-success-criteria.md), at least 30 days of paper trading against backtest included | Not met: the 2026-10-31 and 2026-12-13 runs fail every criterion (ADR-0030, Results); the paper runner (`decision-consumer`, [ADR-0087](../adr/0087-paper-decision-consumer.md)) exists but no model is promoted (`PROMOTED_MODELS` empty), so no paper-trading record |
| 12 | **Blocking:** model admission gate: a model is used for a decision only if it meets the ADR-0030 criteria ([ADR-0049](../adr/0049-downstream-context-for-models-and-signals.md) §1.4) | Enforced pre-trade: `risk-execution` refuses `model_not_admitted` (`pre-trade.ts`), the "Admitted model" check of [ADR-0064](../adr/0064-risk-and-execution-context-before-order-flow.md) §2 |
