# Error codes

Every `ErrorCode` value exported by `@trading-model/contracts/errors` (`packages/contracts/src/errors.ts`). The `code` field of an `AppError` holds the value in the first column; it stays in the server logs. A test (`packages/contracts/tests/unit/error-codes-catalog.spec.ts`) fails when a code has no row here.

An HTTP client never receives `code`: the error body is `ErrorResponse` (`packages/runtime-http/src/api-route/api-route.ts`, [ADR-0021](../adr/0021-http-api-schemas-and-generated-openapi.md)), `{"error": "<message>"}` plus an optional `details` (`[{field, message}]`, 400 `Validation failed` of the registry routes) and an optional `reason` (403 refusals: API key scope, mTLS). The message is the `AppError` message or a fixed text; fixed texts include `Internal server error` (any other error, 500), `Invalid request body` (unparsable body, 4xx), `Request body too large` (413), `Validation failed` (400) and `Route not found` (404, gateway).

The HTTP status is the `httpStatus` passed by the code's factory to `makeErrorCode` (`packages/contracts/src/errors.ts`). `500` is the default when a code has no factory or the factory passes none.

| Code | HTTP | Cause | Expected action (caller) |
| ---- | ---- | ----- | ------------------------ |
| `MessageManagerError` | 503 | Bus call failed (journal publish or read, Redis unavailable). | Retry with backoff; check Redis health. |
| `DeadLetterError` | 503 | A message must be dead-lettered at once: payload rejected by the subscriber (`Invalid payload format`). The bus copies it to a dead stream. | Do not retry the message; read it with `audit-dlq list`, fix the cause, then `replay` (runbook-message-bus-outage). |
| `UnavailableError` | 503 | A dependency (MySQL) is unreachable while a bus message is handled. The delivery attempt is given back: no dead-lettering for this cause. | Restore the database; the journal redelivers the message (trimmed after 24 h). |
| `AgentError` | 503 | A trading agent (training or inference) failed, or audit-logger cannot persist an audit event (write queue full, chain lease, database not ready). | Check the logs of the emitting service (trainer or audit-logger); retry. |
| `ConfigurationError` | 500 | Missing or invalid configuration (env var, file). | Fix the configuration (see `docs/deployment/ENV.md`) and restart; retrying does not help. |
| `AppErrorError` | 500 | Default code of `createAppError` when the caller gave none. | Treat as unclassified; read the message and `cause`; give it a specific code if recurring. |
| `HttpClientError` | 500 | Outbound HTTP call returned an error status or failed (`statusCode` carries the remote status). | Act on the remote `statusCode`; 5xx may be retried, 4xx must be fixed. |
| `HttpClientTimeoutError` | 500 | Outbound HTTP call exceeded its timeout. | Retry with backoff; check the remote service's latency. |
