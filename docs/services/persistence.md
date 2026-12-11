# @trading-model/persistence — Redis and MySQL Plumbing

Redis client factory and readiness check, and the MySQL connection settings read from the environment.

## Dependency rule

Depends on `primitives`, `contracts` plus `ioredis` and `zod`. Nothing above it (`runtime-http`, …) may be imported.

## Main exports

| Import path | Exports | Purpose |
|-------------|---------|---------|
| `@trading-model/persistence/redis-env` | `redisConnectionFromEnv`, `RedisEnv` | Builds the connection from `REDIS_URL` |
| `@trading-model/persistence/redis-connection-manager` | `createRedisClient` | Redis client creation |
| `@trading-model/persistence/mysql-env` | `createDbConfigFromEnv` | MySQL connection settings from the `DB_*` variables |

## See also

[AGENTS.md](../../AGENTS.md) "Databases & migrations".
