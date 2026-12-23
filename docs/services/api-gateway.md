# api-gateway — API Gateway

Single external entry point for the system. Routes, authenticates, rate-limits, and proxies all incoming requests to internal services.

## General Information

| Property         | Value                                     |
| ---------------- | ----------------------------------------- |
| Service name     | `api-gateway`                             |
| Port (host)      | `8448`                                    |
| Port (container) | `3000`                                    |
| Dependencies     | [`package.json`](../../services/api-gateway/package.json) |

## REST Endpoints

### Health Check

`GET /ping`: lightweight health check, no authentication.

### Proxy Routes

**`/v{version}/{serviceName}/{path}`**

Proxies the public routes listed in `PUBLIC_ROUTES` (`services/api-gateway/src/shared/public-routes.ts`, in the OpenAPI of `bun run api:write`) to the target internal service, reached at its DNS name (ADR-0072). `PUBLIC_ROUTES` lists each route per major (`/v2/financial-scraper/candles/symbols/:symbol`): a major a service does not serve answers `404`. Any other route answers `404` before resolution: the gateway calls with its own SVID, which must not be lent to API clients. A path that URL normalization would change (`..`, `%2e`, `\`) is refused too.

**Authentication:** all routes except `/ping`, `/health/ready` (probe listener) and `/metrics` require authentication via `x-api-key: <token>` or `Authorization: Bearer <token>` (the `Bearer ` prefix is case-insensitive and also stripped from `x-api-key`). Validated against `AUTH_TOKENS` (compose sets it from `GATEWAY_AUTH_TOKENS` of `.env`) by SHA-256 digests compared with `timingSafeEqual`; the rate-limit identity is `client:` + 32 hex chars of that digest (one quota per token, no token material in logs).

**Scopes (ADR-0059).** Each key of `AUTH_TOKENS` is `name:scope1+scope2:secret`. `read` opens the `GET` routes except the audit trail (`audit:read`), `risk:admin` engages the risk-execution kill switch and reduces a position (`POST .../admin/reduce`), `risk:rearm` re-arms it. `dlq:write` is an unknown scope (ADR-0073): a key declaring it is refused at startup (issue #2620). A key without the scope a route needs gets `403`. The gateway replaces any client `x-actor` with `x-actor: <key name>` (never the secret). A bare secret (old format) is refused at startup.

**Response (success):** Proxied response from target service (status code and body forwarded as-is; of the upstream headers, only `Content-Type`, `Retry-After` and `Cache-Control`).

**Response (errors):**

| Status | Condition            | Body                                                        |
| ------ | -------------------- | ----------------------------------------------------------- |
| `400`  | Invalid route        | `{ "error": "Invalid route format. Expected /v{version}/{serviceName}/**" }` or `{ "error": "Invalid version number" }` |
| `401`  | Missing/invalid auth | `{ "error": "Missing authentication token" }` or `{ "error": "Invalid authentication token" }` |
| `403`  | Key lacks the scope  | `{ "error": "Forbidden", "reason": "API key lacks the <scope> scope" }` |
| `429`  | Rate limited         | `{ "error": "Too many requests", "retryAfter": <seconds> }` |
| `404`  | Not a public route   | `{ "error": "Route not found" }`                            |
| `503`  | Service unavailable  | `{ "error": "Service unavailable" }` (name does not resolve or call failed; cause in the log only) |
| `503`  | Gateway overloaded   | `{ "error": "Gateway overloaded" }` with `Retry-After: 1` (`PROXY_MAX_CONCURRENT`) |
| `503`  | Misconfiguration     | `{ "error": "Server misconfiguration: no valid tokens configured" }` |
| `502`  | Upstream too large   | `{ "error": "Upstream response too large" }`                |
| `504`  | Upstream timeout     | `{ "error": "Upstream timeout" }` (`PROXY_TIMEOUT_MS`)      |

## Rate Limiting

- **Algorithm:** `express-rate-limit` (fixed window)
- **Default:** 100 requests per 60s window (configurable via `RATE_LIMIT_WINDOW_MS` and `RATE_LIMIT_MAX`)
- **Response:** `429 Too Many Requests` with `retryAfter` in seconds
- **Key:** the authenticated API client (`clientIdentity` from the token), falling back to the remote address. External requests all arrive from the `edge-proxy`, so a per-address limit would put every client in one bucket
- **Failed authentications:** requests without a valid key are limited per client address (the /24 sent by the edge-proxy), with the same window and maximum. A valid key is never counted nor blocked by this limit
- **Per pod:** the store is in memory, so each pod counts on its own: the effective limit per client is `RATE_LIMIT_MAX` x pods (HPA 2 to 8).
- **Three layers:** (1) Ingress `limit-rps: 100` (`deploy/k8s/ingress/gateway-ingress.yaml`); (2) edge-proxy `limit_req` per client address, per edge-proxy replica (`deploy/helm/trading-model/files/edge-proxy/default.conf`); (3) this limiter, per gateway pod. The gateway limit is a last guard, not an exact quota.
- **Accepted trade-off:** no shared store, as the other in-process limiters ([ADR-0047](../adr/0047-redis-isolation-per-service.md)); an exact per-client quota would need its own decision.

## Response size

Upstream answers are capped at `PROXY_MAX_RESPONSE_BYTES`: larger ones are cut and answered 502 (ADR-0054). Nothing is cached.

## Architecture

- **Versioned Routing:** Pattern `/v{major}/{serviceName}/**`, allowed when `PUBLIC_ROUTES` lists it; each service serves its majors itself, an old major is removed one release after its successor (ADR-0072). The path is forwarded with its `/v{major}`
- **Service Resolution:** the canonical service name, called on port 3000 through the platform DNS, no registry (ADR-0072); the target must present the SVID of that name
- **Proxy:** Forwards over HTTPS, strips sensitive headers (`x-api-key`, `authorization`, `host`, `connection`, `keep-alive`, `x-real-ip`, `x-actor`), injects `x-forwarded-for` (the address given by the edge proxy, else the caller's, anonymized), `x-forwarded-proto`, `x-request-id`
- **Startup order:** needs only its SVID (readiness `svid`)

## Environment Variables

See [ENV.md](../deployment/ENV.md) (rows marked `GW` or `All`).
