# Trader-Trainer Architecture

Routes, model artifacts, market data, training loop and environment: [docs/services/trader-trainer.md](../../docs/services/trader-trainer.md). Training pipeline, fitness and walk-forward validation: [Training Pipeline](../../docs/services/trader-trainer.md#training-pipeline). This file holds the module layout and the design decisions.

Candles are read from financial-scraper (ADR-0044); models are exported as versioned artifacts (ADR-0022).

## Termination Conditions

The GA loop stops when **any** of these is met (checked in order):

1. `stagnation >= stagnationPatience`
2. `generation >= maxGenerations`
3. `elapsedMs >= timeBudgetMs`

## Core Modules

- **`domain/agent/`**: the training `TradingAgent` (replay buffer, minibatch Q-learning, weights) extends the agent of [`@trading-model/model-runtime`](../../docs/services/model-runtime.md), which holds the policy, simulated wallet and forward pass.
- **`domain/neural-network/`**: `NeuralNetwork` (`Input → Hidden × N → Output`; stateless `forward` returning every layer's pre-activations and outputs, skip/residual connections applied; `trainFrom` = backprop on a forward pass already made, returns nothing; weights and biases as one flat `Float32Array`), initializers (`initializers.ts`: zeros, random, He, Xavier, LeCun) and backpropagation (`backprop-engine.ts`: plain SGD `θ = θ − lr · ∇θ`, biases included when `useBias`; loss MSE, `RangeError` when output and target lengths differ). The forward pass, activations (`activation.ts`) and normalizers (`normalizers.ts`; `border` is a pass-through kept for published genomes) live in `@trading-model/model-runtime`. `AgentExperienceHandler` pairs a network with its replay pool: `replay` samples a batch (by TD error when prioritized, else uniformly) and moves the played action towards `r + γ · max_a' Q(s', a')`, or `r` on a terminal step.
- **`domain/genetic-algorithm/`**: genome, operators, NSGA-II, adaptive control. `LamarckGenome` (`genome-fitness.ts`, defaults in `factory.ts`) holds the network, RL, mutation, crossover and GA-control genomes plus the trained weights. The network genome sets the hidden layers, normalization, `actionSet` (`FEATURE_ACTION_SPACE_GENE`: 3 to 7 actions, `ACTION_SETS` of model-runtime `agent/action-mapper.ts`; default sell / hold / buy, one Q-value per action, epsilon-greedy) and `inputMask` (`FEATURE_INPUT_MASK_GENE`, ADR-0082: a group switched off is zeroed at the input, whose size does not change; metric `tt_input_group_active`); `FEATURE_TOPOLOGY_GENES` bounds depth and width. Every RL gene (gamma, learning rate, reward shaping, horizon and `decision`, epsilon schedule, replay buffer and PER) is evolved and changes what the agent learns (`dqn-learning.spec.ts`, ADR-0025); switches flip with a 5 % chance per mutation. A generation (`GeneticAlgorithmRunner.runGeneration()`): evaluate, exact O(n²) non-dominated sort with crowding distance, archive update (a candidate enters when no member dominates it, dominated members leave), elitism (`elitismFraction`), tournament selection (k = 3, with replacement), structural crossover (`crossover.ts`, gated by `crossover.probability` 0.7: layer counts blended or from the longer parent, per-layer fields and RL genes uniform) and uniform crossover of the trained weights (`evolution-engine.ts`), structural mutation (neuron counts, connection and bias types, RL genes, layer and neuron add/remove, the mutation genes themselves) and Gaussian weight mutation (`noise.ts`, scaled by the evolved `sigma`, floor 1e-5, rate clamped to [0.001, 0.5]). `adaptGAControl` grows population (up to 80), elitism (up to 0.3) and episodes (up to 30) on stagnation, and shrinks them (down to 8, 0.05 and 10) while fitness improves.

## Key Design Decisions

1. **Lamarckian evolution** — after each evaluation window, trained weights are frozen back into the genome (`trainedWeights`); offspring inherit them (`evaluation-utils.ts`, `lamarckianUpdate`).
2. **Walk-forward validation** — fitness is computed only on held-out data, never on the window the agent learned on (`generation-types.ts`, `WindowSet`; segment rules in the service page).
3. **NSGA-II multi-objective** — **avgPnl** and **sharpe** maximized, **negFlops** (complexity) minimized; a persistent `ParetoArchive` keeps the non-dominated solutions, at most 32 genomes: past that the lowest fitness leaves and only its objective vector stays; a rotating-symbol run (`FEATURE_SHARED_TRUNK`) keeps every genome, without its metrics or PnL curve (`pareto/`).
4. **Self-adaptive GA control** — population size, elitism fraction and episodes per individual (kept within 10–30) are evolved too (`genome-control.ts`, `adaptGAControl`).
5. **Immutable genome** — every genome operation returns a new `deepFreeze`d object.
6. **Sequential evaluation** — genomes are evaluated one by one on the training worker thread; each gets its own `TradingAgent` (`evaluation-pipeline.ts`, `sequentialEval`).
