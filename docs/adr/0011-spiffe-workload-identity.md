# ADR-0011: SPIFFE Workload Identity Issued by the cert-manager CSI Driver

**Status:** Accepted
**Date:** 2026-09 (issuer: 2026-12)
**Supersedes:** ADR-0005 (deleted) (issuance & identity model), ADR-0009 (deleted) (custom certificate format)
**Amended by:** [ADR-0091](./0091-plain-http-probe-listener.md) (plain-HTTP probe port 3001, `/ping` and `/health/ready` only)
**Verified by:** `tests/e2e/security.e2e.spec.ts`, `tests/k8s/run-kind.sh` (`verify_svid_rotation`)

## Context

Services authenticate each other by mutual TLS. Each needs a short-lived X.509 certificate that names it, rotated without a restart, and the callers' identity must come from the platform, not from the service itself.

## Decision

Every workload holds an X.509 SVID: URI SAN `spiffe://trading-model.local/ns/<namespace>/sa/<service>` (trust domain `trading-model.local`, `<service>` the canonical service name, last path segment) and DNS SAN `<service>`. It reads the files `/var/run/secrets/spiffe.io/tls.crt`, `tls.key` and `ca.crt` (`TLS_CERT_PATH`, `TLS_KEY_PATH`, `TLS_CA_PATH`).

- **Checks:** `packages/runtime-http` maps the peer URI SAN to a service name (`spiffe.ts`, `mtls-auth.ts`) and applies the caller ACLs; an outbound client checks that the server's URI SAN names the expected service. nginx (edge-proxy), Prometheus and blackbox-exporter verify the DNS SAN.
- **Rotation:** runtime-http re-reads the files when they change (checked every 5 s); nginx reads the certificate on each handshake and reloads when `ca.crt` changes.
- **Kubernetes:** the cert-manager CSI driver (chart `cert-manager-csi-driver`, `deploy/k8s/csi-driver/values.yaml`, applied by `deploy.yml` with `release.sh cluster-prereqs`) mounts an inline `csi.cert-manager.io` volume in each pod (`tm.spiffe` of the chart, the Prometheus and blackbox values). The certificate comes from the CA Issuer `spiffe-ca` of the namespace (`deploy/k8s/infra/spiffe-ca.yaml`, CA 5 years), approved by cert-manager's default approver, lifetime `spiffeDuration` (1 h), renewed 20 min before expiry. The identity is a free value of the pod spec and no approver binds it to the requester, so an admission policy does (`deploy/k8s/admission/policy.yaml`, `ValidatingAdmissionPolicy` on the namespaces labelled `pod-security.kubernetes.io/enforce: restricted`, for every account, issue #4699): (1) only the deploy account `trading-model-deployer` (the identity of `KUBECONFIG_STAGING` and of the kind CI, impersonated by the admin certificate) and the `kube-system` controllers create or update a workload; (2) the `uri-sans` and `dns-names` of a `csi.cert-manager.io` volume name the pod's `serviceAccountName`; (3) no pod references the Secret `spiffe-ca` (volume, projected volume, `env`, `envFrom`); (4) only the CSI driver and cert-manager create a `Certificate` or `CertificateRequest` for the Issuer `spiffe-ca`. The Prometheus Operator, which could create StatefulSets and read Secrets, was removed. Residual: whoever holds the admin credentials can stop impersonating the deploy account or edit the policy.
- **Compose:** the one-shot `certs` service (`deploy/compose/certs.sh`) creates a dev CA in the `spiffe-ca` volume (never committed) and a 90-day certificate per workload in its `svid-<x>` volume, mounted read-only by that service only; it reissues one with less than 7 days left or signed by another CA.

The planned cert-manager csi-driver-spiffe was not used: its certificates carry only the URI SAN, which nginx and Prometheus cannot verify, as they check a DNS name.

## Alternatives Considered

| Alternative | Reason for Rejection |
| --- | --- |
| SPIRE (server, agents, CSI driver, spiffe-helper sidecars) | Two more stateful components, a datastore and CA keys to back up, for one cluster and one namespace |
| csi-driver-spiffe | URI SAN only: nginx and Prometheus cannot check the server name |
| Static per-service certificates | No automatic rotation |
| Service mesh (Linkerd, Istio) | Refused by the owner; heavier than needed |

## Consequences

- cert-manager and its CSI driver are cluster prerequisites; a pod whose certificate cannot be issued does not start (CSI mount error).
- The SPIFFE CA is not backed up: if its Secret is lost, cert-manager creates a new CA and every pod gets a certificate from it at its next renewal; restart the pods so that every `ca.crt` holds the new CA.
- Compose needs no Docker API for identity; `docker-socket-proxy` only serves alloy.

## Amendment 2026-11 (issue #767): MySQL client TLS

See [ADR-0060](./0060-database-client-traffic-unencrypted-in-cluster.md) (MySQL part done).

MySQL client traffic is encrypted with a server certificate issued by cert-manager from an internal CA (`deploy/k8s/infra/mysql-tls.yaml`), not with SVIDs: the SPIFFE CA serves the services, not the databases, and is not added to the MySQL truststore. cert-manager is a cluster prerequisite. Rotation: `docs/deployment/MYSQL_TLS.md`.

Clients authenticate with a **cert-manager client certificate per MySQL user** (owner decision of 2026-11-09, issue #767), bound by `REQUIRE ISSUER / SUBJECT`, and not with their SVID: MySQL maps a certificate to a user only through its subject DN, never through the URI SAN of an SVID, so SVIDs cannot identify MySQL clients. `require_secure_transport=ON` is active (plain TCP refused).
