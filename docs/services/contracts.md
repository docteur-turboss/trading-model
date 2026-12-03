# @trading-model/contracts — Shared Contracts

Owner of every shared, runtime-free contract: event types, message envelope, service resolver types, signed request, DLQ types, `HTTP_STATUS`, HTTP headers and the `LoggerPort` registry ([ADR-0016](../adr/0016-shared-contracts-ownership.md)).

## Dependency rule

Depends **only on `@trading-model/primitives`**. Never import `runtime-http` or any higher package: `bun run deps:check` fails on it. Keep it free of runtime behaviour beyond constants, the logger registry, the error shape and retry.

## Main exports

Subpath imports (`@trading-model/contracts/<file>`, one per entry of `exports` in `packages/contracts/package.json`). Most used by services:

| Import path | Exports | Purpose |
|-------------|---------|---------|
| `@trading-model/contracts/market-data.types` | market-data types (candles, trades, tickers) | Payloads from scraper to trainer |
| `@trading-model/contracts/http-status` | `HTTP_STATUS`, `HttpStatusCode` | Named status codes, no magic numbers |
| `@trading-model/contracts/logger-registry` | `LoggerPort`, `setLogger`, `getLogger` | Packages log through a port; the service registers the concrete logger |
| `@trading-model/contracts/message-types` | `Message`, `MessageMetadata`, `RoutingType`, `DeliveryType` | Message envelope on the bus |

Also: `errors` (`ErrorCode`, [catalog](../reference/error-codes.md)), `retry`, `signed-request`, `http-headers`, `event-map`, `event-routes`, `training-events`, `risk-events`, `dlq-events`, `order-intent`, `delivery-mode`, `wire/*`.

## Example

```typescript
import { HTTP_STATUS } from "@trading-model/contracts/http-status";
import { getLogger } from "@trading-model/contracts/logger-registry";
```

## See also

[primitives.md](./primitives.md), [ADR-0016](../adr/0016-shared-contracts-ownership.md).
