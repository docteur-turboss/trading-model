# ADR-0011: SPIFFE/SPIRE Workload Identity for Inter-Service Authentication

**Status:** Accepted
**Date:** 2026-09
**Supersedes:** ADR-0005 (deleted) (issuance & identity model), ADR-0009 (deleted) (custom certificate format)
**Amended by:** [ADR-0091](./0091-plain-http-probe-listener.md) (plain-HTTP probe port 3001, `/ping` and `/health/ready` only)
**Verified by:** `tests/e2e/security.e2e.spec.ts`, `tests/k8s/run-kind.sh`

## Context

The in-house `certificate-authority` of ADR-0005 issued non-X.509 certificates, signed CSRs without checking the caller's identity, and was not what services authenticated with: every container mounted one shared self-signed bundle. SPIFFE/SPIRE gives short-lived X.509 SVIDs with a `spiffe://` URI SAN, issued after **workload attestation** from the platform rather than a self-reported `serviceId`.

## Decision

Replace the in-house CA and the shared static certificate bundle with a **SPIRE** deployment (SPIFFE) as the single source of workload identity, and consume SVIDs **as files** via a `spiffe-helper` sidecar.

### Identity scheme

- Trust domain: `spiffe://trading-model.local`
- SVID SPIFFE ID shape: `spiffe://trading-model.local/ns/<namespace>/sa/<service>` where `<service>` is the **canonical service name** and the last path segment.
- The canonical service name list in `packages/common/src/config/workload-identity.ts` becomes the single source of truth for service identities (K8s SA names, SPIFFE entries, ACL, discovery registration), superseding the diverging `ServiceInstanceName` / `KnownService` / compose `SERVICE_NAME` vocabularies (migration keeps a temporary alias map).

### SVID consumption

- Each workload runs a `spiffe-helper` sidecar that reads the SPIRE Agent Workload API (Unix socket) and writes `svid.pem`, `svid_key.pem`, and the trust bundle to a shared volume.
- Server-side TLS already hot-reloads certificate files (`packages/server-utils/src/infrastructure/tls-watcher.ts`) → no change for inbound TLS.
- Outbound clients must (a) reload key/cert/bundle on rotation and (b) disable Node's default hostname verification (`checkServerIdentity`) because SVIDs carry only a `spiffe://` URI SAN; trust comes from the SPIFFE trust bundle, and the peer's expected SPIFFE ID is enforced at the application layer.

### Target environments

- **Kubernetes (staging/production):** SPIRE Server (HA, MySQL datastore using the platform's existing MySQL) *Amended by [ADR-0065](./0065-spire-datastore-sqlite-and-4h-svid-ttl.md): one replica, SQLite datastore on its own volume, SVID TTL 4 h* + SPIRE Agent DaemonSet with the `k8s_psat` workload attestor. Registration entries map each Deployment's service account to its SPIFFE ID.
- **Docker Compose (dev/CI):** single SPIRE Server + SPIRE Agent using the `docker` workload attestor (selectors on compose service labels), same SPIFFE ID scheme. CI fallback: join-token attestation when a privileged Docker socket is unavailable.

### Decommissioning

- `services/certificate-authority`, `packages/certificate-client`, the custom certificate/CSR format in `packages/certificate-utils`, the CA HTTP/WSS API, CRL/revocation endpoints, and `ca.*` events are **removed**.
- Revocation is handled by SPIRE entry/agent lifecycle (SVID rotation) instead of CRL.
- `./certs`, `scripts/generate-certs.sh`, the `ca-keys` volume, `trading-model-tls` / `trading-model-ca-keys` secrets, nginx `proxy_ssl_verify off`, and the CA backup/rotation jobs are removed or repointed at the SPIRE datastore.

## Alternatives Considered

| Alternative                    | Reason for Rejection                                                            |
| ------------------------------ | ------------------------------------------------------------------------------- |
| Keep & fix in-house CA         | No workload attestation; identity is self-reported; custom (non-X.509) format   |
| Vault PKI                      | No workload attestation; operational complexity; would still need custom wiring |
| cert-manager / istio          | K8s-only, no SPIFFE identity; heavier mesh than needed                           |
| Native Workload API client in Node | Larger dependency/maintenance surface than a file-writing `spiffe-helper`   |
| Static per-service certs       | No automated rotation, no attestation, no short-lived SVIDs                     |

## Consequences

- New operational dependency (SPIRE Server/Agent) on both K8s and Compose.
- Docker Compose attestation requires the Docker API (CI caveat, join-token fallback). Amendment (issue #846): the agent and promtail no longer mount `/var/run/docker.sock`; `docker-socket-proxy` (digest-pinned nginx + njs, `deploy/docker-socket-proxy/`, issue #2409; `wollomatic/socket-proxy` until then, issue #1623) is its only holder, read-only, GET allow-list `/_ping`, `/version`, `/containers/json`, `/networks`, `/containers/{id}/json`, `/containers/{id}/logs` only (`archive`, `export`, POST: 403), on the internal network `docker-api-net`. Only the containers of the compose project (label `com.docker.compose.project`) are listed, inspected or have their logs read (403 otherwise), and inspect never returns `Config.Env`: the attestor only needs the `docker:label` selectors, so a compromised agent or promtail no longer reads another project's secrets or logs on a shared Docker host. The agent reaches it with `docker_socket_path = "tcp://docker-socket-proxy:2375"`.

### Mitigations

- File-based SVID consumption reuses the existing TLS watcher → minimal per-service code change.
- `checkServerIdentity` override is centralized in the shared outbound TLS configuration.
- Phased rollout: identity primitives → SVID file reload → SPIRE infra → decommission CA → enforce ACL.

## Amendment 2026-11 (issue #767): MySQL client TLS

See [ADR-0060](./0060-database-client-traffic-unencrypted-in-cluster.md) (MySQL part done).

MySQL client traffic is encrypted with a server certificate issued by cert-manager from an internal CA (`deploy/k8s/infra/mysql-tls.yaml`), not with SVIDs: an SVID carries a SPIFFE URI SAN and no DNS name, while MySQL clients verify the host name. The SPIRE trust bundle is not added to the MySQL truststore. cert-manager is a cluster prerequisite. Rotation: `docs/deployment/MYSQL_TLS.md`.

Clients authenticate with a **cert-manager client certificate per MySQL user** (owner decision of 2026-11-09, issue #767), bound by `REQUIRE ISSUER / SUBJECT`, and not with their SVID: MySQL maps a certificate to a user only through its subject DN, never through the URI SAN of an SVID, so SVIDs cannot identify MySQL clients. `require_secure_transport=ON` is active (plain TCP refused).
