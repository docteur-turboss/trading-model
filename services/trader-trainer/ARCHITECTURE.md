# Trader-Trainer Architecture

Routes, model artifacts, market data, training loop and environment: [docs/services/trader-trainer.md](../../docs/services/trader-trainer.md). GA, network and training pipeline: [docs/reference/](../../docs/reference/). This file holds the module layout and the design decisions.

## System Architecture

```
┌─────────────────────────────────────────────────────────┐
│                   Trader-Trainer Service                │
├─────────────────────────────────────────────────────────┤
│  ┌──────────────────────────────────────────────────┐  │
│  │          Genetic Algorithm Runner (GA)            │  │
│  │  - Population management                          │  │
│  │  - Selection, Mutation, Crossover                │  │
│  │  - Adaptive control & termination                │  │
│  └──────────────────────────────────────────────────┘  │
│              ↕                           ↕               │
│  ┌──────────────────────┐    ┌──────────────────────┐  │
│  │   Trading Agent      │    │   Neural Network     │  │
│  │  - Wallet mgmt       │    │  - Forward/Backward  │  │
│  │  - Action mapping    │    │  - Weight updates    │  │
│  │  - Reward calc       │    │  - Batch processing  │  │
│  └──────────────────────┘    └──────────────────────┘  │
│         ↕                               ↕                │
│  ┌──────────────────────┐    ┌──────────────────────┐  │
│  │  Wallet Manager      │    │   State Manager      │  │
│  │  - Buy/Sell trades   │    │  - Epsilon decay     │  │
│  │  - PnL tracking      │    │  - RL hyperparams    │  │
│  │  - Metrics calc      │    │  - Policy storage    │  │
│  └──────────────────────┘    └──────────────────────┘  │
└─────────────────────────────────────────────────────────┘
      ↑ candles read from financial-scraper (ADR-0044)
      ↓ versioned model export (ADR-0022)
```

## Termination Conditions

The GA loop stops when **any** of these is met (checked in order):

1. `bestFitness >= rewardThreshold`
2. `stagnation >= stagnationPatience`
3. `generation >= maxGenerations`
4. `elapsedMs >= timeBudgetMs`

## Core Modules

- **`domain/agent/`**: the training `TradingAgent` (replay buffer, minibatch Q-learning, weights) extends the agent of [`@trading-model/model-runtime`](../../docs/services/model-runtime.md), which holds the policy, simulated wallet and forward pass.
- **`domain/neural-network/`**: [Neural Network — Reference](../../docs/reference/neural-network.md).
- **`domain/genetic-algorithm/`**: [Genetic Algorithm — Reference](../../docs/reference/genetic-algorithm.md) (genome, operators, NSGA-II, fitness ADR-0025, adaptive control).

## Key Design Decisions

1. **Lamarckian evolution** — after each evaluation window, trained weights are frozen back into the genome (`trainedWeights`); offspring inherit them (`ga-runner.ts`, `lamarckianUpdate`).
2. **Walk-forward validation** — fitness is computed only on held-out data, never on the window the agent learned on (`ga-runner.ts`, `WindowSet`; segment rules in the service page).
3. **NSGA-II multi-objective** — **avgPnl** and **sharpe** maximized, **negFlops** (complexity) minimized; a persistent `ParetoArchive` keeps the non-dominated solutions, at most 32 genomes: past that the lowest fitness leaves and only its objective vector stays; a rotating-symbol run (`FEATURE_SHARED_TRUNK`) keeps every genome, without its metrics or PnL curve (`pareto/`).
4. **Self-adaptive GA control** — population size, elitism fraction and episodes per individual (kept within 10–30) are evolved too (`genome-control.ts`, `adaptGAControl`).
5. **Immutable genome** — every genome operation returns a new `deepFreeze`d object.
6. **Sequential evaluation** — genomes are evaluated one by one on the training worker thread; each gets its own `TradingAgent` (`ga-runner.ts`, `sequentialEval`).
