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
| `/health/ready`            | GET    | Readiness (SVID readable, Redis reachable) |
| `/v1/training-status`         | GET    | Current training status                             |
| `/v1/best-agent`              | GET    | Best trained agent                                  |
| `/v1/training-agents`         | GET    | Trained agents of every symbol                      |
| `/v1/training-agents/:symbol` | GET    | Trained agent of one symbol, with its latest model  |
| `/v1/models/:symbol`          | GET    | Stored model versions of a symbol, newest first     |
| `/v1/models/:symbol/:version` | GET    | Manifest of a model version (no weights)            |
| `/metrics`                 | GET    | Prometheus metrics                                  |

`/v1/best-agent` returns the best agent of the last completed session ([fields](#bestagentsummary-type)), with `training`, the symbol of the session in flight (else of the last completed one) and the generation of the last completed session; `/v1/training-status` returns the same `training`, `symbol` and `generation`. After a restart, until the first new training, it is the summary of the newest stored model manifest (`/v1/training-agents/:symbol` also returns it as `model`).

Successful responses are wrapped in `{ "data": ... }`; errors are not. Parameters and responses are declared in `src/adapters/inbound/http/api-routes.ts` (`TRAINER_API`, ADR-0021) and in the OpenAPI of `bun run api:write`. Invalid input answers 400 `{ "error": "Validation failed", "details": [...] }`. `model` holds version, sha256 and metrics, never the population or weights.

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

## Events

Publishes `training.model.published` after each stored model (schema: [`schemas.json`](events/schemas.json)).

## Market Data

The service subscribes to no topic (ADR-0078): the features are built from the candles alone, read from the stored candles of financial-scraper, so every bar of a window has the same inputs whatever the age of the pod. Candles are stored in a `MarketDataBuffer` (configurable window via `TRAINER_DATA_WINDOW`).

Candles are kept strictly increasing in time per symbol: a candle with the timestamp of the last one replaces it, an older one is dropped, and neither is counted again by the normalizers. A training refuses to start on a series with duplicated or out-of-order timestamps, since a repeated candle would sit in both a training and a validation window.

## Training Loop

- **Frequency**: every `TRAINER_INTERVAL_MS` (4 h by default)
- **Condition**: `hasEnoughTrainingData` (`domain/market-data/window-splitter.ts`), the rule the validator applies too. Counting the candles after the last gap, the test segment (`TRAINER_TEST_SPLIT`) and either each walk-forward fold (`TRAINER_WALK_FORWARD_FOLDS >= 2`) or the train and validation segments (`TRAINER_VALIDATION_SPLIT`) must each hold `MIN_TRAINING_STEPS` steps after dropping `EMBARGO_STEPS` (= `FEATURE_LOOKBACK`) at each cut. It does not depend on `TRAINER_DATA_WINDOW`
- **Parallelism**: one training session at a time (`trainer.isTraining()`)
- **Time budget is the limiting factor**: genome evaluation is CPU-bound and runs sequentially on the single training worker thread (K8s limit `cpu: "1"`), so a generation costs the sum of its genomes. On a 500-candle window (about 100 validation bars) 50 generations fit in 300 s. At the production validation size (15 217 bars, 10 episodes) a generation takes about 14 to 16 s with 1 window on the 2026-12-03 dev host (`tests/load/README.md`), so 50 take about 710 s: `TRAINER_TIME_BUDGET_MS` is 900 s (issue #3447); the K8s pod is not measured. More folds (`TRAINER_WALK_FORWARD_FOLDS`) or a slower CPU make the session stop at the budget before `TRAINER_GENERATIONS`. Raise the budget or lower population/generations/folds to fit; there is no worker pool.
- **Rotation**: each cycle trains one symbol of `TRAINER_SYMBOLS`, round-robin. The scan starts after the last symbol trained and takes the first eligible one (enough candles after the last gap, fresh data). Every eligible symbol gets its turn; a symbol that keeps failing does not hold the loop; a skipped symbol (stale or filling) is checked again on the next cycle; the loop warns once for too few candles and once per refusal reason (`Training failed` stays logged at each failed session)

Until 2027-02-28 the trainer is measured against an equal-weight buy and hold reference ([ADR-0097](../adr/0097-trainer-measurement-gate-until-2027-02-28.md)); no flag.

## Training Pipeline

Self-adaptive multi-objective GA over feedforward deep Q-learning networks. Module layout, GA operators and network internals: [ARCHITECTURE.md](../../services/trader-trainer/ARCHITECTURE.md).

**Data** (`MarketDataBuffer.getAllWindows()`). `buildMarketSteps()` turns candles into steps (`price`, `features`, `timestamp`). Point in time (ADR-0030): a candle's features read only the candles closed by then and normalisation statistics of those candles; later data never changes an earlier step, and only candles feed the features (ADR-0078), so a new pod and an old one build the same steps. The newest steps are cut off as the test segment (`TRAINER_TEST_SPLIT`, ADR-0068); the rest is split into train and validation (`TRAINER_VALIDATION_SPLIT`), or into folds with `TRAINER_WALK_FORWARD_FOLDS` ≥ 2. With `FEATURE_SIGNAL_INPUTS`, each signal of `TRAINER_SIGNAL_FEATURES` adds a value, an age and a confidence input (ADR-0081).

**Features** (`FEATURE_DIM` = 18): normalized close and volume, price change %, close position within the candle, high-low range / close, normalized open, high and low, volume ratio, the last 8 closes, a bias of 1.0. The network input is `[features..., exposure]`.

**Decisions.** Off `FEATURE_EVENT_DRIVEN_DECISIONS`, the agent decides on the bars whose number (open time / interval) is a multiple of `frameSkip`, so training, replay and live decisions use the same bars (ADR-0076 §5). On, it decides only on bars where a price-move or volume-spike detector fires, at least `minGap` bars apart (thresholds and `minGap` are genes); the network sees the bars since its last decision and returns are discounted by the bars elapsed. With `FEATURE_ANCHORED_EVENT_DECISIONS`, the `minGap` chain restarts every 60 absolute bars and the volume detector reads the last 60 bars, so replay and live decisions use the same bars.

**Evaluation of a genome.** A training pass plays the training data once: each decision is stored with the reward it earned until the next decision and a minibatch is replayed after each store. The trained weights are frozen into the genome (Lamarckian), then a fresh network with those weights plays the validation data at a fixed epsilon of 0.05. Between episodes the wallet resets, the experience pool clears and epsilon resets.

**Wallet.** Each evaluation trades a simulated wallet (`createWallet`, `SIMULATOR_PARAMS`, costs of the asset class for daily assets, ADR-0083): a decision fills at the open of the next bar, the last bar at its close, and pays the fee and the execution cost (ADR-0066).

**Reward** = PnL at the next decision's price − PnL just before the trade: the trading cost plus the price move on the position held. It is known only at the next step, so the last decision of the training window is never stored; the window end is a truncation and stored transitions keep their bootstrap. Shaping genes (`scale`, `clip`, `normalize` z-score on the fly, `sparse` = episode total on the last step) change what the agent learns, never the fitness (ADR-0025).

**Fitness** (`evaluation-utils.ts`, ADR-0025) reads the wallet PnL of the validation pass, never the shaped reward. The type is `TRAINER_FITNESS_TYPE` (default `total_pnl`), copied into `gaControl.fitnessType` and never mutated:

| Type | Formula |
| --- | --- |
| `total_pnl` | mean of the episode PnLs |
| `sharpe` | mean / std of the bar-by-bar PnL curve |
| `sortino` | mean / downside deviation (curve) |
| `calmar` | mean / max drawdown (curve) |
| `composite` | 0.4·mean + 0.3·sharpe + 0.3·sortino, each term squashed by `tanh` so PnL units and ratios weigh alike |

Ratios are `mean / max(denominator, 0.1 × |mean|)` (0 when the mean is 0): continuous, and a constant, loss-free or drawdown-free series scores 10, the order of a good realistic ratio; the floor is relative, so realistic series of any scale keep `mean / denominator` (issue #536). A complexity penalty follows: `fitness − |fitness| × 0.15 × complexity_penalty`. A failed evaluation scores −1e9. The scalar fitness drives parent selection, stagnation and the published genome, the Pareto-archive member with the highest fitness (`ParetoArchive.best()`); NSGA-II ranks on `avgPnl`, `sharpe` and `negFlops`.

**Reproducibility.** Seeded PRNG (mulberry32, `makePRNG`): `networkSeed` for the initial population, `mutationSeed` for the mutation stream (offset by generation), separate instances for mutation and crossover per generation.

**Walk-forward validation on real candles (MT4).**

```bash
cd services/trader-trainer
bun scripts/fetch-klines.ts BTCUSDT 1h 2100 /tmp/btc-1h.json
bun scripts/mt4-walk-forward.ts --data /tmp/btc-1h.json,/tmp/eth-1h.json --out /tmp/results.json   --segments 15 --seeds 3 --fitness total_pnl,sharpe,composite [--variants shown,hidden]
bun scripts/mt4-walk-forward.ts --merge /tmp/a.json,/tmp/b.json   # summary of parallel runs (--seed-base)
```

For each segment the real GA trains on `--window` candles (500), then the genome it would publish is evaluated on the next `--test` candles (100), which training never saw. The chained test segments of a symbol are its out-of-sample record: the summary gives per symbol and seed the annualised metrics next to buy and hold, then PASS / FAIL against each criterion of ADR-0030 (`CRITERIA` in the script: the per-segment thresholds `ADMISSION_THRESHOLDS` of `src/domain/model-admission.ts`, whose Calmar and drawdown are those of ADR-0097, plus protocol, significance, stability and beating buy and hold), then PASS / FAIL of the ADR-0097 equal-weight buy-and-hold reference on Calmar and drawdown. `--seed-base` lets several processes share the seeds. Results: ADR-0025 (first run), ADR-0030.

## Environment Variables (TRAINER\_\*)

Defaults, and the TLS paths: [ENV.md](../deployment/ENV.md).

| Variable              | Description                                     |
| --------------------- | ----------------------------------------------- |
| `TRAINER_SYMBOLS`     | Symbols to trade (comma-separated)              |
| `TRAINER_DATA_WINDOW` | Candles kept per symbol (145000 1m bars)        |
| `TRAINER_*`           | Generations, population size, time budget, etc. |
| `TRAINER_MODEL_DIR`   | Model artifacts directory (`/data/checkpoints/models`) |
| `TRAINER_MODEL_RETENTION` | Versions kept per symbol (default 20)        |
| `TRAINER_ASSETS`      | `ASSET:type` registry assets trained on daily bars ([ADR-0083](../adr/0083-daily-bars-from-signals-for-registry-assets.md)) |
| `FEATURE_SIGNAL_INPUTS` | `true`: the signals of `TRAINER_SIGNAL_FEATURES` enter the network as value, age and confidence inputs (default `false`, [ADR-0081](../adr/0081-signal-inputs-to-the-network.md); GA input mask `FEATURE_INPUT_MASK_GENE`, [ADR-0082](../adr/0082-input-mask-gene.md)) |
| `FEATURE_INPUT_MASK_GENE` | `true`: the GA evolves a mask over the input groups (default `false`, [ADR-0082](../adr/0082-input-mask-gene.md)) |
| `FEATURE_SHARED_TRUNK` | `true`: all symbols trained in one session, shared hidden layers, one head per symbol (default `false`, [ADR-0076](../adr/0076-multi-asset-trainer-shared-encoders-and-agent-hierarchy.md) step 1) |
| `FEATURE_SECTOR_MANAGER` | `true`: after each symbol session, also trains and publishes the class-predicting analyst `analyst.<symbol>` (default `false`, ADR-0076 step 4) |
| `FEATURE_ALLOCATOR` | `true` (with `FEATURE_SECTOR_MANAGER`): once two sectors have a manager, also trains and publishes `allocator.default` over them (default `false`, ADR-0076 step 5) |
| `FEATURE_RISK_ADJUSTED_FITNESS` | `false` forces `total_pnl` whatever `TRAINER_FITNESS_TYPE` (default `true`, [ADR-0025](../adr/0025-ga-fitness-wired-to-fitness-type.md)) |
| `FEATURE_ACTION_SPACE_GENE` | `true`: the GA chooses the action space (default `false`, [ADR-0039](../adr/0039-configuration-feature-flags.md)) |
| `FEATURE_TOPOLOGY_GENES` | `true`: bounds the evolved depth and width (default `false`, ADR-0076 §4) |
| `FEATURE_EVENT_DRIVEN_DECISIONS` | `true`: the agent decides on market events, not every bar (default `false`, ADR-0076 §5) |
| `FEATURE_ANCHORED_EVENT_DECISIONS` | `true`: event decisions read a bounded history (default `false`, ADR-0076 §5) |
