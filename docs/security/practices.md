# Security Standards

This project interacts with financial markets: a security flaw can lead to financial loss.

## mTLS (Mutual TLS)

All services communicate via **HTTPS with mTLS** enabled. Each service authenticates with its own SPIFFE identity (ADR-0011) and verifies the peer's SVID.

### Workload Identity

mTLS identities are issued by **cert-manager** through its CSI driver (K8s) or by
the `certs` job (compose), as files in `/var/run/secrets/spiffe.io` (`tls.crt`,
`tls.key`, `ca.crt`), consumed via `TLS_*_PATH`. No manual certificate generation
is required. On K8s the SVID comes from the pod spec, which only the deploy
identity writes (the staging kubeconfig). `@trading-model/runtime-http/mtls-auth.ts` reads the caller from
the verified URI SAN; a request without a valid SVID is rejected at the TLS
handshake, in all environments.

Each SVID carries a SPIFFE URI SAN (`spiffe://trading-model.local/ns/<namespace>/sa/<service>`) and the DNS SAN `<service>` — one identity per workload (every service and the `edge-proxy`, plus `prometheus` and `blackbox-exporter`, for monitoring).

## Environment Variable Validation (Zod)

Every environment variable is validated with Zod at startup; the service fails fast on a missing or invalid one.

## Secrets

| Rule                         | Application                             |
| ---------------------------- | --------------------------------------- |
| **Never commit secrets**     | `.env`, `*.key`, `*.pem` in .gitignore  |
| **.env files excluded**      | `.env`, `.env.local`, `.env.*.local`    |
| **GitHub Secrets** for CI/CD | `GITHUB_TOKEN` (no PAT) for GHCR        |
| **Sensitive variables**      | API keys, certificates, tokens, DB URLs |

Docker Compose overrides, with example values: [`.env.example`](../../.env.example). The gateway API keys are `GATEWAY_AUTH_TOKENS` there (`AUTH_TOKENS` inside the api-gateway container).

Token handling: [api-gateway.md](../services/api-gateway.md#proxy-routes); key format and the other variables: [ENV.md](../deployment/ENV.md).

## Dependencies

`bun audit --audit-level=high` runs in the CI `security` job; Dependabot opens update PRs, reviewed first. No dependency with a known vulnerability ships. Updates use the commit scope `deps`.

## Reporting a Vulnerability

The reporting procedure (private email channel, acknowledgement delay, disclosure policy) is in [SECURITY.md](../../SECURITY.md#reporting-a-vulnerability).

### High Priority Vulnerability Categories

- Remote code execution (RCE)
- Authentication or authorization bypass
- mTLS misconfiguration or certificate validation issues
- Order execution manipulation
- Risk limit bypass
- Model poisoning or training data manipulation
- Secret leakage (API keys, certificates, credentials)
- Supply chain vulnerabilities

### DO NOT

- Open a public issue for a security vulnerability
- Commit keys, tokens, certificates, or passwords
- Disable mTLS validation in development
- Use weak cryptographic algorithms
