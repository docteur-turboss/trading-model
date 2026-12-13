# Genetic Algorithm Module — Implementation Reference

The GA (`services/trader-trainer/src/domain/genetic-algorithm/`) evolves network architecture and RL hyperparameters together. Selection is NSGA-II; trained weights are written back into the genome before reproduction (Lamarckian inheritance). With `FEATURE_INPUT_MASK_GENE`, each genome carries one flag per input group (candle, sliding window, one per signal metric); a group switched off is zeroed at the network input, whose size does not change (ADR-0082). The metric `tt_input_group_active` shows which groups survive.

---

## Genome Structure

`LamarckGenome` (`genome-fitness.ts`) holds the network, RL, mutation, crossover and GA-control genomes, plus the trained weights. Defaults: `factory.ts`.

### NetworkGenome

| Field           | Type          | Description                                           |
| --------------- | ------------- | ----------------------------------------------------- |
| `inputDim`      | number        | `NETWORK_INPUT_LAYOUT.dim`, plus signal and event inputs if enabled |
| `outputDim`     | number        | One output per action of `actionSet`                  |
| `actionSet`     | ActionSetId   | `FEATURE_ACTION_SPACE_GENE`: 3 to 7 actions, `ACTION_SETS` in `packages/model-runtime/src/agent/action-mapper.ts` (ADR-0076); absent: `sell_hold_buy` |
| `hiddenLayers`  | LayerGenome[] | Variable-length array of hidden layers                |
| `normalization` | string        | Input normalization strategy                          |
| `inputMask`     | boolean[]     | `FEATURE_INPUT_MASK_GENE`: one flag per input group (ADR-0082); absent: all active |

With `FEATURE_TOPOLOGY_GENES` (ADR-0039), depth and layer width evolve within fixed bounds (`genome-network/mutation.ts`).

### RLGenome

Controls Q-learning behavior. Every field is evolved by the GA (mutation and crossover always; switches flip with a 5 % chance per mutation) and every field changes what the agent learns (`dqn-learning.spec.ts`, ADR-0025):

| Sub-module       | Key fields                                                | Purpose                                    |
| ---------------- | --------------------------------------------------------- | ------------------------------------------ |
| (scalars)        | gamma, learningRate                                       | Discount, network learning rate            |
| `rewardShaping`  | clip, scale, normalize, sparse                            | What the agent learns from its wallet PnL  |
| `horizon`        | maxEpisodeLength, nStepReturn, frameSkip, decision        | Training horizon, n-step return, decision period; `decision` (`FEATURE_EVENT_DRIVEN_DECISIONS`): every bar or on price/volume events |
| `discretePolicy` | epsilonStart, epsilonMin, epsilonDecay                    | Epsilon-greedy exploration (training only) |
| `replayBuffer`   | bufferSize, batchSize, prioritized, alphaPER, betaPER, betaAnneal | Experience replay (minibatch, PER)  |

The agent picks among the discrete actions of `actionSet` (sell / hold / buy by default): Q-learning cannot learn a continuous policy, so the genome has no continuous-policy genes.

---

## GA Loop (Generation Cycle)

Each generation follows this sequence in `GeneticAlgorithmRunner.runGeneration()`:

### 1. Evaluation Phase (`evaluateGenomeAllWindows`)

For each genome in the population:

1. **Training pass**: Create a backend, play the training data once; each decision is stored with the wallet PnL it earned until the next decision (n-step return, shaped by the genome) and a minibatch is replayed after each store
2. **Lamarckian update**: Extract trained weights, freeze them into the genome
3. **Validation pass**: Create a fresh backend with Lamarckian weights, evaluate on held-out validation data at a fixed epsilon of 0.05
4. **Scoring**: Compute fitness from the wallet PnL (`TRAINER_FITNESS_TYPE`), apply complexity penalty

Genomes are evaluated one after the other on the training worker thread (`sequentialEval`): the evaluation is CPU-bound, so nothing runs in parallel.

### 2. NSGA-II Sorting

The population is sorted using **non-dominated sorting** with crowding distance:

- **Exact O(n²)** non-dominated sorting at every population size
- Three objectives: avgPnl, sharpe, negFlops

### 3. Pareto Archive Update

The persistent `ParetoArchive` stores the non-dominated solutions discovered across generations. A candidate is accepted if no existing archive member dominates it. Dominated members are evicted; past `MAX_ARCHIVE_MEMBERS` (`pareto/archive.ts`) the lowest fitness leaves.

### 4. Elitism

The top `elitismFraction * populationSize` individuals (by Pareto rank + crowding distance) survive directly to the next generation.

### 5. Parent Selection

Parents are selected by **tournament**: pick k=3 random individuals (with replacement), return the fittest.

### 6. Crossover

Two types of crossover applied sequentially:

**Structural crossover** (`crossover.ts`): Mixes network topology and RL hyperparameters:

- Hidden layer counts: blend or inherit from longer parent
- Per-layer: neuron count, activation, connection and bias types (uniform)
- RL params: uniform, each value comes from either parent with probability 0.5

**Weight-level crossover** (`evolution-engine.ts`): Uniform crossover of trained weight arrays from both parents.

### 7. Mutation

**Structural mutation** (`mutation.ts`): Perturbs:

- Neuron counts per layer (Gaussian noise rounded to integer)
- Connection types, bias types
- RL hyperparameters (gamma, learningRate, epsilon\*)
- Layer add/remove, neuron add/remove
- Mutation parameters themselves (sigma, rate)

**Weight-level mutation** (`evolution-engine.ts`): Gaussian perturbation of trained weights.

Mutation noise is Gaussian (`noise.ts`), scaled by `mutation.rates.sigma`, which evolves with the genome (floor 1e-5; rate clamped to [0.001, 0.5]). `crossover.probability` (0.7) gates the structural crossover.

### 8. Adaptive Control

`adaptGAControl` grows population (up to 80), elitism (up to 0.3) and episodes (up to 30) on stagnation, and shrinks them (down to 8, 0.05, 10) while fitness improves.

### 9. Termination Check

Loop exits when any condition is met (checked each generation):

- `stagnationPatience` exceeded
- `maxGenerations` reached
- `timeBudgetMs` exhausted

---

## Fitness Computation (`evaluation-utils.ts`, ADR-0025)

Fitness reads the **wallet PnL** of the validation pass, never the shaped reward. `computeFitness(type, pnl)` takes the final PnL of each episode and the PnL change of every validation bar (the curve). The type is the run setting `TRAINER_FITNESS_TYPE` (default `total_pnl`), copied into every genome's `gaControl.fitnessType` and never mutated.

| Type        | Formula (on)                                  | When to use                |
| ----------- | --------------------------------------------- | -------------------------- |
| `total_pnl` | `mean(episode PnL)`                           | Simple profit maximization |
| `sharpe`    | `mean / std` (bar curve)                      | Risk-adjusted returns      |
| `sortino`   | `mean / downside deviation` (bar curve)       | Downside-risk focus        |
| `calmar`    | `mean / max drawdown` (bar curve)             | Drawdown-averse            |
| `composite` | `0.4·mean + 0.3·sharpe + 0.3·sortino` (curve) | Balanced                   |

Ratios are `mean / max(denominator, 0.1 x |mean|)` (0 when the mean is 0): continuous, and a constant, loss-free or drawdown-free series scores 10, the order of a good realistic ratio (0.5 to 3). The floor is relative, so realistic series of any scale keep `mean / denominator` (issue #536). `composite` squashes each term with `tanh` so PnL units and dimensionless ratios weigh comparably.

**Final fitness** applies a complexity penalty: `adjusted = fitness - |fitness| * 0.15 * complexity_penalty` (lower whatever the sign). A failed evaluation scores `-1e9`.

The scalar fitness drives parent selection, stagnation and the published genome: the Pareto-front member with the highest fitness (`ParetoArchive.best()`). NSGA-II keeps ranking on the objectives `avgPnl` (mean episode PnL), `sharpe` (bar curve) and `negFlops`.
