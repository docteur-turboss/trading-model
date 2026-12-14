# ADR-0030: Point-in-Time Features and Explicit Success Criteria for the MT4 Walk-Forward Validation

**Status:** Accepted
**Date:** 2026-10
**Related:** [ADR-0025](./0025-ga-fitness-wired-to-fitness-type.md) (fitness, DQN learning, first MT4 run), [ADR-0022](./0022-versioned-model-artifacts.md) (normalisation statistics stored with a model)
**Verified by:** `services/trader-trainer/tests/unit/domain/point-in-time.spec.ts`, `services/trader-trainer/tests/unit/domain/market-data-buffer.spec.ts`, `packages/model-runtime/tests/unit/features/feature-builder.spec.ts`

## Context

The 2026-09-13 architecture audit put MT4 on the mid-term roadmap: once ingestion is reliable (CT2) and the hyper-parameters are wired (CT3), validate the GA/DQN engine empirically on real historical data, against explicit success criteria (Sharpe, Sortino, drawdown against annualised return, paper trading against backtest gap). Checked on 2026-10-31:

- **No criterion was written down.** The first walk-forward run (ADR-0025, 2026-10-31) concluded "MT4's success criteria are not met" without any threshold. Its script gave Sharpe, Sortino and drawdown per 100-hour segment, but no return / drawdown ratio, no annualised return, one seed per segment, and no chained out-of-sample track record.
- **The features leaked the future.** `MarketDataBuffer` built every step from the symbol state as it was at build time:
  - the order book, book ticker and 24h ticker were the latest received, the same for every past candle (the 24h price change of the last day was visible at the first candle of the window);
  - the price snapshot feature read the latest live price ticker, the price at the end of the window, at every past candle;
  - the trade features took the trades from one minute before the candle open, with no upper bound: every trade received after the candle;
  - every input was normalised with statistics of the whole buffer, so a close was scored against the mean of closes still to come.

  The live trainer trained and validated on these inputs, and the walk-forward script built its test steps from a buffer holding the test candles: the first run's out-of-sample segment was normalised with its own future (it fed candles only, so normalisation was its only leak).
- **The scraper resends trades**: it fetches the latest 100 trades every minute, and the trainer appended them again, counting them twice in the statistics.
- **No paper trading exists**: nothing runs a published model on live data, so the paper trading against backtest gap cannot be measured.

## Decision

1. **Point-in-time features** (`forEachPointInTime`, `src/domain/market-data/point-in-time.ts`). A candle is known at its close; each step reads only what was known then:
   - the latest order book and book ticker received by the close (stamped at reception by the scraper), the latest 24h ticker whose window closed by then (`closeTimestamp`), the latest price ticker received by then (stamped by the trainer at reception), else the close;
   - the trades of the minute ending at the close (`TRADE_LOOKBACK_MS`), by their own time;
   - normalisation statistics rebuilt from that data only, in time order. The statistics kept with the symbol (stored with a model, ADR-0022) are unchanged.

   The symbol state keeps snapshot histories (`orderBooks`, `bookTickers`, `tickers24h`, `prices`, bounded like the candles; order books reduced to one level per side, which keeps the averages and quantities the features read). Snapshots and trades are kept in time order; one that is not newer than the last (same trade id, same timestamp) is dropped and not counted. Consequence: an order book fetched right after a candle closes first shows at the next candle. Models published before this change were trained on leaked inputs; their metrics are not comparable.

2. **Success criteria.** MT4 passes when every criterion holds on the out-of-sample track records, after the 0.1 % taker fee (and, from [ADR-0066](./0066-simulated-fills-at-next-bar-open-with-execution-costs.md), after the next-open fill and 5 bps of half-spread and slippage):

   | Criterion | Threshold |
   | --- | --- |
   | Protocol | at least 2 symbols, 12 chained test segments per symbol, 3 GA seeds per segment |
   | Sharpe ratio, annualised (mean over symbol × seed track records) | ≥ 1.0 |
   | Sortino ratio, annualised (same) | ≥ 1.5 |
   | Calmar ratio: annualised return / maximum drawdown (same) | ≥ 1.0 (the worst fall does not exceed one year of return) |
   | Significance: one-sided t-statistic of the mean segment return (one value per symbol and segment, mean over seeds) | ≥ 2.0 |
   | Stability: share of symbol × seed track records with a positive Sharpe | ≥ 80 % |
   | Beats buy and hold: mean Sharpe above buy and hold's Sharpe on the same bars | on every symbol |
   | Paper trading against backtest, same period and genomes, at least 30 days | return within 25 % of the backtest's and Sharpe within 0.3: **open**, needs a paper-trading runner |

   A track record is a symbol's test segments chained in time order, for one seed: PnL per bar (mean over the evaluation episodes), annualised from the bar spacing; returns and drawdowns are in % of the initial cash, on which trades are sized (ADR-0025 item 16).

3. **Protocol** (`services/trader-trainer/scripts/mt4-walk-forward.ts`): 500 training candles (its own 80 / 20 train / validation split), then 100 test candles never seen by training, segment after segment; the real `TrainingSession`, population 20, 30 generations, 10 evaluation episodes. `seedOffset` (`TrainingSettings`, 0 = the default seeds) makes the seeds independent and reproducible. The features are the candles alone since ADR-0078 (the former `--features klines` option rebuilt a 24h ticker and trades from the candle files). The script prints PASS / FAIL for each criterion.

## Alternatives Considered

| Alternative | Reason for Rejection |
| --- | --- |
| Keep the latest snapshot, drop the order book / ticker / price inputs instead | Loses the inputs the scraper collects; the leak in the trades and the statistics stays |
| Freeze the normalisation statistics at the end of the training window only | The training steps would still be scored against their own future |
| Criteria per 100-hour segment | One segment is 4 days: an annualised ratio on it is mostly noise; the chained track record is what a walk-forward measures |
| Judge on mean return only | A long-biased agent follows the market: Sharpe, drawdown and buy and hold tell an edge from exposure |
| Rebuild the trade features from Binance aggregate trades | Millions of trades per month per symbol for a feature that summarises one minute; the taker volumes of the candle give its buy ratio exactly |

## Consequences

- Training and validation no longer see the future. Live training costs one pass over the buffer per build, as before.
- The order book inputs are never exercised by a historical run until the scraper's own history is long enough (it keeps no order book in MySQL, `market_candles` / `market_trades` / `market_tickers` only). *Amended by [ADR-0053](./0053-order-books-persisted-not-served.md): order book snapshots are kept in `market_order_books` from then on.*
- MT4 cannot pass while the paper trading criterion is open.
- *Amended by [ADR-0069](./0069-model-admission-verdict-on-the-test-segment.md): the trainer checks the Sharpe, Sortino, Calmar and buy and hold criteria on the test segment of every stored model.*
- *Amended (issue #2805): the Sharpe threshold of the admission verdict rises with the symbol's `attempt` on the same test segment by `sqrt(2 ln attempt) × sqrt(barsPerYear / test bars)` (zero on the first try); the manifest `admission.thresholds.minSharpe` and `training.model.published` `minSharpe` carry the effective value.*

## Results

> **State as of 2026-11-11:** MT4 fails; no real capital may be committed until it passes every criterion above, paper trading included ([algorithmic-trading-compliance.md](../compliance/algorithmic-trading-compliance.md) §6, item 11). The figures below are to be redone after PR #589 (see the reproducibility note) and after realistic trading costs are modelled (#883). The runs below are the historical record.

Run of 2026-10-31: BTCUSDT and ETHUSDT 1h candles from 2026-08-04 to 2026-10-31, 15 chained test segments per symbol (2026-08-29 → 2026-10-31), 3 seeds, position shown, `--features klines`, point-in-time features. Buy and hold over the same bars: Sharpe −0.21 (BTC) and −1.09 (ETH), mean segment return −0.32 %.

Per-fitness table (2026-10-31): `git show d6dd89526:docs/adr/0030-mt4-point-in-time-features-and-success-criteria.md`.

- **MT4 fails every criterion, for every fitness.** Only the protocol holds.
- **`sharpe` and `composite` lose significantly** (t below −2): selecting genomes on the validation Sharpe picks agents that lose after fees out of sample. `total_pnl` is the least bad and stays the default.
- **The seed decides more than the fitness.** With `total_pnl`, the six track records range from a Sharpe of −3.73 to +1.38 (ETH seed 0: +27.6 % a year, Calmar 3.8); the same data with another seed loses 41.7 % a year. Nothing here separates an edge from luck.
- **Buy and hold:** the mean `total_pnl` Sharpe beats it on ETH (+0.03 against −1.09: a falling market, the agent is less exposed) but not on BTC (−1.38 against −0.21).

> **Reproducibility note (2026-11-08, PR #589):** the trainer simplification removed RNG draws, so same-seed runs no longer replay the figures above. Re-run `scripts/mt4-walk-forward.ts` before comparing.

Run of 2026-11-11 ([ADR-0066](./0066-simulated-fills-at-next-bar-open-with-execution-costs.md), issue #883): same protocol on 2026-08-16 to 2026-11-11, fitness `total_pnl`, the ADR-0066 simulator (next open + costs) against the former one (same close, fee only) on the same candles and seeds. Buy and hold: Sharpe −0.62 (BTC) and −1.85 (ETH).

Per-simulator table (2026-11-11, issue #883): `git show d6dd89526:docs/adr/0030-mt4-point-in-time-features-and-success-criteria.md`. Next open + costs: Sharpe −3.31, t −2.51; same close, fee only: −3.51, −2.62.

- **MT4 still fails every criterion.** The agents lose significantly out of sample (t below −2) and do worse than buy and hold on both symbols.
- **The cost model does not change the verdict**: the realistic simulator scores slightly better, within the spread between seeds (Sharpe −1.53 to −4.66 per track record with costs). With no edge to erode, this run cannot price the former simulator's optimism.

Run of 2026-12-10 (ADR-0096 (deleted), issue #3853): BTCUSDT and ETHUSDT 1h candles from 2026-09-26 to 2026-12-10 (1,800 each), 12 segments, window 500, test 100, population 20, 30 generations, fitness `total_pnl`, seeds 0-2, variants `shown` and `bracket`. Buy and hold: Sharpe −6.13 (BTC) and −5.99 (ETH).

| Test Sharpe | BTC s0 | BTC s1 | BTC s2 | ETH s0 | ETH s1 | ETH s2 | Mean | t |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| `shown` | −5.77 | −5.95 | −5.91 | −7.47 | −2.55 | −5.30 | −5.49 | −2.48 |
| `bracket` | −5.54 | −5.82 | −6.98 | −7.03 | −7.55 | −3.69 | −6.10 | −2.74 |

- **Not admitted:** both variants fail every criterion but buy and hold (`bracket` fails it on ETH too).
- **Bracket exits give no gain:** mean Sharpe −6.10 against −5.49 without them, inside the spread between seeds (−2.55 to −7.55). ADR-0096 criterion not met: the rule is removed.

Run of 2026-12-13 ([ADR-0097](./0097-trainer-measurement-gate-until-2027-02-28.md), issue #3861): sha `6425537f0`, BTCUSDT and ETHUSDT daily candles from 2022-04-18 to 2026-12-12 (1,700 each, `scripts/fetch-klines.ts <SYMBOL> 1d 1700`), 12 segments, window 500, test 100 (test bars 2023-09-08 → 2026-12-12), population 20, 30 generations, fitness `total_pnl`, variant `shown`, seeds 0-2. Buy and hold: Sharpe 1.05 (BTC, 52.9 % a year, drawdown 56.3 %) and 0.65 (ETH, 44.7 % a year, drawdown 84.3 %).

| Test track record | BTC s0 | BTC s1 | BTC s2 | ETH s0 | ETH s1 | ETH s2 |
| --- | --- | --- | --- | --- | --- | --- |
| Sharpe | 0.07 | 0.06 | 0.46 | −0.99 | −0.06 | 0.13 |
| Annual return % | 0.25 | 0.25 | 1.89 | −4.24 | −0.26 | 0.63 |
| Max drawdown % | 9.88 | 9.43 | 7.73 | 15.17 | 8.52 | 9.28 |
| Calmar | 0.03 | 0.03 | 0.24 | −0.28 | −0.03 | 0.07 |

ADR-0097 reference (equal-weight buy and hold, same costs and exposure cap) on the same test bars: BTC Sharpe 1.04, Calmar 0.93, drawdown 5.58 %; ETH Sharpe 0.65, Calmar 0.52, drawdown 8.36 %.

- **Model not admitted:** mean Sharpe −0.05, t −0.11 over 24 segment returns, 67 % of track records with Sharpe > 0, worst drawdown 15.17 %. It fails every criterion and does worse than buy and hold on both symbols.
- **Reference not admitted either:** it beats the model on every symbol but fails Calmar ≥ 2 and drawdown ≤ 5 % on both.
- **Daily bars do not change the verdict** of the 1h runs: the agent stays almost flat (|annual return| below 5 %) while the market moves 45-53 % a year.
