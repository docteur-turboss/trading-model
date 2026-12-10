# @trading-model/model-runtime

Shared model code: network forward pass, feature codec, greedy agent, seeded PRNG (`prng`: same seed, same sequence) and portfolio simulator ([ADR-0066](../adr/0066-simulated-fills-at-next-bar-open-with-execution-costs.md), replay window [ADR-0079](../adr/0079-replay-window-in-the-model-manifest.md)). Moved out of the trainer so every consumer computes the same decision from the same weights ([ADR-0016](../adr/0016-shared-contracts-ownership.md)).

Depends on `primitives`, `contracts` and `runtime-http`. Not deployed on its own.

## Consumers

| Consumer | Use |
| -------- | --- |
| `trader-trainer` | training, fitness, model artefacts |
| `model-evaluator` | offline replay of a model |
| `decision-consumer` | last-bar decision of a promoted model ([decision-consumer.md](./decision-consumer.md)) |
| `risk-execution` | model manifest and artefact reader (admission) |

## Exports

| Import path (`@trading-model/model-runtime/…`) | Role | ADR |
| ---------------------------------------------- | ---- | --- |
| `agent/action-mapper` | action sets, output unit to trade action | [0076](../adr/0076-multi-asset-trainer-shared-encoders-and-agent-hierarchy.md) |
| `agent/action-types` | `TradeAction` enum | |
| `agent/agent-state` | position inputs appended to the market features (`observe`) | |
| `agent/decision-events` | decision gene: event-driven horizons, bars since decision | [0076](../adr/0076-multi-asset-trainer-shared-encoders-and-agent-hierarchy.md) |
| `agent/input-mask` | input mask gene: apply, cross over, mutate | [0082](../adr/0082-input-mask-gene.md) |
| `agent/trading-agent` | epsilon-greedy agent over a policy network | |
| `env/multi-asset-wallet` | simulated wallet: costs, rounding, exposure cap | [0066](../adr/0066-simulated-fills-at-next-bar-open-with-execution-costs.md) |
| `env/wallet-config` | default fee, execution cost and exposure cap | [0066](../adr/0066-simulated-fills-at-next-bar-open-with-execution-costs.md) |
| `episode-scores` | episode ratios (Sharpe, Sortino, drawdown) | |
| `errors` | `agentError` code | |
| `feature-vector` | candle features and signal inputs of one bar | [0081](../adr/0081-signal-inputs-to-the-network.md) |
| `feature-vector-codec` | input layout and encode/decode | [0022](../adr/0022-versioned-model-artifacts.md) |
| `features/feature-builder` | candle checks, daily bars, feature state | [0078](../adr/0078-trainer-features-from-candles-only.md), [0083](../adr/0083-daily-bars-from-signals-for-registry-assets.md) |
| `features/normalization-stats` | running z-score stats, manifest `normalization` | |
| `features/signal-features` | signal keys and as-of signal inputs | [0081](../adr/0081-signal-inputs-to-the-network.md) |
| `neural-network/activation` | activation functions | |
| `neural-network/feed-forward-engine` | forward pass | |
| `neural-network/network-serialization` | weights to and from one buffer | |
| `neural-network/type` | network config, experiences, forward context | |
| `model-artifact-reader` | artifact file names and readers | [0022](../adr/0022-versioned-model-artifacts.md), [0089](../adr/0089-model-readers-mount-the-artifact-volume-read-only.md) |
| `model-manifest` | manifest and metrics schemas | [0022](../adr/0022-versioned-model-artifacts.md) |
| `noise` | Gaussian sample | |
| `prng` | seeded `makePRNG` | |
| `replay` | replay of a model, last-bar decision, `MIN_DECISION_BARS` | [0066](../adr/0066-simulated-fills-at-next-bar-open-with-execution-costs.md), [0079](../adr/0079-replay-window-in-the-model-manifest.md) |
| `replay-metrics` | bars per year, buy-and-hold Sharpe, segment ratios | |
| `sector-replay` | sector manager: signal pooling, attention, decision | [0076](../adr/0076-multi-asset-trainer-shared-encoders-and-agent-hierarchy.md) |
| `model-api/scraper-client` | candles and daily bars from financial-scraper | [0083](../adr/0083-daily-bars-from-signals-for-registry-assets.md) |
| `model-api/trainer-client` | model read from the read-only artifact volume | [0089](../adr/0089-model-readers-mount-the-artifact-volume-read-only.md) |
| `signals/candle-pages` | one-minute candles from the keyset-paged route | |
| `signals/scraper-signal-history` | stored signals of an asset | [0036](../adr/0036-multi-dimension-signals-mvp.md) |
| `signals/signal-bar-history` | daily bars rebuilt from signals | [0083](../adr/0083-daily-bars-from-signals-for-registry-assets.md) |

See also [neural-network.md](../reference/neural-network.md), [genetic-algorithm.md](../reference/genetic-algorithm.md), [training-process.md](../reference/training-process.md), [ADR-0074](../adr/0074-merge-shared-packages-into-six.md).
