# trader-trainer — Genetic Algorithm Trading Trainer

Training service for trading agents using genetic algorithms and neural networks.

## General Information

| Property         | Value                                                                                      |
| ---------------- | ------------------------------------------------------------------------------------------ |
| Service name     | `trader-trainer`                                                                  |
| Port (host)      | `8446`                                                                                     |
| Port (container) | `3000`                                                                                     |
| Dependencies     | [`package.json`](../../services/trader-trainer/package.json) |

## REST Endpoints

**Base URL**: `https://<service-host>:<PORT>`

| Route                      | Method | Description                                         |
| -------------------------- | ------ | --------------------------------------------------- |
| `/ping`                    | GET    | Health check (built-in via `createServiceServer`)   |
| `/health/ready`            | GET    | Readiness (SVID readable)        |
| `/v1/training-status`         | GET    | Current training status                             |
| `/v1/best-agent`              | GET    | Best trained agent                                  |
| `/v1/training-agents`         | GET    | Trained agents of every symbol                      |
| `/v1/training-agents/:symbol` | GET    | Trained agent of one symbol, with its latest model  |
| `/v1/models/:symbol`          | GET    | Stored model versions of a symbol, newest first     |
| `/v1/models/:symbol/:version` | GET    | Manifest of a model version (no weights)            |
| `/metrics`                 | GET    | Prometheus metrics                                  |

### `GET /ping`

**Response** `200 OK`:

```json
{
  "status": "ok",
  "service": "Trader Trainer",
  "timestamp": "..."
}
```

### `GET /v1/training-status`

**Response** `200 OK`:

```json
{
  "data": {
    "training": true,
    "symbol": "BTCUSDT",
    "generation": 42
  }
}
```

### `GET /v1/best-agent`

Returns the best trained agent summary from the most recent generation. After a restart, until the first new training, it is the summary of the newest stored model manifest (`/v1/training-agents/:symbol` also returns it as `model`).

**Response** `200 OK`:

```json
{
  "data": {
    "agent": {
      "id": "a1b2c3d4",
      "generation": 42,
      "fitness": 1.8345,
      "sharpe": 1.92,
      "avgPnl": 145.32,
      "maxDrawdown": 38.5,
      "evaluatedOn": "test",
      "gaControl": {
        "populationSize": 20,
        "elitismFraction": 0.1,
        "survivorFraction": 0.5,
        "episodesPerIndividual": 10,
        "selectionType": "tournament",
        "fitnessType": "total_pnl"
      },
      "network": {
        "inputDim": 19,
        "outputDim": 3,
        "hiddenLayers": [
          { "neurons": 64, "activation": "ReLu" },
          { "neurons": 32, "activation": "ReLu" }
        ]
      },
      "rl": {
        "gamma": 0.9,
        "learningRate": 0.001,
        "epsilonStart": 1.0,
        "epsilonMin": 0.05,
        "epsilonDecay": 0.995
      }
    },
    "training": false,
    "symbol": "BTCUSDT",
    "generation": 42
  }
}
```

**Response** `404 Not Found`:

```json
{ "error": "No trained agent available at the moment." }
```

Successful responses are wrapped in `{ "data": ... }`; errors are not. Parameters and responses are declared in `src/adapters/inbound/http/api-routes.ts` (`TRAINER_API`, ADR-0021) and published in the [OpenAPI](openapi/api-gateway.yaml). Invalid input answers 400 `{ "error": "Validation failed", "details": [...] }`. `GET /v1/training-agents/:symbol` sends the agent and `model`, the latest stored artifact of the symbol (version, sha256, metrics), never the population or weights.

### Model artifacts (ADR-0022)

After each successful training, the best agent is stored as an immutable version under `TRAINER_MODEL_DIR` (`/data/checkpoints/models`, the checkpoint volume shared by the replicas and backed up encrypted):

```
<SYMBOL>/<yyyymmddThhmmssZ>-<sha12>/manifest.json   genome without weights, feature layout, normalization, metrics
<SYMBOL>/<yyyymmddThhmmssZ>-<sha12>/weights.f32     float32 little-endian, sha256 in the manifest
```

The `TRAINER_MODEL_RETENTION` newest versions are kept per symbol (default 20). A failed write is logged and counted (`tt_model_artifacts_total{result}`: `stored`, `skipped` when the best genome has no trained weights, `error`); the training result is kept either way. Each stored manifest carries `admission`, the ADR-0030 verdict on the test segment, and `training.model.published` its `admissible` flag (ADR-0069; counted by `tt_model_admission_total{result}`: `admissible`, `rejected`). A model that fails is still stored and published.

`GET /v1/models/:symbol` and `GET /v1/models/:symbol/:version` are public. No route sends the weights: `model-evaluator` and `decision-consumer` read them on the artifact volume, mounted read-only, and check their sha256 against the manifest ([ADR-0089](../adr/0089-model-readers-mount-the-artifact-volume-read-only.md)).

### BestAgentSummary Type

| Field             | Type   | Description                              |
| ----------------- | ------ | ---------------------------------------- |
| id                | string | Unique genome identifier                 |
| generation        | number | Generation when this genome was produced |
| fitness           | number | Scalar fitness of `gaControl.fitnessType` (ADR-0025) |
| sharpe            | number | Sharpe ratio of the bar-by-bar PnL curve of the evaluation, annualised from the bar spacing (ADR-0025) |
| avgPnl            | number | Average P&L across evaluation episodes   |
| maxDrawdown       | number | Largest fall of the cumulative bar-by-bar P&L of the evaluation, from its peak (>= 0) |
| evaluatedOn       | string | `test` or `validation`: segment sharpe, avgPnl and maxDrawdown were measured on (ADR-0068) |
| gaControl         | object | GA meta-parameters used                  |
| network           | object | Neural network architecture              |
| rl                | object | Reinforcement learning hyperparameters   |

## Market Data

The service subscribes to no topic (ADR-0078): the features are built from the candles alone, read from the stored candles of financial-scraper, so every bar of a window has the same inputs whatever the age of the pod. Candles are stored in a `MarketDataBuffer` (configurable window via `TRAINER_DATA_WINDOW`).

Candles are kept strictly increasing in time per symbol: a candle with the timestamp of the last one replaces it, an older one is dropped, and neither is counted again by the normalizers. A training refuses to start on a series with duplicated or out-of-order timestamps, since a repeated candle would sit in both a training and a validation window.

## Training Loop

- **Frequency**: every `TRAINER_INTERVAL_MS` (4 h by default)
- **Condition**: `hasEnoughTrainingData` (`domain/market-data/window-splitter.ts`), the rule the validator applies too. With `steps = candles - 1`, counting the candles after the last gap: the test segment (the newest steps, `steps - rest` with `rest = floor(steps * (1 - TRAINER_TEST_SPLIT))`) must hold `>= MIN_TRAINING_STEPS` once its first `EMBARGO_STEPS` are dropped (`steps - rest - EMBARGO_STEPS`, with `EMBARGO_STEPS = FEATURE_LOOKBACK`); then either walk-forward is on (`TRAINER_WALK_FORWARD_FOLDS >= 2`) with `rest >= (MIN_TRAINING_STEPS + EMBARGO_STEPS) * folds`, or `train = floor(rest * (1 - split))` and the validation `rest - train - EMBARGO_STEPS` are each `>= MIN_TRAINING_STEPS`, where `split` is `TRAINER_VALIDATION_SPLIT` (the default split when walk-forward falls back). Each of the three segments therefore has at least `MIN_TRAINING_STEPS`. It does not depend on `TRAINER_DATA_WINDOW`
- **Parallelism**: one training session at a time (`trainer.isTraining()`)
- **Time budget is the limiting factor**: genome evaluation is CPU-bound and runs sequentially on the single training worker thread (K8s limit `cpu: "1"`), so a generation costs the sum of its genomes. Audit measure (dev machine, population 20, 10 episodes, 500 candles, 1 fold): about 5.3 s per generation, P95 794 ms per genome, so 50 generations take about 265 s against the former `TRAINER_TIME_BUDGET_MS=300000`. Re-measured at this change (`runInProcess`, K8s config, `feedCandles` fixture, 16-core dev machine, Node 25, 2026-11-08): the former `evalConcurrency` 4 and 1 gave the same duration within run noise (3 generations: 25.6 s vs 17.8 s, current sequential code 21.7 s, i.e. 5.9 to 8.5 s per generation), and a full 50-generation session with the 300 s budget finished all 50 generations in 188 s (3.8 s per generation on average). Those figures use a 500-candle window (about 100 validation bars). At the production validation size (15 217 bars, 10 episodes) the former 300 s budget bound: about 14 to 16 s per generation with 1 window, so about 18 to 22 of the 50 generations on the 2026-12-03 dev host (`tests/load/README.md`). The budget is now 900 s (issue #3447): about 710 s for 50 generations on that host, the K8s pod (`cpu: "1"`) not measured. More folds (`TRAINER_WALK_FORWARD_FOLDS`) or a slower CPU make the session stop at the budget before `TRAINER_GENERATIONS`. Raise the budget or lower population/generations/folds to fit; there is no worker pool.
- **Rotation**: each cycle trains one symbol of `TRAINER_SYMBOLS`, round-robin. The scan starts after the last symbol trained and takes the first eligible one (enough candles after the last gap, fresh data). Every eligible symbol gets its turn; a symbol that keeps failing does not hold the loop; a skipped symbol (stale or filling) is checked again on the next cycle; the loop warns once for too few candles and once per refusal reason (`Training failed` stays logged at each failed session)

See [Training Process — Reference](../reference/training-process.md) for the full pipeline description.

## GA & Neural Network Architecture

The trader-trainer implements a **self-adaptive multi-objective genetic algorithm** with configurable feedforward neural networks for Deep Q-Learning. See these docs for detailed reference:

| Doc | Content |
| --- | ------- |
| [Service Architecture](../../services/trader-trainer/ARCHITECTURE.md) | Module layout, design decisions |
| [GA Reference](../reference/genetic-algorithm.md) | Genome structure, genetic operators, NSGA-II, adaptive control |
| [NN Reference](../reference/neural-network.md) | Network architecture, activation functions, optimizers, loss functions |

## Environment Variables (TRAINER\_\*)

| Variable              | Description                                     |
| --------------------- | ----------------------------------------------- |
| `TRAINER_SYMBOLS`     | Symbols to trade (comma-separated)              |
| `TRAINER_DATA_WINDOW` | Candles kept per symbol (145000 1m bars)        |
| `TRAINER_*`           | Generations, population size, time budget, etc. |
| `TRAINER_MODEL_DIR`   | Model artifacts directory (`/data/checkpoints/models`) |
| `TRAINER_MODEL_RETENTION` | Versions kept per symbol (default 20)        |
| `FEATURE_SIGNAL_INPUTS` | `true`: the signals of `TRAINER_SIGNAL_FEATURES` enter the network as value, age and confidence inputs (default `false`, [ADR-0081](../adr/0081-signal-inputs-to-the-network.md); GA input mask `FEATURE_INPUT_MASK_GENE`, [ADR-0082](../adr/0082-input-mask-gene.md)) |

## TLS

All connections require TLS mutual authentication:

| Variable        | Description           |
| --------------- | --------------------- |
| `TLS_KEY_PATH`  | Server private key    |
| `TLS_CERT_PATH` | Server certificate    |
| `TLS_CA_PATH`   | CA certificate bundle |
