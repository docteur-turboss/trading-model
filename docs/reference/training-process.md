# Training Process — Implementation Reference

## 1. Service Initialization (`src/application/index.ts`)

On startup:

1. `createBootstrap` initializes Express with TLS, rate limiting, and routes
2. Each session reads the candle window from the scraper (no bus subscription, ADR-0078) into `MarketDataBuffer` which maintains per-symbol state with running normalizers

## 2. Training Trigger

Training starts when **enough candles** (formula in [Trader Trainer, Training Loop](../services/trader-trainer.md#training-loop)) have been received for a symbol. A timer of `TRAINER_INTERVAL_MS` (4 h by default) then runs training sessions:

```
startTrainingLoop():
  for each symbol in TRAINER_SYMBOLS, starting after the last one trained:
    if symbol has enough candles and fresh data:
      remember it as the last one trained
      trainer.train(symbol)
      stop (train one symbol per interval)
```

The scan is round-robin: every eligible symbol gets its turn, and a symbol whose training keeps failing does not hold the loop.

## 3. Data Preparation (`MarketDataBuffer`)

For each symbol, `getAllWindows()`:

1. Calls `buildMarketSteps()` to convert raw market data into `MarketStep[]`
   - Each step contains: `price`, `features` (Float32Array of `FEATURE_DIM` values), `timestamp`
   - **Point in time** (ADR-0030): a candle's features read only what was known at its close: the candles closed by then, and normalisation statistics of those candles only. Later data never changes an earlier step. Only the candles feed the features (ADR-0078): a new pod and an old one build the same steps
2. Cuts off the newest steps as the test segment (`TRAINER_TEST_SPLIT`, ADR-0068), then splits the rest into train/validation sets (`TRAINER_VALIDATION_SPLIT`)

With `FEATURE_SIGNAL_INPUTS`, each signal of `TRAINER_SIGNAL_FEATURES` adds a value, an age and a confidence input (ADR-0081). With `TRAINER_WALK_FORWARD_FOLDS` ≥ 2, the data before the test segment is cut into folds instead of one train/validation split.

Behind `FEATURE_EVENT_DRIVEN_DECISIONS` (default off) the agent decides only on bars where a detector fires (price move or volume spike), at least `minGap` bars apart; thresholds and `minGap` are genes, the network sees the bars since its last decision, and returns are discounted by the bars elapsed. Off: it decides on the bars whose number (open time / interval) is a multiple of `frameSkip`, so training, replay and live decisions use the same bars (ADR-0076 §5).

**Feature vector** (`FEATURE_DIM` = 18 dimensions):

| Index | Feature                                          |
| ----- | ------------------------------------------------ |
| 0     | Normalized close price                           |
| 1     | Normalized volume                                |
| 2     | Price change %                                   |
| 3     | Close position within candle                     |
| 4     | High-low range / close                           |
| 5-7   | Normalized open, high, low                       |
| 8     | Volume ratio                                     |
| 9-16  | Last 8 closes sliding window                     |
| 17    | Bias (constant 1.0)                              |

## 4. Training Session (`Trainer.train()`)

1. Creates a `GeneticAlgorithmRunner` with:
   - `windowSets`: train/validation split of market data
   - `backendFactory`: function that creates RLBackends from genomes
   - `initialControl`: population size, generations, time budget, episodes
   - `onGeneration` callback: logs progress
   - archive updated with the Pareto front each generation

2. Calls `runner.run()` which executes the full GA evolution loop

Genome evaluation and the generation loop: [GA Loop](genetic-algorithm.md#ga-loop-generation-cycle).

## 5. Post-Training

After training completes:

- The best agent's summary is served by `GET /best-agent`
- The next `TRAINER_INTERVAL_MS` tick will trigger training on the next symbol

---

## Key Metrics Logged Per Generation

```
[Trainer] Gen 17: best=2.3456, avg=1.2345, archive=3, stagnation=0, elapsed=12.3s
```

- **best**: Highest fitness in current population
- **avg**: Average fitness across population
- **archive**: Number of non-dominated solutions in Pareto archive
- **stagnation**: Generations without fitness improvement
- **elapsed**: Wall-clock time since training started

---

## Wallet Simulation

Each evaluation trades a simulated wallet (`createWallet`, parameters `SIMULATOR_PARAMS`, with the costs of the asset class for daily assets, ADR-0083): a decision fills at the open of the next bar, the last bar at its close, and pays the fee and the execution cost (ADR-0066).

### Reward Calculation

Reward of a decision = PnL at the next decision's price − PnL just before its trade: its trading cost plus the price move on the position it left. It is only known at the next step, so the last decision of the training window is never stored. The window end is a truncation: stored transitions keep their bootstrap (ADR-0025).

Reward shaping (configured in genome):

- `scale`: Multiply by scaleFactor
- `clip`: Clamp to [clipMin, clipMax]
- `normalize`: Z-score normalization on the fly
- `sparse`: Only reward at episode end (the episode total on the last step)

Reward shaping only changes what the agent learns from; fitness never reads it (ADR-0025).

### Episode Reset

Between episodes, wallet resets to initial state, experience pool clears, epsilon resets.

---

## RNG Seeding

Reproducibility via seeded PRNG (mulberry32 algorithm):

- `networkSeed` — initial population generation
- `mutationSeed` — mutation RNG stream (offset by generation)
- Separate RNG instances for mutation and crossover per generation

## Walk-forward validation on real candles (MT4)

```bash
cd services/trader-trainer
bun scripts/fetch-klines.ts BTCUSDT 1h 2100 /tmp/btc-1h.json
bun scripts/mt4-walk-forward.ts --data /tmp/btc-1h.json,/tmp/eth-1h.json --out /tmp/results.json   --segments 15 --seeds 3 --fitness total_pnl,sharpe,composite [--variants shown,hidden] [--features klines]
bun scripts/mt4-walk-forward.ts --merge /tmp/a.json,/tmp/b.json   # summary of parallel runs (--seed-base)
```

For each segment the real GA trains on `--window` candles (500), then the genome it would publish is evaluated on the next `--test` candles (100), which training never saw. The test segments of a symbol, chained, are its out-of-sample track record: the summary gives per symbol and seed the annualised Sharpe, Sortino, return, maximum drawdown and Calmar (return / drawdown), next to buy and hold, then PASS / FAIL against each success criterion of ADR-0030. `--seed-base` lets several processes share the seeds. Results: ADR-0025 (first run), ADR-0030.
