# @trading-model/reliability — Resilience Building Blocks

Circuit breaker and circuit state machine (used by the HTTP client), Kubernetes Lease and leader election (singletons: [ADR-0057](../adr/0057-collector-handover-through-a-lease.md), [ADR-0058](../adr/0058-trainer-handover-through-a-lease.md)).

## Dependency rule

Depends on `@trading-model/primitives`, `@trading-model/contracts` and `axios` (Lease API) only (no `common`, no `runtime-http`).

## Main exports

| Import path | Exports | Purpose |
|-------------|---------|---------|
| `@trading-model/reliability/circuit-state-machine` | `CircuitStateMachine`, `CircuitBreakerConfig`, `DEFAULT_CIRCUIT_CONFIG` | Closed / open / half-open transitions (the one services import) |
| `@trading-model/reliability/circuit-breaker` | `CircuitBreaker` | Wraps a call with a state machine |
| `@trading-model/reliability/leadership` | `Leadership`, `SOLE_INSTANCE_LEASE` | Runs a job only while this pod holds the lease |
| `@trading-model/reliability/kubernetes-lease` | `KubernetesLease`, `kubernetesLeaseApi` | `LeaderLeasePort` on a Kubernetes `Lease` |

## Example

```typescript
import {
  CircuitStateMachine,
  DEFAULT_CIRCUIT_CONFIG,
} from "@trading-model/reliability/circuit-state-machine";
```

## See also

[address-manager.md](./address-manager.md), [runtime-http.md](./runtime-http.md).
