# Training Process — Concepts

## Overview

The training process combines market data ingestion, feature engineering, genetic algorithms, and deep reinforcement learning to evolve profitable trading agents. This document explains the **what** and **why** of the training pipeline.

## End-to-End Flow (Conceptual)

```
Market Data → Feature Engineering → Walk-Forward Split → GA Evolution → Best Agent
```

## Walk-Forward Validation

A time-series validation technique essential for financial applications. Unlike random train/test splits (which leak future information), walk-forward validation respects temporal order:

```
|---- Training ----|-- Validation (selection) --|-- Test (newest) --|
```

The agent trains on the training window via Q-learning, and fitness is computed **only on the held-out validation window**. The newest steps (`TRAINER_TEST_SPLIT`) are cut off first and read by neither: the published metrics come from them (ADR-0068). `TRAINER_VALIDATION_SPLIT` then divides the rest (with `TRAINER_WALK_FORWARD_FOLDS` ≥ 2, the rest is cut into folds instead). This prevents overfitting to historical patterns and provides a realistic estimate of out-of-sample performance.

## Feature Engineering

Candles alone (ADR-0078) are turned into a vector of `FEATURE_DIM` values per time step: price action, volume, a sliding window of closes and a bias term. Index by index: [feature vector](../reference/training-process.md#3-data-preparation-marketdatabuffer).

Normalization (z-score) is applied per-symbol with running statistics, ensuring the network receives stable inputs despite changing market prices. Each step only sees the data known at its candle's close, statistics included (ADR-0030): no future value leaks into training or validation. With `FEATURE_SIGNAL_INPUTS`, the signals of `TRAINER_SIGNAL_FEATURES` add a value, an age and a confidence input each (ADR-0081).

## Training Loop

```
Every TRAINER_INTERVAL_MS (4 h by default):
  For each symbol (one per cycle):
    1. Check if enough data is available (`hasEnoughTrainingData`, see trader-trainer.md)
    2. Split data into train/validation/test sets
    3. Run GA evolution:
       a. Evaluate each genome on training data (Q-learning)
       b. Score genomes on validation data (fitness)
       c. Sort by NSGA-II (Pareto rank + crowding distance)
       d. Select elites, select parents, crossover, mutate
       e. Adapt control parameters
       f. Check termination
    4. Store best genome
```

### Event-driven decisions

Behind `FEATURE_EVENT_DRIVEN_DECISIONS` (default off) the agent decides only on bars where a detector fires (price move or volume spike), at least `minGap` bars apart; the thresholds and `minGap` are genes, the network sees the bars since its last decision, and returns are discounted by the bars elapsed. Off: it decides on the bars whose number (open time / interval) is a multiple of `frameSkip`, so training, replay and live decisions use the same bars. See ADR-0076 §5.

## Reward Shaping

The agent receives a reward after each trading step:

```
reward = PnL_after_trade - PnL_before_trade
```

This can be shaped to encourage desired behaviors:

| Strategy | Effect |
| -------- | ------ |
| **Scale** | Amplify or dampen reward magnitude |
| **Clip** | Cap extreme rewards to prevent instability |
| **Normalize** | Adapt to changing volatility |
| **Sparse** | Reward only at episode end (forces long-term thinking) |

## Wallet Simulation

Each evaluation trades on a virtual account: [wallet simulation](../reference/training-process.md#wallet-simulation).

## Complexity Penalty

Larger neural networks are more computationally expensive and prone to overfitting. A complexity penalty, estimated from FLOPs and memory usage, lowers their fitness to encourage simpler architectures: [formula](../reference/genetic-algorithm.md#fitness-computation-evaluation-utilsts-adr-0025).

## Reproducibility

Seeded pseudo-random number generators ensure reproducible runs:

- Separate seeds for network generation and mutation
- Seeds are deterministic for given parameters
- Enables debugging and comparison of different configurations

---

For implementation details — service structure, training trigger, API — see [Training Process Reference](../reference/training-process.md).
