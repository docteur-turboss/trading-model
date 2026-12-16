# ADR-0060: Database Client Traffic in the Cluster: TLS Required on MySQL and Redis (Was Accepted Residual Risk)

**Status:** Accepted
**Date:** 2026-11
**Related:** [ADR-0011](./0011-spiffe-workload-identity.md) (SPIFFE without a mesh: covers service-to-service only), [ADR-0047](./0047-redis-isolation-per-service.md) (Redis ACL passwords), [ADR-0031](./0031-point-in-time-recovery-hourly-archives.md), [ADR-0040](./0040-locked-resumable-migrations-and-expand-contract.md), [ADR-0051](./0051-mysql-retention-cronjob.md), [ADR-0056](./0056-infrastructure-metrics-exporters.md)

## Context

Database clients authenticate with passwords, and mTLS with SPIFFE SVIDs ([ADR-0011](./0011-spiffe-workload-identity.md)) covers service-to-service HTTP traffic only.

## Decision

1. **Kubernetes: TLS required on MySQL and Redis** (#767, #930), server certificates issued by cert-manager (internal CA, clients verify the host name, because SVIDs carry URI SANs, not DNS).
2. **Docker Compose** stays in clear text; it is a development stack.

## Alternatives considered

- Home-made CA without cert-manager.
- Service mesh: contrary to ADR-0011.

## Consequences

- MySQL (#767, done): server certificate from cert-manager, one client certificate per user, `require_secure_transport=ON`; connections without TLS or without the client certificate are refused (`verify_mysql_tls`). See `docs/deployment/MYSQL_TLS.md` and the amendments of ADR-0011, 0031, 0040, 0051, 0056.
- Redis (#930, #2529): TLS only, clear port closed (`docs/deployment/REDIS_TLS.md`).
- With MySQL and Redis in TLS only, no database credentials or data cross the pod network in clear text.
