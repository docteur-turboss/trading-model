# audit-logger — Audit Logger

Immutable traceability service for all decisions, transactions, and errors. Subscribes to the training, dlq and `risk.*` topics, persists events to MySQL, and provides queryable audit trails.

## General Information

| Property         | Value                                                                                               |
| ---------------- | --------------------------------------------------------------------------------------------------- |
| Service name     | `audit-logger`                                                                              |
| Port (host)      | `8450`                                                                                              |
| Port (container) | `3000`                                                                                              |
| Dependencies     | [`package.json`](../../services/audit-logger/package.json), MySQL                                   |

## REST Endpoints

### Health

`GET /ping` is the lightweight health check; `GET /health/ready` is the readiness (SVID not expired, MySQL answers).

### Audit Events

**`GET /v1/events`**

List and filter audit events, newest first. Parameters and responses: `AUDIT_API` in `src/adapters/inbound/http/api-routes.ts` (ADR-0021), published in the [OpenAPI](openapi/api-gateway.yaml). Invalid input answers 400 `{ "error": "Validation failed", "details": [...] }`.

**Query Parameters:**

| Parameter       | Type                  | Description                                     |
| --------------- | --------------------- | ----------------------------------------------- |
| `topic`         | string                | Filter by event topic (empty: no filter)        |
| `publisher`     | string                | Filter by publisher service                     |
| `correlationId` | string                | Filter by correlation ID                        |
| `startDate`     | ISO date or date-time | `receivedAt` (emitter's `emittedAt`) at or after                        |
| `endDate`       | ISO date or date-time | `receivedAt` at or before (a date: whole UTC day); before `startDate`: 400 |
| `before`        | integer ≥ 1           | Cursor: events with `chainSequence` below it (`nextCursor` of the previous page) |
| `withTotal`     | boolean               | `true` adds `total` (a count, slow on a large trail; default: `false`) |
| `limit`         | integer ≥ 1           | Results per page (default: 100, capped at 1000) |

`nextCursor` is `null` on the last page; `total` only appears with `withTotal=true`.

**`GET /v1/events/stats`**

Aggregate audit statistics. `eventsByTopic` and `eventsByPublisher` cover the last 24 h only (`totalEvents` is a live count of the whole collection, so the breakdown sums can differ from it).

**`GET /v1/events/:messageId`**

Get a single audit event by its message ID.

**Response:** `200 OK` (the event, same shape as in `docs`) or `404` `{ "error": "Event not found" }`

### Message Ingestion

No HTTP route: the service consumes the bus in process (`BusClient.subscribe`, ADR-0073) and records each message.

Every event is appended to a hash chain in MySQL `audit_events` (`chain_sequence` primary key, `previous_hash`, `data_hash`; `message_id` unique). An instance takes the MySQL lock `audit_chain_head`, chains a batch of queued messages (up to 100) and inserts it in one statement: one writer at a time on the head ([ADR-0050](../adr/0050-audit-chain-single-writer-lease.md)). `expires_at` is set from `AUDIT_RETENTION_DAYS`; the `db-retention` CronJob deletes expired rows. A redelivered message (same `messageId`) is recorded once (`audit_events_stored_total{status="duplicate"}`).

audit-logger consumes the training, dlq and `risk.*` (every `RiskEvent`) topics from startup (not market data: MySQL keeps it, ADR-0027), as consumer group `audit-logger` of the journal.

## Architecture

- **Chain:** the audit events (`audit_events` in MySQL) are verified as a chain and the verified head is anchored in S3 (ADR-0027).

## Environment Variables

See [ENV.md](../deployment/ENV.md) (rows marked `AL` or `All`), notably [MySQL](../deployment/ENV.md#audit-logger--mysql) and [audit chain](../deployment/ENV.md#audit-logger--audit-chain-adr-0027).
