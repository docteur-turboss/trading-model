# Neural Network Module — Implementation Reference

## Architecture

Forward pass, activations, normalizers, serialization and types live in `packages/model-runtime/src/neural-network/` ([model-runtime](../services/model-runtime.md)); the network class, initializers and backpropagation in `services/trader-trainer/src/domain/neural-network/`.

### `NeuralNetwork` (`neural-network.ts`)

`Input → Hidden Layer × N → Output`, configured by `NeuralNetworkConfig`. `forward` is stateless and returns a `ForwardContext` (pre-activations and outputs of every layer, skip/residual connections applied); `backprop` is the chain rule then plain SGD; `train(input, target)` is one forward + backprop, returning the loss before the step. `getWeights()` / `setWeights(buffer)`: flat `Float32Array` of weights and biases.

### `AgentExperienceHandler` (`domain/neural-network/agent-experience-handler.ts`)

Pairs a `NeuralNetwork` (`agent.nn`) with its experience replay pool (`agent.experience`):

- `experience.remember(transition)`: stores a `{input, output, reward, nextState, done, action}` transition
- `experience.replay(nn, batchSize, discount)`: samples `batchSize` transitions (by TD error when prioritized, uniformly otherwise) and trains on each, moving the played action towards:

```
target[a] = r + γ · max_a' Q(s', a')   (non-terminal)
target[a] = r                            (terminal)
```

### `TradingAgent` (`agent/trading-agent.ts`)

Orchestrates NeuralNetwork + Wallet + epsilon schedule for the training loop. `step(features, price)` sets the wallet price, computes the previous decision's reward ([Reward Calculation](training-process.md#reward-calculation)), runs the network on `[features..., exposure]` (`agent-state.ts`), picks an action epsilon-greedy, trades it and decays epsilon; `remember` / `replay` feed and train the replay buffer.

**Action mapping**: one Q-value per action of the genome's `actionSet`, in the order of `ACTION_SETS` (`packages/model-runtime/src/agent/action-mapper.ts`; default `0=sell, 1=hold, 2=buy`); a random action with probability epsilon, the argmax otherwise.

### Activation Functions (`activation.ts`)

| Function      | Range         | Use case                |
| ------------- | ------------- | ----------------------- |
| **ReLU**      | [0, ∞)        | Hidden layers (default) |
| **Sigmoid**   | (0, 1)        | Binary output           |
| **Tanh**      | (-1, 1)       | Zero-centered hidden    |
| **GELU**      | ≈(-0.5, ∞)    | Transformer-style       |
| **ELU**       | (-α, ∞)       | Smooth ReLU alternative |
| **Mish**      | ≈(-0.3, ∞)    | Self-regularized        |
| **LeakyReLU** | (-∞, ∞)       | Avoids dead neurons     |
| **Linear**    | (-∞, ∞)       | Identity (Q-value output) |

### Optimizer and loss (`backprop-engine.ts`)

Plain SGD: `θ = θ - lr · ∇θ`, on the weights and, when `useBias`, on the biases.

Loss: mean squared error `mean((t - o)²)`, gradient `2 (o - t) / n`; output and target lengths must match (`RangeError` otherwise).

### Weight Initializers (`initializers.ts`)

| Initializer | Distribution              | When to use              |
| ----------- | ------------------------- | ------------------------ |
| **Zeros**   | 0                         | Biases only              |
| **Random**  | `U(-1, 1)`                | Simple networks          |
| **He**      | `N(0, √(2/fanIn))`        | ReLU activations         |
| **Xavier**  | `U(±√(6/(fanIn+fanOut)))` | Tanh/Sigmoid activations |
| **LeCun**   | `N(0, √(1/fanIn))`        | LeCun-style              |

### Normalization Strategies (`normalizers.ts`)

| Strategy                      | Method                                        |
| ----------------------------- | --------------------------------------------- |
| **none**                      | Pass-through                                  |
| **min-max**                   | `(x - min) / (max - min)`                     |
| **z-score**                   | `(x - mean) / std`                            |
| **robust-scaling**            | `(x - median) / IQR`                          |
| **logarithmic-normalization** | `sign(x) · log(1 + abs(x))`                   |
| **decimal-scaling**           | `x / 10^k`, `k = ceil(log10(max abs(x) + 1))` |
| **border**                    | Pass-through, as `none` (published genomes)   |
