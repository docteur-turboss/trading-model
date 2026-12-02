# @trading-model/reliability — Resilience Building Blocks

Circuit breaker, circuit state machine, leader election. The collector and the trainer run their job on one instance only, elected through a Kubernetes Lease ([ADR-0057](../adr/0057-collector-handover-through-a-lease.md), [ADR-0058](../adr/0058-trainer-handover-through-a-lease.md)).

## Dependency rule

Depends on `@trading-model/primitives` and `@trading-model/contracts`, plus `axios` (no `common`, no `http`).

## Import paths

| Import path | Role |
|-------------|------|
| `@trading-model/reliability/circuit-state-machine` | `CircuitStateMachine`: closed / open / half-open transitions |
| `@trading-model/reliability/circuit-breaker` | `CircuitBreaker`: wraps a call with a state machine |
| `@trading-model/reliability/leadership` | `Leadership`: runs a job only while holding the lease |
| `@trading-model/reliability/kubernetes-lease` | `KubernetesLease` |

## See also

[address-manager.md](./address-manager.md), [common.md](./common.md#package-map-post-split).
