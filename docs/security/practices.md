# Security Standards

This project interacts with financial markets: a security flaw can lead to financial loss.

## mTLS (Mutual TLS)

All services communicate via **HTTPS with mTLS** enabled. Each service authenticates with its own SPIFFE identity (ADR-0011) and verifies the peer's SVID.

### Workload Identity (SPIRE)

mTLS identities are issued by **SPIRE**: `spiffe-helper` sidecars fetch each
service's SVID and write it to `/run/spire/svid` (`svid.pem`, `svid_key.pem`,
`bundle.pem`), consumed via `TLS_*_PATH`. No manual certificate generation is
required.

Each SVID carries a SPIFFE URI SAN (`spiffe://trading-model.local/ns/<namespace>/sa/<service>`) — one identity per workload (every service and the `edge-proxy`, plus `prometheus` and `blackbox-exporter`, for monitoring):

- `api-gateway`
- `audit-logger`
- `decision-consumer`
- `edge-proxy`
- `financial-scraper`
- `model-evaluator`
- `risk-execution`
- `trader-trainer`

## Environment Variable Validation (Zod)

Every environment variable is validated with Zod at startup; the service fails fast on a missing or invalid one.

## Secrets

| Rule                         | Application                             |
| ---------------------------- | --------------------------------------- |
| **Never commit secrets**     | .env, _.key, _.pem in .gitignore        |
| **.env files excluded**      | `.env`, `.env.local`, `.env.*.local`    |
| **GitHub Secrets** for CI/CD | `GITHUB_TOKEN` (no PAT) for GHCR        |
| **Sensitive variables**      | API keys, certificates, tokens, DB URLs |

Docker Compose overrides, with example values: [`.env.example`](../../.env.example). The gateway API keys are `GATEWAY_AUTH_TOKENS` there (`AUTH_TOKENS` inside the api-gateway container).

The gateway accepts the token as `x-api-key: <token>` or `Authorization: Bearer <token>`. Tokens are compared as SHA-256 digests with `timingSafeEqual`; the client identity (rate-limit key) is derived from the digest, never from the raw token. Key format and the other variables: [ENV.md](../deployment/ENV.md).

## Dependencies

[Quality Gates](../standards/quality-gates.md#dependencies).

## Reporting a Vulnerability

The reporting procedure (private email channel, acknowledgement delay, disclosure policy) is in [SECURITY.md](../../SECURITY.md#reporting-a-vulnerability).

### High Priority Vulnerability Categories

- Remote code execution (RCE)
- Authentication or authorization bypass
- mTLS misconfiguration or certificate validation issues
- Order execution manipulation
- Risk limit bypass
- Model poisoning or training data manipulation
- Central monitor compromise
- Secret leakage (API keys, certificates, credentials)
- Supply chain vulnerabilities

### DO NOT

- Open a public issue for a security vulnerability
- Commit keys, tokens, certificates, or passwords
- Disable mTLS validation in development
- Use weak cryptographic algorithms
