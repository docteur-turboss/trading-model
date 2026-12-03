# @trading-model/persistence — Redis and MongoDB Plumbing

Connection managers, client factories and readiness checks for Redis and MongoDB. Redis HA (Sentinel) is resolved here from the environment.

## Dependency rule

Depends on `common`, `primitives`, `contracts` plus `ioredis`, `mongodb` and `zod`. Nothing above it (`runtime-http`, …) may be imported.

## Main exports

| Import path | Exports | Purpose |
|-------------|---------|---------|
| `@trading-model/persistence/redis-env` | `redisConnectionFromEnv`, `parseRedisNodes`, `RedisEnv` | Builds the connection from `REDIS_SENTINELS` or `REDIS_URL` |
| `@trading-model/persistence/redis-connection-manager` | `createRedisClient`, `RedisConnectionConfig` | Redis client creation |
| `@trading-model/persistence/mongo-connection-manager` | `MongoConnectionManager`, `MongoConnectionConfig` | MongoDB client lifecycle |
| `@trading-model/persistence/mongo-utils` | `mongoAuthFromEnv` | Mongo pool options and authentication |

## Example

```typescript
import { redisConnectionFromEnv } from "@trading-model/persistence/redis-env";
```

## See also

[AGENTS.md](../../AGENTS.md) "Databases & migrations", [common.md](./common.md).
