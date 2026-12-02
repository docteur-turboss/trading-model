# @trading-model/contracts — Shared Contracts

Owner of every shared, runtime-free contract: event types, message envelope, signed request, DLQ types, `HTTP_STATUS`, HTTP headers and the `LoggerPort` registry ([ADR-0016](../adr/0016-shared-contracts-ownership.md)).

## Dependency rule

Its only internal dependency is **`@trading-model/primitives`** (plus `zod`). Never import `common`, `http` or any higher package: `bun run deps:check` fails on it. Keep it free of runtime behaviour beyond constants and the logger registry.

## Import paths

| Import path | Role |
|-------------|------|
| `@trading-model/contracts/market-data.types` | Candle, trade and ticker payloads |
| `@trading-model/contracts/candlestick-query` | Market data query parameters |
| `@trading-model/contracts/message-types` | Message envelope on the bus |
| `@trading-model/contracts/delivery-mode` | `DeliveryMode` |
| `@trading-model/contracts/event-map` | Event to payload types |
| `@trading-model/contracts/event-routes` | Expected publisher and subscribers of each event |
| `@trading-model/contracts/audit-events` | Audit events |
| `@trading-model/contracts/training-events` | Training events |
| `@trading-model/contracts/risk-events` | Risk events |
| `@trading-model/contracts/dlq-events` | Dead letter events |
| `@trading-model/contracts/order-intent` | Trading intent and order |
| `@trading-model/contracts/signed-request` | Signed request types |
| `@trading-model/contracts/http-status` | `HTTP_STATUS`: no magic numbers |
| `@trading-model/contracts/http-headers` | Header names |
| `@trading-model/contracts/logger-registry` | `LoggerPort`, `setLogger`, `getLogger` |
| `@trading-model/contracts/wire/signals` | Signal schema |
| `@trading-model/contracts/wire/brand` | Brand helper |
| `@trading-model/contracts/wire/primitives` | Wire type guards |
| `@trading-model/contracts/wire/service-resolver.types` | Resolved endpoint |

## Example

```typescript
import { HTTP_STATUS } from "@trading-model/contracts/http-status";
import { getLogger } from "@trading-model/contracts/logger-registry";
```

## See also

[common.md](./common.md#package-map-post-split), [primitives.md](./primitives.md), [ADR-0016](../adr/0016-shared-contracts-ownership.md).
