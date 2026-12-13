# Runbook: Authentication Failures and ACL Denials

**Severity:** L3 (warning)
Commands below use `NS=trading-model-staging`.

## ApiAuthFailuresHigh

Fires when `sum by (job) (rate(gw_auth_failures_total[5m]))` stays above
0.1/s (6 per minute) for 5 minutes. A legitimate client with a good key produces none.

1. Find the source in the `edge-proxy` access log (JSON, one line per request):
   `kubectl logs deploy/edge-proxy -c edge-proxy -n "$NS" | grep '"status":401'`
   gives `remote_addr` (truncated to /24 or /48), `uri` and `correlationId`.
   The gateway logs neither the caller nor the reason of a refusal.
2. Known client with a stale key: give it the current key (`AUTH_TOKENS`;
   `GATEWAY_AUTH_TOKENS` in compose `.env`).
3. Unknown source: block it at the edge (`edge-proxy` / network policy) and
   rotate `AUTH_TOKENS` if a key may have leaked.

## MtlsAclDenials

Fires on any increase of `http_mtls_denials_total`; the `job` label is the service that refused.
Label `reason`: `non_tls`, `unauthorized_handshake`, `no_client_certificate`, `identity_unresolved`, `unauthenticated`, `caller_unresolved`, `caller_not_allowed`, `no_policy`
(`packages/runtime-http/src/mtls-metrics.ts`).

1. Read the denial in Prometheus:
   `sum by (job, reason) (increase(http_mtls_denials_total[15m])) > 0`.
   Service logs name neither the caller nor the reason (only a `Client error`
   line with path and status).
2. `caller_not_allowed` / `no_policy` after a deploy: the ACL
   (`packages/runtime-http/src/acl-config.ts`) lacks the new caller
   or route; fix it in code.
3. Certificate reasons: check SVID rotation (`runbook-certificate-expiry`).
4. Caller unknown and not expected: a probe from inside the cluster; treat as
   a security incident.
