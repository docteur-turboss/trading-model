# @trading-model/persistence — Redis and MongoDB Plumbing

Connection managers, client factories and readiness checks for Redis and MongoDB. Redis HA (Sentinel) is resolved here from the environment.

## Dependency rule

Depends on `common`, `primitives`, `contracts` plus `ioredis`, `mongodb` and `zod`. Nothing above it (`http`, `validation`, …) may be imported.

## Import paths

| Import path | Role |
|-------------|------|
| `@trading-model/persistence/redis-env` | `redisConnectionFromEnv`: connection from `REDIS_SENTINELS` or `REDIS_URL` |
| `@trading-model/persistence/redis-config` | Redis connection configuration types |
| `@trading-model/persistence/redis-connection-manager` | `createRedisClient` |
| `@trading-model/persistence/redis-client-builder` | Error logging and disconnect helpers |
| `@trading-model/persistence/redis-readiness` | `redisReadinessCheck` |
| `@trading-model/persistence/mongo-connection-manager` | `MongoConnectionManager`: client lifecycle |
| `@trading-model/persistence/mongo-utils` | Pool options and `mongoAuthFromEnv` |

## Example

```typescript
import { redisConnectionFromEnv } from "@trading-model/persistence/redis-env";
```

## See also

[AGENTS.md](../../AGENTS.md) "Databases & migrations", [common.md](./common.md).
