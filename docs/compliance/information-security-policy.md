# Information Security Policy

> **Version:** 1.0  
> **Effective:** 2026-06  
> **Owner:** Maintainer (single role)  
> **Review:** Annual  
> **Framework alignment:** ISO/IEC 27001:2022, NIST CSF

## 1. Policy Statement

The trading-model platform processes machine-generated financial market data and holds personal data only for external callers (truncated IP) and operators (register activities 6 and 8), and for third parties in DVF rows and document titles (activity 1). IP addresses are transiently read for access control and anonymized before logging; log context fields are sanitized of sensitive keys before persistence. This policy sets the controls protecting the confidentiality, integrity and availability of all platform assets.

**Scope:** All services and shared packages, infrastructure (Docker, Kubernetes, databases), CI/CD pipelines, and supporting observability stack.

## 2. Information Security Objectives

| Objective | Metric | Target |
|---|---|---|
| Prevent unauthorised access to platform services | mTLS authentication coverage | 100% of service-to-service HTTP communication (database clients excluded, ADR-0060) |
| Ensure data integrity in transit and at rest | Encryption coverage | 100% of service-to-service HTTP in transit (TLS 1.3) and of backups; data disks: planned on the production host (ADR-0098); database client traffic: §5.1 |
| Maintain service availability | Uptime per service | ≥ 99% over 30 days (production target, [SLO](../operations/slo.md)) |
| Detect and respond to security incidents | Time to detect (TTD) | ≤ 15 minutes |
| Ensure secure software development lifecycle | Critical/high vulnerabilities in production | 0 |
| Maintain immutable audit trail | Audit event capture rate | 100% of inter-service messages |

## 3. Organisation of Information Security

### 3.1 Roles & Responsibilities

| Role | Responsibility |
|---|---|
| **Maintainer (single role)** | Policy ownership, risk assessment, incident coordination, infrastructure security, certificate lifecycle, access management, secure coding, dependency management, vulnerability remediation |

### 3.2 Segregation of Duties

- SVID issuance (cert-manager) is separate from SVID consumption (CSI volume of each pod)
- Audit logging (audit-logger) is separate from message routing (the bus library)
- Deployment secrets are SOPS files encrypted per environment; the age keys stay in GitHub environment secrets and the password manager, not exposed to developers

## 4. Asset Management

### 4.1 Asset Classification

| Classification | Definition | Examples |
|---|---|---|
| **Critical** | Compromise would severely impact platform operations | SPIFFE CA key, database credentials, API keys (`AUTH_TOKENS`) |
| **High** | Compromise would impact service availability or data integrity | SVIDs / trust bundle, Redis bus journal and dead streams, audit trail (MySQL) |
| **Medium** | Compromise would cause limited operational impact | Market data (candles, tickers), training checkpoints, risk-execution state, model evaluations |
| **Low** | Compromise has negligible impact | Public documentation, TypeDoc output, example configurations |

### 4.2 Asset Inventory

All platform assets are documented in:
- `docker-compose.yml` — container definitions
- `deploy/` — Kubernetes manifests
- `docs/deployment/ENV.md` — environment variables and secrets
- `docs/services/` — service API documentation

## 5. Access Control

### 5.1 Network Access Control

All service-to-service HTTP requires mutual TLS 1.3 with SPIFFE SVIDs and passes a caller ACL (ADR-0011). Layers, ACL, privileged and database access: [Access Control Policy](access-control-policy.md). Database transport (MySQL and Redis require TLS): [databases.md](../architecture/databases.md).

### 5.2 Authentication Methods

| Method | Used For | Implementation |
|---|---|---|
| mTLS (SPIFFE SVIDs) | Service-to-service | cert-manager CSI driver |
| API keys | External admin access | `AUTH_TOKENS` env var in `api-gateway` |

## 6. Cryptography

### 6.1 Encryption Standards

| Use Case | Algorithm | Key Length | Standard |
|---|---|---|---|
| Transport security (service-to-service HTTP; not database clients) | TLS 1.3 (mTLS) | EC P-256 / RSA 2048+ (SVIDs) | NIST SP 800-52 Rev. 2 |
| SVID signing | EC P-256 (SPIFFE CA) | 256-bit (EC) | NIST SP 800-186 |
| Secure random generation | CSPRNG | — | NIST SP 800-90A |

### 6.2 Key Management

| Key Type | Storage | Rotation | Access |
|---|---|---|---|
| SPIFFE CA key | Secret `spiffe-ca` | Automated (cert-manager, 5 years) | cert-manager only |
| SVIDs | In-memory + `/var/run/secrets/spiffe.io` (CSI volume) | Auto-renewal (1h) | The pod |
| Database credentials | SOPS files (age) | Manual rotation via `scripts/rotate-secrets.sh` | Service accounts via RBAC |

## 7. Physical & Environmental Security

Production runs on a home host: physical security is the operator's. Disk encryption is planned there (LUKS2 + Tang, which never runs on the host it unlocks, ADR-0098); staging disks are not encrypted. The platform ensures:

- No sensitive data written to persistent host volumes
- Database data encrypted at rest: LUKS2 data disks planned on the production host (ADR-0098), age-encrypted backups ([Encryption at Rest](../deployment/ENCRYPTION_AT_REST.md))
- Secrets stored in git only encrypted with SOPS (age); the deploy workflow decrypts them into K8s Secrets, mounted as files or injected as environment variables

## 8. Operations Security

### 8.1 Logging & Monitoring

| Component | Tool | Retention |
|---|---|---|
| Structured application logs | stdout → Promtail → Loki | 31 days (`744h`) |
| Audit events | MySQL (audit-logger) | 1827 days (5 years) |
| Service metrics | Prometheus → Grafana | 30 days |
| Distributed traces | OpenTelemetry → Jaeger | 72 hours |

### 8.2 Log Redaction

All logs pass through two layers of sensitive data redaction before persistence:

1. **Sensitive-key patterns** — 11 patterns (token, password, IP keys, etc.) redacted in logged objects and in context objects before the audit write
2. **PEM sanitizer** — Strips PEM blocks (certificates, private keys) from log output

Implementation: `@trading-model/runtime-http/sensitive-data-sanitizer.ts`

## 9. Communications Security

Docker Compose networks (`backend-net`, internal `data-net`) and K8s Network Policies; no service mesh. mTLS and ACL: §5.1. External traffic enters only through edge-proxy (host port 8449).

## 10. Software Development Security

### 10.1 Secure Development Lifecycle

| Phase | Controls |
|---|---|
| **Design** | Architecture Decision Records (ADRs), threat modelling |
| **Implementation** | Biome linting, TypeScript strict mode, no `any` types |
| **Testing** | Unit tests (80% coverage threshold across all workspaces), contract tests, E2E tests |
| **Review** | PR review required, commitlint enforces semantic commits |
| **Audit** | `bun audit --audit-level=high` and gitleaks in the CI `security` job, Dependabot weekly dependency updates |
| **Deployment** | Multi-stage Docker builds |

## 11. Incident Response

See [Incident Response Policy](incident-response-policy.md) for detailed procedures.

## 12. Business Continuity

See [Business Continuity Policy](business-continuity-policy.md) for detailed BCP/DR procedures.

## 13. Compliance

[Compliance Framework](compliance-framework.md).

## 14. Policy Review & Enforcement

- This policy is reviewed annually or after any significant security incident
- Compliance is enforced through CI/CD gates (pre-push hooks, automated security scanning)
- Violations are documented and remediated via the incident response process
