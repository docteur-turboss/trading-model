# Neural Network Module — Implementation Reference

## Architecture

Forward pass, activations, normalizers, serialization and types live in `packages/model-runtime/src/neural-network/` ([model-runtime](../services/model-runtime.md)); the network class, initializers and backpropagation in `services/trader-trainer/src/domain/neural-network/`.

### `NeuralNetwork` (`neural-network.ts`)

The core network class. Structure: `Input → Hidden Layer × N → Output`.

Configuration: `NeuralNetworkConfig` in the same module.

#### Forward Pass (`forward`)

Stateless computation returning a `ForwardContext` containing all intermediate values:

1. **Normalize** input vector
2. For each layer:
   - Compute pre-activations: `z = W @ input + b`
   - Apply activation: `output = activation(z)`
   - Apply connection strategy (skip/residual if configured)
3. Return output + layerZValues + layerOutputs

#### Backward Pass (`backprop`)

Standard chain rule, then plain SGD.

#### Training

`train(input, target)`: single-sample forward + backprop, returns the loss before the step.

#### Weight Serialization

- `getWeights()` → Flat `Float32Array` of all weights + biases
- `setWeights(buffer)` → Load from flat array

---

### `AgentExperienceHandler` (`domain/neural-network/agent-experience-handler.ts`)

Pairs a `NeuralNetwork` (`agent.nn`) with its experience replay pool (`agent.experience`):

- `experience.remember(transition)`: stores a `{input, output, reward, nextState, done, action}` transition
- `experience.replay(nn, batchSize, discount)`: samples `batchSize` transitions (by TD error when prioritized, uniformly otherwise) and trains on each, moving the played action towards:

```
target[a] = r + γ · max_a' Q(s', a')   (non-terminal)
target[a] = r                            (terminal)
```

---

### `TradingAgent` (`agent/trading-agent.ts`)

Orchestrates NeuralNetwork + Wallet + StateManager for the training loop:

```
step(features, price):
  1. wallet.setPrice(price)
  2. reward = PnL now - PnL just before the previous decision's trade
     # the previous decision's reward: its trading cost + the price move it was exposed to
  3. state = [features..., exposure]       # market features + agent state (agent-state.ts)
     output = nn.forward(state)
  4. action = epsilon-greedy over output     # 0=sell, 1=hold, 2=buy
  5. wallet.buy/sell(amount)
  6. state.decayEpsilon()
  7. return { state, action, actionIndex, reward, metrics }

remember(transition)          # replay buffer
replay(batchSize, discount)   # minibatch Q-learning update (PER weights when prioritized)
```

**Action mapping**: one Q-value per action, `0=sell, 1=hold, 2=buy`; a random action with probability epsilon, the argmax otherwise.

---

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

---

### Optimizer (`backprop-engine.ts`)

Plain SGD: `θ = θ - lr · ∇θ`, on the weights and, when `useBias`, on the biases.

---

### Loss (`backprop-engine.ts`)

Mean squared error: `mean((t - o)²)`, gradient `2 (o - t) / n`. Output and target lengths must match (`RangeError` otherwise).

---

### Weight Initializers (`initializers.ts`)

| Initializer | Distribution              | When to use              |
| ----------- | ------------------------- | ------------------------ |
| **Zeros**   | 0                         | Biases only              |
| **Random**  | `U(-1, 1)`                | Simple networks          |
| **He**      | `N(0, √(2/fanIn))`        | ReLU activations         |
| **Xavier**  | `U(±√(6/(fanIn+fanOut)))` | Tanh/Sigmoid activations |
| **LeCun**   | `N(0, √(1/fanIn))`        | LeCun-style              |

---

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
