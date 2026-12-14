# ADR-0076: Multi-Asset Trainer: Shared Encoders, a Three-Level Agent Hierarchy and a Migration Path in Flagged Steps

**Status:** Accepted
**Date:** 2026-11
**Verified by:** `services/trader-trainer/tests/unit/domain/genetic-algorithm/event-driven-decisions.spec.ts` (section 5), `services/trader-trainer/tests/unit/domain/genetic-algorithm/shared-trunk.spec.ts` (section 9 step 1), `services/trader-trainer/tests/unit/domain/genetic-algorithm/topology-genes.spec.ts` (section 9 step 3), `packages/model-runtime/tests/unit/sector-replay.spec.ts` and `packages/model-runtime/tests/unit/env/wallet-manager.spec.ts` (section 9 step 4: multi-asset simulator, analyst signal, pooling, sector replay; step 5: allocator clipping and replay in the same `packages/model-runtime/tests/unit/sector-replay.spec.ts`, evaluator replay in `services/model-evaluator/tests/unit/evaluate-model.spec.ts`, allocator population and publication in `services/trader-trainer/tests/unit/application/trainer.spec.ts`; step 4 analysts: `services/trader-trainer/tests/unit/domain/genetic-algorithm/analyst.spec.ts`; step 4 managers: `services/trader-trainer/tests/unit/domain/genetic-algorithm/sector-manager.spec.ts`, publication in `services/trader-trainer/tests/unit/application/trainer.spec.ts`, retention in `services/trader-trainer/tests/unit/adapters/outbound/file-model-artifact-store.spec.ts`), manual runs 2026-12-10 of the step 4 and step 5 measures (section 9), manual review 2026-11-20 (sections 1 to 4 and 6 to 9 add no code yet: each step issue adds its spec here)
**Related:** [ADR-0001](./0001-ga-dqn-training.md) (GA + DQN), [ADR-0022](./0022-versioned-model-artifacts.md) (artifacts), [ADR-0030](./0030-mt4-point-in-time-features-and-success-criteria.md) (success criteria), [ADR-0036](./0036-multi-dimension-signals-mvp.md) (signals), [ADR-0039](./0039-configuration-feature-flags.md) (flags), [ADR-0044](./0044-singleton-trainer.md) (singleton trainer), [ADR-0049](./0049-downstream-context-for-models-and-signals.md) (downstream context), [ADR-0061](./0061-n-1-compatibility-of-public-api-and-bus-messages.md) (N-1), [ADR-0064](./0064-risk-and-execution-context-before-order-flow.md) (risk and execution), [ADR-0066](./0066-simulated-fills-at-next-bar-open-with-execution-costs.md) (simulator), [ADR-0068](./0068-test-segment-for-published-model-metrics.md) (test segment), [ADR-0069](./0069-model-admission-verdict-on-the-test-segment.md) (admission), [ADR-0099](./0099-trainer-inputs-from-order-book-trades-and-higher-candles.md) (inputs)

**Decision (owner, issue #1306, 2026-11-20):** accepted with the recommended answers. **Q1**: mean pooling first; attention is written only if the step 4 ablation shows pooling is the limit (step 6 stays conditional). **Q2**: the scraper registry entry (`signal-registry.json`, its `sector` and `assetType` fields; `assetType` replaces `assetClass`, owner decision on #3171) is the authoritative source of an asset's sector and class; no separate table. **Q3**: the allocator learns the limits as inputs in training, and production clips to them; the risk context of ADR-0064 still enforces them. **Q4**: the first target is 100 assets: hierarchy by sector, attention optional inside groups. Accepting this ADR added no code by itself (ADR-0029); #1306 is split into one issue per step of section 9 once its other resumption conditions (#1298, #1300) are met.

## Context

The trainer evolves one independent network per symbol: a GA population and a DQN per symbol, `NETWORK_INPUT_LAYOUT.dim` = 33 inputs (32 features + agent exposure), hidden layers 64 and 32, 3 outputs (4 355 weights in a plain dense net), one decision per bar. `TrainingSession` runs one symbol at a time (`trader-trainer` is a singleton, ADR-0044). Three limits follow:

- Cost grows linearly with the asset count (measured below).
- No model sees another asset, so no sector, class or macro effect can be learned.
- Nobody splits capital between assets. [ADR-0036](./0036-multi-dimension-signals-mvp.md) and [ADR-0049](./0049-downstream-context-for-models-and-signals.md) point to "an agent architecture that does not exist yet".

The goal is many assets across classes (equities, ETFs, bonds, real estate, crypto) with a portfolio allocation.

### Measurements (code at `17691403b`)

One session of 50 generations (`TRAINER_GENERATIONS`) takes 100 to 200 s (one thread, order of magnitude), inside the 300 s budget of that time. At the production validation size (15 217 bars, 1 window, `dc000d335`, 2026-12-03) one generation takes about 14.4 s, so about 710 s for 50: `TRAINER_TIME_BUDGET_MS` is 900 s (issue #3447). Timings and method (issue #1306): `git show d6dd89526:docs/adr/0076-multi-asset-trainer-shared-encoders-and-agent-hierarchy.md`.

**Budget of one session per asset count** (sequential, about 710 s measured to 900 s budget per asset at the production size, interval `TRAINER_INTERVAL_MS` = 4 h):

| Assets | One pass over all of them | Fits the 4 h interval |
| --- | --- | --- |
| 10 | 2 to 2.5 h | yes |
| 100 | 20 to 25 h | no |
| 1 000 | 200 to 250 h | no |

Past about 16 assets (20 at the measured 710 s) the current design cannot refresh every model every 4 h, even before any inter-asset view.

## Decision

### 1. Factor the compute by data type (shared encoders)

One encoder per data type (order book, candles per cadence, trades, signals) maps the raw features of any asset to a fixed-size vector (proposed 16 values). Weights are shared by every asset, and an asset identity is not an input. The per-asset part shrinks to normalization statistics and a small head. Target cost: proportional to the number of types (4 to 6 encoders), not the number of assets: the GA evolves the encoders once and the DQN trains on the pooled experience of all assets.

| Option | Cost | Note |
| --- | --- | --- |
| A. Keep one network per asset | linear in assets, table above | status quo |
| B. One shared trunk trained on all assets, per-asset head (recommended first step) | one session per group, about the cost of 1 to 2 current sessions | dense layers only: no new code in the network |
| C. B plus one encoder per data type, evolved separately | one population per type | needs the input mask (#1299) and the topology genes of section 4 |

**Amended 2026-12-13** (owner decision, #4179): option C is to be built (section 9 step 2, #4184). It cancels the drop of #1898. The vector size of each encoder is a GA gene again, not a fixed 16.

### 2. Cross-asset view

One token per asset (the encoder vector), then a module that mixes tokens. Attention for `T` tokens of size `d` costs about `2 T^2 d + 4 T d^2` FLOP per forward pass. At the measured 2.5 GFLOP/s and `d` = 32 (estimate, not measured):

| Tokens `T` | Forward | Forward + backpropagation | Per generation (100 000 steps) |
| --- | --- | --- | --- |
| 10 | 0.02 ms | 0.06 ms | 6 s |
| 100 | 0.4 ms | 1.2 ms | 2 min |
| 1 000 | 27 ms | 80 ms | 2.2 h |

Attention stops being practical between 100 and 1 000 tokens on one CPU thread: the quadratic term dominates. Hence the hierarchy: attention (or its cheaper variant) inside groups of at most about 100 assets, never across all assets. The variant without attention is mean pooling of the tokens (plus max pooling), costing `T d`, linear in `T`: it loses the pairwise weights but keeps "what the group looks like".

### 3. Three levels

| Level | Reads | Decides | Emits |
| --- | --- | --- | --- |
| Asset analyst | encoder vectors of its asset, signals of the asset | allocates nothing | signal vector: distribution over N classes of future return |
| Sector manager | signal vectors of its assets, sector and area signals of the scraper (ADR-0036 dimensions) | weights inside the sector, sector exposure | sector vector (pooled signal of its analysts) plus the weights |
| Portfolio allocator | sector vectors, cash, risk limits as inputs | split between classes, cash share | target weights per class and per sector, never an order |

Owner decision on #3171: the analyst is its own GA and DQN population, beside the trading models, and predicts the class of the future return. N and the prediction horizon are GA genes; class bounds are the quantiles of the returns of the training window, written in the manifest. The DQN is rewarded when the predicted class occurs; GA fitness is the rank correlation between the expected class and the realised return. A manager is bound to the analyst versions listed in its `components`: its input width is the largest N among them, narrower distributions are padded with zeros, and replacing an analyst means retraining the manager. Built: the replay (`replaySectors`) and, behind `FEATURE_SECTOR_MANAGER`, the analyst population (`analyst.ts`): N in [3, 9] and the horizon in [1, 24] bars are its genes, the inputs are the market features of the asset (no agent state), each DQN step plays a class and earns 1 when it occurs (terminal transitions), the better half of the population survives and each child moves N or the horizon by one; it trains after the trading session of the symbol, on the newest walk-forward fold, and its bounds are in the manifest `genome.analyst` (`classes`, `horizon`, `bounds`). Fitness on the test segment is the published `metrics.fitness`; Sharpe, return and drawdown are 0 (it trades nothing) and it has no admission verdict. Analysts of one sector with different horizons or class bounds are aligned, never refused (horizons are GA genes, so a sector would almost never train otherwise): classes are read by index from the lowest, padded with zeros to the largest N, horizons and bounds are not compared; the manager learns on the next-bar return whatever their horizons.

**Amended 2026-12-13** (owner decision, #4179): behind `FEATURE_ANALYST_SIGNAL_VECTOR` (default false, #4185) the analyst emits a signal vector instead of the class distribution: directional score in [-1, 1], confidence in [0, 1], estimated volatility and liquidity (both at least 0), horizon (the existing gene). Built (#4185): the DQN plays one of 5 levels of the score and earns level × sign of the return realised at the horizon; confidence is the softmax share of the level played (it depends on the scale of the Q values: not a calibrated probability); volatility and liquidity are regressed (squared error) on the realised volatility (root mean square of 1-bar returns over the horizon, in units of its training mean) and on the mean volume ratio over the horizon relative to the training window median. GA fitness: rank correlation of the score with the realised return, weighted by confidence, minus 0.1 times the mean absolute error of the predicted volatility relative to the mean realised volatility (that error is about 0.6 and the correlation a few hundredths: unweighted, selection ignored direction). The reward is linear in the level, so in theory only -1 and 1 are optimal; the middle levels still occur through network approximation. Manifest: optional `genome.analyst.output` (`distribution` when absent, or `vector`); a manager bound to distribution analysts is replayed as before.

Sector taxonomy comes from the scraper registry: the `assetType` and `sector` of the asset's entry, as they are (owner decision on Q2, #3171).

### 4. Topology driven by the GA

Genes (all behind the flags of section 9): input mask over feature groups (#1299), vector size per encoder, attention heads (0 means mean pooling), depth, action space (3 actions today; adds size buckets), trigger thresholds (section 5), minimum delay between two actions. One population per level, evolving separately: the analyst population is scored on the asset (built: N and horizon genes, section 3), the manager population on the sector return with analysts frozen, the allocator on the portfolio with managers frozen. When topology varies, crossover is homologous: genes are aligned by role (layer position, mask group), a parent without the gene passes the other's; a size mismatch pads with zeros or truncates, as `setWeights` already refuses a wrong length. Cost: the search space grows; keep the number of free topology genes small per step (section 9). Owner decision on #3171: the manager is trained by GA and DQN, with its weights and exposure discretised: the same network, shared weights, is applied to every asset and gives one weight output and one exposure output per asset (no combined action space). Built behind `FEATURE_SECTOR_MANAGER` (`sector-manager.ts`): after each analyst is stored, the manager of the asset's registry sector (`sector.<assetType>.<sector>`) trains over the newest analyst of each of its symbols, frozen, on their newest folds (bars all assets share); input per asset: its signal then the mean pool (`managerInputDim(width, "mean")`, manifest `pooling: mean`); the DQN targets are discretised: the weight output earns +1 when the asset beats the sector mean next-bar return, -1 otherwise, the exposure output +1 when that mean rises, -1 otherwise (terminal transitions); GA fitness is the compounded sector return (exposure times weighted next-bar returns, no costs: the evaluator replay has them) on the validation bars, the better half survives, children add Gaussian noise to their parent's weights; `components` name the exact analyst versions (`symbol`, `version`, `sha256`), and the artifact store keeps an analyst version a stored manager names beyond `TRAINER_MODEL_RETENTION` (ADR-0022).

### 5. Event-triggered decisions

Decide on an event instead of every bar: price move above a threshold, volume spike, order book imbalance. A priority filter keeps the strongest events when several assets fire, a per-asset delay prevents repeats. The elapsed time since the previous decision becomes an input. Thresholds and delay are GA genes. Already open: #1301. Effect on the budget: decisions per episode fall, so the DQN steps per generation fall in proportion; the measurement criterion is in section 9.

Implementation of #1301 (owner decision, option 1): with `FEATURE_EVENT_DRIVEN_DECISIONS` (ADR-0039, default false) every genome carries `rl.horizon.decision` (`mode: "on_event"` set at creation and never mutated, `priceMove`, `volumeMultiple`, `minGap`, fixed bounds) and a 33rd network input `BarsSinceDecision`, declared in the manifest `features.fields`; flag false: no `decision` gene, 32 inputs, same genome as before. Detectors read the bars closed up to the decision bar (close move over 5 bars, `volumeRatio`); no order-book detector yet. `frameSkip` is ignored in `on_event`. The n-step return and the bootstrap discount use the bars elapsed (`γ^Δbars`, per-transition `discount`), not the decision count. Bars between two decisions count 0 in the evaluation PnL curve, as with `frameSkip`; `decisions` is kept in the evaluation meta (0 = never trades, not admissible). Amended (issue #3357): `trades`, the executed buys and sells, replaces `decisions`, which counted decision bars.

**Amended 2026-12-13** (owner decision, #4179): `decision-consumer` decides on the same bars as training and replay (#4182): every `frameSkip` bars, or on the detectors when the genome is `on_event`. A priority filter keeps only the strongest events across assets on one bar (#4186). Detectors for order book imbalance, large trades and moving average cross are added (#4183), all off by default, on the inputs of [ADR-0099](./0099-trainer-inputs-from-order-book-trades-and-higher-candles.md).

### 6. Feasibility in this repository

The network is hand-written TypeScript (`packages/model-runtime/src/neural-network`, backpropagation in `services/trader-trainer/src/domain/neural-network`, 1 499 lines in total): dense layers, no attention, no convolution, CPU, `Float32Array`.

| Option | Cost to write | Cost to run | Risk |
| --- | --- | --- | --- |
| Hand-written attention | about 300 to 400 lines (projections, softmax, its Jacobian, backpropagation) plus a gradient check against finite differences; estimate 2 to 3 working days | table of section 2 | the backward pass of softmax and layer norm is the usual source of silent errors; the gradient check is mandatory |
| Library | adoption, plus the `deps:check` and image constraints (services run on Node, no native build in the images today); not evaluated here | unknown on this CPU | a native binding breaks the image build or ADR-0038 signing; a library with its own tensors needs a weight exporter to keep `network-serialization` (ADR-0022) |
| No attention: mean pooling | few lines, no new backward beyond dense | linear in `T` | loses pairwise weights; cheapest to try first |

Start without attention (Q1).

### 7. Artifact contract

A model is one symbol today (`ModelManifest.symbol`, `training.model.published`, the per-symbol model routes of the trainer). Proposed, all additive (ADR-0061):

- Manifest: optional `role` (`asset` by default, then `analyst`, `encoder`, `sector`, `allocator`) and optional `components: [{ role, id, version, sha256 }]` naming the shared parts an analyst depends on. Analysts are published under the group id `analyst.<symbol>` with `role: analyst`, in the manifest and the event (owner decision on #3171), so the trading model published under the symbol is unchanged and a reader N-1 never takes class outputs for actions.
- Shared encoder, sector manager and allocator: published under the same store with `symbol` replaced by a group id (`encoder.candles-1h`, `sector.equity.energy` as `sector.<assetType>.<sector>` with the registry values, `allocator.default`; `.` because `MODEL_SYMBOL_PATTERN` refuses `:`, owner decision on #3171), version rules of ADR-0022 unchanged. Readers read their weights on the artifact volume with the group id as the symbol value (ADR-0089).
- Event: `training.model.published` keeps its payload and adds the optional `role`; consumers that do not know it treat the event as an asset model. No new topic.
- Cross-version rule: a component is immutable; an analyst names the encoder version it was trained with, so replacing an encoder never changes a published analyst.

`model-evaluator` replays each model on the test segment (ADR-0068) with the admission verdict (ADR-0069), except an analyst, which allocates nothing and is never replayed alone; inside a composition, the candles of an `analyst.<symbol>` component are those of `<symbol>`, without the prefix (owner decision on #3171; both built: an analyst alone is recorded as `analyst-alone`, not replayed). `role` is a closed list: a reader N-1 refuses a manifest with `role: analyst`, so `FEATURE_SECTOR_MANAGER` is turned on only once every reader runs a release that knows it. For a hierarchy it must replay the composition: encoders, then analysts, then managers, then allocator, on one portfolio in the simulator of ADR-0066 (multi-asset wallet, shared cash). Step 5 (#1901): a manifest with `role: allocator` and `components` naming sector models is replayed this way (`replaySectors`); the allocator network reads, per sector, the pooled mean signal and the manager exposure, then the two limits (`riskLimits.maxExposureFraction`, optional `riskLimits.maxConcentration`), and outputs one logit per sector plus cash. Its output is clipped (`clipAllocation`: softmax, each sector at most `maxConcentration`, total at most `maxExposureFraction`) whatever the network says; the risk context of ADR-0064 still enforces the limits, and no route or message carries the intent until `risk-execution` consumes it (ADR-0029). `FEATURE_ALLOCATOR` trains the allocator GA population in `trader-trainer` and publishes `allocator.default`; step 5 measure below (owner decision on #1901: continue although step 4 is not validated).

### 8. Boundary with risk and execution

The allocator decides target weights per class and sector, the cash share and which constraints it was trained under (maximum loss, concentration, as `riskLimits.maxExposureFraction` is today). The risk context of [ADR-0064](./0064-risk-and-execution-context-before-order-flow.md) stays the only authority that enforces them: loss limits, kill switch, exposure caps, order creation. The allocator never emits an order and never holds broker credentials; its output is an intent input to that context. When both disagree, the risk context wins and the difference is logged.

**Amended 2026-12-13** (owner decision, #4179). The boundary above is unchanged: the allocator never emits an order. `decision-consumer` turns the target weights into intents on the existing path to `risk-execution`, behind `FEATURE_HIERARCHY_DECISIONS` (default false, #4189). The allocator also gets:

- Allocator constraints (#4187): a maximum drawdown and a VaR limit, read as inputs and clipped to in replay, evaluation and production.
- Leverage and hedge behind `FEATURE_ALLOCATOR_LEVERAGE` (default false, #4188), in the simulator and the simulated paper broker only. This section is the ADR that [ADR-0064](./0064-risk-and-execution-context-before-order-flow.md) §2 asks for. `risk-execution` enforces its own limits (service configuration, hard ceiling in code), never the values a manifest carries.

Drawdown and VaR are built (#4187, the first two bullets; the trainer's allocator uses `maxDrawdown` 0.04 and `maxVar` 0.01: the bar reaching the stop overshoots it, so the stop sits 1 point below the 5 % of ADR-0097; a bar losing more than that margin still crosses 5 %). Leverage and hedge are built (#4188, the last bullet):

- `riskLimits.maxDrawdown` and `riskLimits.maxVar`, optional fractions of capital. VaR: 95 % historical, one bar horizon, the weights applied to the last 250 one-bar returns (fewer when the history is shorter). The current drawdown and VaR are inputs too.
- Clipping: VaR of the target weights above `maxVar` multiplies total exposure by `maxVar / VaR`; drawdown at or above `maxDrawdown` sets it to 0; below the limits nothing changes. The drawdown stop is absorbing on purpose: cash never recovers it. A replay stays in cash to the end of its segment; in production the allocator's high-water mark is its own, not the one of `risk-execution`; it never resets by itself and restarts only with a new allocator version (#4189).
- `riskLimits.maxLeverage` (default 1) bounds an exposure multiplier; `riskLimits.maxHedgeFraction` (default 0) bounds a short position on the hedge instrument: in the replay and the trainer, the first asset of the first sector; in `risk-execution`, `hedgeSymbol`. The simulator charges fees and financing (10 % a year on borrowed cash and shorts) and closes every position when the equity falls under half of `gross / maxLeverage`. The trainer uses `maxLeverage` 1.5 and `maxHedgeFraction` 0.25. Hard ceilings in `risk-execution`: leverage 2, hedge 0.5. The loss and exposure caps of the risk policy are unchanged.

**Verified by:** `packages/model-runtime/tests/unit/sector-replay.spec.ts`, `packages/model-runtime/tests/unit/env/wallet-manager.spec.ts`, `services/risk-execution/tests/unit/risk-execution.pre-trade.spec.ts`

### 9. Migration path

Each step sits behind a flag (ADR-0039), has its measure on the test segment (ADR-0030, ADR-0068) and is one issue. A step passes when its criterion holds on at least 3 seeds (`seedOffset`) against the previous step as baseline, with the admission verdict (ADR-0069) not worse.

| Step | Content | Flag | Contracts touched | Success criterion |
| --- | --- | --- | --- | --- |
| 0 (open) | signal window #1297, signal inputs #1298, mask gene #1299, daily bars #1300, event trigger #1301 | one flag each | manifest `features.fields` (existing field) | each already defined in its issue |
| 1 (cheapest proof) | shared trunk trained on N symbols, per-asset head, existing dense code | `FEATURE_SHARED_TRUNK` | manifest optional `components` | on 10 symbols: median test-segment fitness within 5 % of the per-symbol models, session time at most one third of 10 sessions (about 6 to 11 min against 17 to 33 min) |
| 2 | one encoder per data type, evolved apart (reopened 2026-12-13) | `FEATURE_SHARED_ENCODERS` | manifest `role`, event `role`; group ids as symbol in the model routes | step 1 fitness kept at equal or lower cost; mask (step 0) removes a group without loss |
| 3 | per-asset action space plus topology genes (depth and layer width of the per-symbol network; owner decision 2026-11-26: no shared trunk, so no encoder vector size; cancelled 2026-12-13, see step 2) | `FEATURE_TOPOLOGY_GENES` | genome inside the manifest (free-form record) | genomes with different topologies cross without error (homologous crossover spec); fitness not below step 2 |
| 4 | sector manager with mean pooling, then ablate attention | `FEATURE_SECTOR_MANAGER` | `role: sector`, evaluator replays a sector | sector portfolio beats the equal-weight mix of its analysts on the test segment (Sharpe and drawdown, ADR-0030 criteria) |
| 5 | allocator and portfolio replay | `FEATURE_ALLOCATOR` | evaluator multi-asset replay, ADR-0064 intent input | portfolio beats equal-weight across classes at the same drawdown cap; no limit breach in replay |
| 6 (conditional) | attention in the manager | `FEATURE_ATTENTION` | none new | only if the step 4 ablation shows pooling is the limit: fitness gain over pooling larger than seed spread |

**Amended 2026-12-13** (owner decision, #4179): step 2 (#1898, dropped after step 1 failed its criterion) is reopened as #4184, whatever the step 1 result. The encoder vector size is a gene again, which cancels the 2026-11-26 note of step 3.

Step 1 is the first proof because it needs no new network code, answers "does sharing hurt" and attacks the cost table directly.

Step 1 as built (`FEATURE_SHARED_TRUNK`, `scripts/shared-trunk-bench.ts` measures it): the limits below stay until their step. (a) The trunk is not a separate artifact: every asset model carries its full weights and `components` names the trunk by the sha256 of its bytes, which nothing resolves or verifies yet; the trunk becomes a published, immutable component under a group id (section 7) at step 2, when the encoders need it. (b) The DQN trains symbol after symbol on the shared trunk, one replay buffer per window as before, not on one pooled buffer: pooling needs the replay to pick the head of each transition. Owner decision (issue #1897, option 1): kept for step 1; the pooled buffer moves to step 2 (#1898), and the cost of the GA, which the DQN does not change, is cut by #1911: each generation trains and evaluates every genome on a rotating subset of k symbols (`TRAINER_SHARED_TRUNK_SYMBOLS_PER_GENERATION`, default `max(1, floor(N / 3))`, k = N is the first build; slice moved by k per generation from the seed, each symbol seen the same number of times to one), the fitnesses of different generations come from different slices, so at the end of the GA every member of the Pareto archive is scored on all symbols and the best of those is published (`selectOnAllSymbols`), and the test segment of the published models is read on all symbols too. A symbol outside the slice of a genome's lineage gets the current trunk head (that of the last symbol trained) in `withHeadOf`: the limit of k < N. (c) The simulator costs of a group are those of its first symbol, so all symbols must be daily or all intraday (a mixed group is refused; per-asset costs differ inside a class). k = 3 (`floor(N / 3)`) is the default: fewer symbols per generation cannot cost more work than k = 4. Last measure (#2423, 10 Binance 1h pairs, 100 generations, 3 seeds, 2 passes): median group / per-symbol time 0.17, median test fitness -10.57 % per symbol against -11.80 % shared, 0 admissible model of 30 on both sides. Step 1 criterion: not met (fitness worse than the 5 % tolerance, admission inconclusive). Earlier passes (#2091, #2317): `git show d6dd89526:docs/adr/0076-multi-asset-trainer-shared-encoders-and-agent-hierarchy.md`.

Step 4 measure (`scripts/sector-bench.ts`, #3856): per seed one analyst per symbol, then the manager over them, both replayed by `replaySectors` on the test segment against the untrained equal-weight manager (equal weights, exposure output 1, same analysts; decision 2 on #3171). Run of 2026-12-10: BTC, ETH, SOL, BNB, XRP Binance 1h as one sector, 2000 training and 1500 test candles, 30 generations of 20, 3 seeds. Manager Sharpe -6.15, -6.16, -6.27 against -4.89 (buy and hold -5.56), drawdown 31 to 33 % against 34 %, 0 admissible model on both sides. Critère ADR-0076 étape 4 : non atteint. Pooling ablation: the analysts' mean test rank correlation is 0.003 to 0.038, so their signals carry no edge for any pooling to lose; the limit is the analysts, not pooling, and the step 6 condition is not shown.

Step 5 measure (`scripts/sector-bench.ts` with `;`-separated groups, #3130): per seed one manager per group, then the allocator (GA only, limits `maxExposureFraction` 0.1 and `maxConcentration` 1), replayed against the untrained allocator (zero weights: equal sector shares, same cap). Run of 2026-12-10: BTC+ETH and SOL+BNB Binance 1h as two sectors of one class (no free source gives another class's 1h candles here), 2000 training and 1500 test candles, 30 generations of 20, 3 seeds. Allocator Sharpe -15.69, 0.00 (all in cash), 10.92 against -6.14, -6.70, -7.17; drawdown 7.3, 0, 0 % against 7.4 to 8.3 %; admissible 1 against 0. Critère ADR-0076 étape 5 : non atteint (not better on every seed, and not across classes).
