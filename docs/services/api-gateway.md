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

**`GET /ping`**

Lightweight health check.

**Response:** `200 OK`

```json
{
  "status": "ok"
}
```

### Proxy Routes

**`/v{version}/{serviceName}/{path}`**

Proxies the public routes listed in `PUBLIC_ROUTES` (`services/api-gateway/src/shared/public-routes.ts`, published as `docs/services/openapi/api-gateway.yaml`) to the target internal service, reached at its DNS name (ADR-0072). `PUBLIC_ROUTES` lists each route per major (`/v2/financial-scraper/candles/symbols/:symbol`): a major a service does not serve answers `404`. Any other route answers `404` before resolution: the gateway calls services with its own SVID, so proxying service-to-service routes would lend its identity to every API client. A path that URL normalization would change (`..`, `%2e`, `\`) is refused too.

**Headers:**

| Header          | Required | Description                |
| --------------- | -------- | -------------------------- |
| `x-api-key`     | Yes\*    | API key for authentication |
| `authorization` | No       | Fallback auth header       |

\*All routes except `/ping` require authentication via `x-api-key: <token>` or `Authorization: Bearer <token>` (the `Bearer ` prefix is case-insensitive and also stripped from the configured header). Validated against `AUTH_TOKENS` by SHA-256 digests compared with `timingSafeEqual`; the rate-limit identity is `client:` + 32 hex chars of that digest (one quota per token, no token material in logs).

**Scopes (ADR-0059).** Each key of `AUTH_TOKENS` is `name:scope1+scope2:secret`. `read` opens the `GET` routes except the audit trail (`audit:read`), `risk:admin` engages the risk-execution kill switch and reduces a position (`POST .../admin/reduce`), `risk:rearm` re-arms it. The `dlq:write` scope went with the public `/v1/dlq-service/*` routes (ADR-0073, issue #1241); dead letters are handled by the operator CLI inside the stack. `dlq:write` is an unknown scope: a key declaring it is refused at startup (issue #2620). A key without the scope a route needs gets `403`. The gateway drops any client `x-actor` header and sends `x-actor: <key name>` (never the secret) to the service. A bare secret (old format) is refused at startup.

**Response (success):** Proxied response from target service (status code and body forwarded as-is; of the upstream headers, only `Content-Type`, `Retry-After` and `Cache-Control`).

**Response (errors):**

| Status | Condition            | Body                                                        |
| ------ | -------------------- | ----------------------------------------------------------- |
| `400`  | Invalid route        | `{ "error": "Invalid route format. Expected /v{version}/{serviceName}/**" }` or `{ "error": "Invalid version number" }` |
| `401`  | Missing/invalid auth | `{ "error": "Missing authentication token" }` or `{ "error": "Invalid authentication token" }` |
| `403`  | Key lacks the scope  | `{ "error": "Forbidden", "reason": "API key lacks the <scope> scope" }` |
| `429`  | Rate limited         | `{ "error": "Too many requests", "retryAfter": <seconds> }` |
| `404`  | Not a public route   | `{ "error": "Route not found" }`                            |
| `503`  | Service unavailable  | `{ "error": "Service unavailable" }` (name does not resolve, IP outside `ALLOWED_PROXY_CIDRS` or call failed; cause in the log only) |
| `503`  | Gateway overloaded   | `{ "error": "Gateway overloaded" }` with `Retry-After: 1` (`PROXY_MAX_CONCURRENT`) |
| `503`  | Misconfiguration     | `{ "error": "Service unavailable — server misconfiguration" }` (`ALLOWED_PROXY_CIDRS` empty in production), `{ "error": "Server misconfiguration: no valid tokens configured" }` |
| `502`  | Upstream too large   | `{ "error": "Upstream response too large" }`                |
| `504`  | Upstream timeout     | `{ "error": "Upstream timeout" }` (`PROXY_TIMEOUT_MS`)      |

## Rate Limiting

- **Algorithm:** `express-rate-limit` (fixed window)
- **Default:** 100 requests per 60s window (configurable via `RATE_LIMIT_WINDOW_MS` and `RATE_LIMIT_MAX`)
- **Response:** `429 Too Many Requests` with `retryAfter` in seconds
- **Key:** the authenticated API client (`clientIdentity` from the token), falling back to the remote address. External requests all arrive from the `edge-proxy`, so a per-address limit would put every client in one bucket
- **Failed authentications:** requests without a valid key are limited per client address (the /24 sent by the edge-proxy), with the same window and maximum. A valid key is never counted nor blocked by this limit
- **Per pod:** the store is in memory (no Redis in the gateway), so each pod counts on its own. With the HPA (`minReplicas: 2`, `maxReplicas: 8`, `deploy/k8s/config/api-gateway-autoscaling.yaml`) the effective limit per client is `RATE_LIMIT_MAX` x pods: 200 to 800 requests per 60 s window by default (100 x 2 to 100 x 8), assuming requests spread evenly over the pods.
- **Three layers:** (1) Ingress `limit-rps: 100` (`deploy/k8s/ingress/gateway-ingress.yaml`); (2) edge-proxy `limit_req` per client address, per edge-proxy replica (`deploy/edge-proxy/default.conf`); (3) this limiter, per gateway pod. The gateway limit is a last guard per API client, not an exact quota.
- **Accepted trade-off:** same choice as the other in-process limiters ([ADR-0047](../adr/0047-redis-isolation-per-service.md)). A shared store (Redis) would be justified only if an exact per-client quota becomes a requirement (billing, contractual limit); it needs its own architecture decision.

## Caching

- In-memory GET response cache (status 200 only, never an answer with `Retry-After` or `Cache-Control`)
- Upstream answers capped at `PROXY_MAX_RESPONSE_BYTES`: larger ones are cut and answered 502 (ADR-0054)
- Default TTL: 30s (configurable via `CACHE_TTL_MS`)
- Metric `gateway_response_cache_lookups_total{result="hit"|"miss"}`: one count per cache read of a GET (an expired entry is a miss)

## Architecture

```
Client → edge-proxy (HTTP, /v{major}) → mTLS → API Gateway → auth → rate-limit → DNS name → proxy mTLS → service
```

- **Versioned Routing:** Pattern `/v{major}/{serviceName}/**`, allowed when `PUBLIC_ROUTES` lists it; each service serves its majors itself, an old major is removed one release after its successor (ADR-0072). The path is forwarded with its `/v{major}`
- **Service Resolution:** the canonical service name resolved by the platform DNS to an IP (checked against `ALLOWED_PROXY_CIDRS`), port 3000; no registry, the platform spreads connections over ready pods (keep-alive: per connection). A cached GET needs no lookup; a resolved address is reused for 2 s (a failed lookup is not). A request waits at most 2 s for a lookup, then gets `503`; no second lookup of that name starts while one is pending. The gateway does not read `DNS_NAME_MAP`
- **Proxy:** Forwards HTTPS request via `https.request`, strips sensitive headers (`x-api-key`, `authorization`, `host`, `connection`), injects `x-forwarded-for` (the address given by the edge proxy, else the caller's, anonymized), `x-forwarded-proto`, `x-request-id`
- **Startup order:** needs only its SVID (readiness `svid`)

## Environment Variables

| Variable                | Default                         | Description                  |
| ----------------------- | ------------------------------- | ---------------------------- |
| `PORT`                  | `3000`                          | Service listen port          |
| `RATE_LIMIT_WINDOW_MS`  | `60000`                         | Rate limit window (ms)       |
| `RATE_LIMIT_MAX`        | `100`                           | Max requests per window      |
| `ALLOWED_PROXY_CIDRS`   | private ranges                  | CIDRs the resolved target IP must be in; required non-empty in production ([ENV.md](../deployment/ENV.md)) |
| `CACHE_TTL_MS`          | `30000`                         | In-memory cache TTL (ms)     |
| `AUTH_TOKEN_HEADER`     | `x-api-key`                     | Header name for auth token   |
| `AUTH_TOKENS`           | `''`                            | Comma-separated API keys `name:scope1+scope2:secret` (ADR-0059); required in production (the gateway refuses to start, as with a malformed key) |
| `PROXY_TIMEOUT_MS`      | `10000`                         | Proxy total deadline (ms)  |
| `PROXY_MAX_CONCURRENT`  | `16`                        | Proxied requests in flight; past it 503 `Retry-After` |
| `PROXY_MAX_RESPONSE_BYTES` | `8388608` (8 MiB)          | Largest upstream answer; past it 502 `Upstream response too large` (ADR-0054) |
