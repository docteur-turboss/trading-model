# @trading-model/messaging-client — Message Bus

Message bus library: publish to and consume from the Redis Streams journal, in process (ADR-0073).

## Overview

Topic-based publish/consume over the Redis Streams journal (one stream per topic, one consumer group per service, dead streams). The payload schemas of `@trading-model/contracts` check each payload when it is consumed (publishing does not check it). No broker service sits in between.

## Bus library (`src/bus/`)

`busJournalFromEnv(env)` (`@trading-model/messaging-client/create-bus-client`) returns a `RedisMessageJournal` and throws without Redis settings (`REDIS_URL` and the other `REDIS_*`: [ENV.md](../deployment/ENV.md)). `createServiceBusClient` passes it to `BusClient`. Keys keep the prefix `trading-model:message-manager`.

| Module (`src/bus/`) | Role |
| ---------------------------------------------- | ---- |
| `publisher` — `publishToBus` | `XADD` into the topic stream; rejects when Redis refuses the write or when `delivery.requireSubscriber` is set and nobody subscribes |
| `dead-streams` — `DeadStreams` | Entries over the delivery limit (10 attempts), or rejected with a `DeadLetterError` are copied to `trading-model:message-manager:dead:<topic>`, entries older than 7 days trimmed on each new dead letter (`DEAD_LETTER_RETENTION_MS`) |

Dead letters are read, replayed and deleted with the `audit-dlq` CLI of audit-logger (`dlq-cli.js <operator> list|replay|delete`), see [runbook-message-bus-outage](../operations/runbooks/runbook-message-bus-outage.md). Replicas of a service share the group: one of them gets each entry, never both.

## Main Class

- **Import**: `@trading-model/messaging-client`
- **Default export**: class `BusClient`

```ts
import BusClient from '@trading-model/messaging-client';
```

### Constructor

`new BusClient({ journal, instanceId, serviceName })`, with `journal` from `busJournalFromEnv(env)`.

> Prefer `createServiceBusClient(env)` (`@trading-model/messaging-client/create-bus-client`), which reads `INSTANCE_ID`, `SERVICE_NAME` (`BusEnvSchema`) and the Redis settings from the service env.

### Public Methods

| Method                          | Description                                                                                          |
| ------------------------------- | ---------------------------------------------------------------------------------------------------- |
| `subscribe(topics, handle)`     | Consumes the topics in this process; each message is schema-checked, deduplicated by `messageId`, then passed to `handle`. A throw retries, then dead-letters |
| `stop()`          | Stops the consumer loops                                                                             |
| `publish(topic, payload, options?)` | Publishes as this service with an `XADD`; resolves once the entry is durable. `options`: `messageId`, `correlationId`, `causationId`, `requireSubscriber` |

## Payload schemas

`EVENT_VALIDATORS` (`src/messages/schemas/message-payload.schema.ts`) gathers the validators of the training, dlq, risk and decision events, defined in `@trading-model/contracts` (`training-events`, `dlq-events`, `risk-events`, `decision-events`). `MESSAGE_PAYLOAD_SCHEMA` applies them to each consumed message; a refused payload is dead-lettered.

## Message envelope

`Message` and `MessageMetadata`: [`message-types`](../../packages/contracts/src/message-types.ts). The client sets `traceparent`, the W3C trace context of the publish (ADR-0073).
