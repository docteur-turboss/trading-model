# audit-logger — Audit Logger

Immutable traceability service for all decisions, transactions, and errors. Subscribes to the training, dlq and `risk.*` topics, persists events to MongoDB, and provides queryable audit trails.

## General Information

| Property         | Value                                                                                               |
| ---------------- | --------------------------------------------------------------------------------------------------- |
| Service name     | `audit-logger`                                                                              |
| Port (host)      | `8450`                                                                                              |
| Port (container) | `3000`                                                                                              |
| Dependencies     | [`package.json`](../../services/audit-logger/package.json), MongoDB                                 |

## REST Endpoints

### Health

**`GET /ping`**

Lightweight health check.

**Response:** `200 OK`

```json
{
  "status": "ok"
}
```

**`GET /health/ready`**

Readiness (SVID not expired, MongoDB ping).

### Audit Events

**`GET /v1/events`**

List and filter audit events, newest first. Parameters and responses are declared in `src/adapters/inbound/http/api-routes.ts` (`AUDIT_API`, ADR-0021) and published in the [OpenAPI](openapi/api-gateway.yaml). Invalid input answers 400 `{ "error": "Validation failed", "details": [...] }`.

**Query Parameters:**

| Parameter       | Type                  | Description                                     |
| --------------- | --------------------- | ----------------------------------------------- |
| `topic`         | string                | Filter by event topic (empty: no filter)        |
| `publisher`     | string                | Filter by publisher service                     |
| `correlationId` | string                | Filter by correlation ID                        |
| `startDate`     | ISO date or date-time | `receivedAt` at or after                        |
| `endDate`       | ISO date or date-time | `receivedAt` at or before (a date: whole UTC day); before `startDate`: 400 |
| `before`        | integer ≥ 1           | Cursor: events with `chainSequence` below it (`nextCursor` of the previous page) |
| `withTotal`     | boolean               | `true` adds `total` (a count, slow on a large trail; default: `false`) |
| `limit`         | integer ≥ 1           | Results per page (default: 100, capped at 1000) |

**Response:** `200 OK`

```json
{
  "docs": [
    {
      "_id": "6720f0aa0000000000000001",
      "receivedAt": "2025-01-15T10:30:00.000Z",
      "ttl": "2026-01-15T10:30:00.000Z",
      "dataHash": "9f2c…",
      "previousHash": "41ab…",
      "chainSequence": 1234,
      "metadata": {
        "topic": "training.model.published",
        "eventType": "training.model.published",
        "publisher": "trader-service",
        "instanceId": "trader-service-1",
        "messageId": "msg-uuid-123",
        "correlationId": "corr-uuid-456"
      },
      "payload": { "modelId": "model-123" }
    }
  ],
  "nextCursor": 1135,
  "limit": 100
}
```

`nextCursor` is `null` on the last page; `total` only appears with `withTotal=true`.

**`GET /v1/events/stats`**

Aggregate audit statistics. `eventsByTopic` and `eventsByPublisher` cover the last 24 h only (`totalEvents` is the whole collection).

**Response:** `200 OK`

```json
{
  "totalEvents": 50000,
  "eventsByTopic": {
    "training.model.published": 15000,
    "dlq.entry.added": 12000
  },
  "eventsByPublisher": {
    "trader-service": 30000
  },
  "dateRange": {
    "earliest": "2025-01-01T00:00:00Z",
    "latest": "2025-01-15T10:30:00Z"
  }
}
```

**`GET /v1/events/:messageId`**

Get a single audit event by its message ID.

**Response:** `200 OK` (the event, same shape as in `docs`) or `404` `{ "error": "Event not found" }`

### Message Ingestion

No HTTP route: the service consumes the bus in process (`BusClient.subscribe`, ADR-0073) and records each message.

Every event is appended to a hash chain (`chainSequence`, `previousHash`, `dataHash`; `chainSequence` and `metadata.messageId` are unique indexes). Messages arrive concurrently: an instance queues them and chains each batch (up to 100) in one ordered `insertMany`. If another replica takes the same sequence first, the batch retries on the new tail (up to 5 attempts). A redelivered message (same `messageId`) is recorded once (`audit_events_stored_total{status="duplicate"}`).

audit-logger consumes the training, dlq and `risk.*` (every `RiskEvent`) topics from startup (not market data: MySQL keeps it, ADR-0027), as consumer group `audit-logger` of the journal.

## Architecture

- **Chain:** the audit events (`audit_events` in MongoDB) are verified as a chain and the verified head is anchored in S3 (ADR-0027).
- **No job scheduler:** the job queue and WebSocket worker protocol it used to carry had no producer and no worker; they were removed by [ADR-0029](../adr/0029-orphan-subsystems-retired-and-reachability-gate.md).

## Environment Variables

See [ENV.md](../deployment/ENV.md) (rows marked `AL` or `All`), notably [MongoDB](../deployment/ENV.md#audit-logger--mongodb), [MongoDB users](../deployment/ENV.md#mongodb-users-adr-0067) and [audit chain](../deployment/ENV.md#audit-logger--audit-chain-adr-0027).
