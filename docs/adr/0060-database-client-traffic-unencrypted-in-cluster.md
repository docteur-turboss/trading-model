# ADR-0060: Database Client Traffic in the Cluster: TLS Required on MySQL, MongoDB, Redis and Sentinel (Was Accepted Residual Risk)

**Status:** Accepted
**Date:** 2026-11
**Related:** [ADR-0011](./0011-spiffe-spire-workload-identity.md) (SPIRE without a mesh: covers service-to-service only), [ADR-0047](./0047-redis-isolation-per-service.md) (Redis ACL passwords), [ADR-0031](./0031-point-in-time-recovery-hourly-archives.md), [ADR-0040](./0040-locked-resumable-migrations-and-expand-contract.md), [ADR-0051](./0051-mysql-retention-cronjob.md), [ADR-0056](./0056-infrastructure-metrics-exporters.md)
**Verified by:** `bun run compliance:check`, `bun run adr:check`

## Context

Database client traffic and passwords travelled in clear text on the pod network while three policies claimed TLS everywhere (issue #735). The owner chose to fix the policies now and implement TLS afterwards.

## Decision

1. **Now (option B).** The three policies state exactly what is encrypted. mTLS with SPIRE SVIDs covers service-to-service HTTP traffic only. Client traffic to MySQL, MongoDB, Redis and Sentinel is plain TCP inside the cluster. Protection is NetworkPolicy isolation (see issue #747 for the current gaps), per-service credentials and LUKS2 on the data disks. The **residual risk is accepted in writing**: a compromised pod in the namespace, or a node, can read database credentials and data on the wire. The data are market data and platform events, not personal data (DPIA). *Amended (2026-12): TLS is required on the three databases and Sentinel since 2026-12-02 (#767, #769, #930, #2529), so this residual risk is closed in Kubernetes; see Consequences.*
2. **Later (option A), cert-manager.** TLS required on the three databases and Sentinel, server certificates issued by cert-manager (internal CA, clients verify the host name, because SVIDs carry URI SANs, not DNS), clients authenticated by SVID with the SPIRE CA in the server truststore. Expand/contract (ADR-0040): one release accepting TLS and clear text, then `require`. Tracked in #767 (cert-manager and MySQL), #768 closed without a merge, replaced by #930 (Redis and Sentinel), #769 (MongoDB, together with #669). Each of those issues updates this ADR and the policy lines when `require` is active.
3. **Docker Compose** stays in clear text; it is a development stack.

## Alternatives considered

- Option A at once: 5 to 8 days in one PR across databases, backup, migrations and CI.
- Home-made CA without cert-manager.
- Service mesh: contrary to ADR-0011.

## Consequences

- No document claims database TLS while it does not exist; `bun run compliance:check` fails if a policy cites TLS for a database again.
- MySQL (#767, done): server certificate from cert-manager, one client certificate per user, `require_secure_transport=ON`; connections without TLS or without the client certificate are refused (`verify_mysql_tls`). See `docs/deployment/MYSQL_TLS.md` and the amendments of ADR-0011, 0031, 0040, 0051, 0056.
- MongoDB (#769, expand step in 3.1.0, contract step in 3.2): `requireTLS` (3.1.0 ran `preferTLS`) with cert-manager server certificates, services verify the host name (`docs/deployment/MONGO_TLS.md`); clear text is refused.
- Redis and Sentinel (#930, #2529): `REDIS_TLS_MODE=required` since release N+1, clear ports closed (`docs/deployment/REDIS_TLS.md`).
- With `required` (Redis, Sentinel, #2529) and MongoDB `requireTLS`, no database credentials or data cross the pod network in clear text.
