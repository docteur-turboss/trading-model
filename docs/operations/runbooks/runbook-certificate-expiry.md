# Runbook: SVID / TLS Certificate Expiry

**Alert:** `CertificateExpiry`  
**Severity:** L1 (critical)

## Detection

- Prometheus alert: `CertificateExpiry` fires when an SVID is near expiry
- mTLS handshake failures between services
- Logs show "certificate expired" or "x509: certificate has expired"
- `spiffe-helper` sidecars fail to renew against the Workload API

## Automated Renewal

SPIRE manages SVID lifecycle automatically (ADR-0011):

- `spire-server` issues short-lived X.509-SVIDs (`default_x509_svid_ttl = "4h"`,
  ADR-0065); the SPIRE agent rotates them at half-life (2 h left).
  `CertificateExpiry` fires below 90 min left: rotation has been stalled for
  over 30 minutes. A stopped SPIRE server leaves about 2 h before the first SVID
  expires ([runbook-database-failover, SPIRE server](runbook-database-failover.md#spire-server)).
- `spiffe-helper` sidecars re-fetch SVIDs and rewrite `svid.pem`,
  `svid_key.pem`, `bundle.pem` in the shared volume.
- Servers and outbound clients re-check the files every 5 s and reload them
  when one changed (`packages/runtime-http/src/http-tls-loader.ts`).

## SpireSvidSigningFailing

The server is ready but CA key signing or SVID issuance calls fail. About 2 h
remain before the first SVID expires.

```bash
kubectl logs -n trading-model deployment/spire-server -c spire-server --since=30m | grep -iE 'level=(error|warn)'
```

In Prometheus, the `status` label of `spire_server_server_key_manager_sign_data`
(CA keys on the `spire-server-data` volume) and of
`spire_server_rpc_svid_v1_svid_batch_new_x509_svid` (agent requests: datastore,
rate limit, authorization) names the gRPC error. A signing error on a single
entry of a batch leaves the RPC `OK`. The key manager series only counts CA keys
loaded at server start, not keys generated since (CA rotation): check the logs.

## Manual Renewal

### If automatic renewal failed:

```bash
# 1. Check SPIRE Server and Agent are healthy
kubectl rollout status -n trading-model deployment/spire-server --timeout=60s
kubectl get pods -n trading-model-node -l app.kubernetes.io/component=spire-agent

# 2. Check the SVID the workload currently presents (no openssl CLI in service images)
kubectl exec -n trading-model deployment/audit-logger -c audit-logger -- \
  node -e 'console.log(new (require("crypto").X509Certificate)(require("fs").readFileSync("/run/spire/svid/svid.pem")).validTo)'

# 3. Force SVID re-fetch by restarting the spiffe-helper sidecar (or the pod)
kubectl rollout restart -n trading-model deployment/audit-logger
kubectl rollout status -n trading-model deployment/audit-logger

# 4. Verify the renewed SVID
kubectl exec -n trading-model deployment/audit-logger -c audit-logger -- \
  node -e 'console.log(new (require("crypto").X509Certificate)(require("fs").readFileSync("/run/spire/svid/svid.pem")).validTo)'
```

### Full trust bundle renewal (SPIRE root CA):

```bash
# SPIRE Server manages its own CA (ca_manager). To rotate the X.509 authority by hand:
# 1. Show the active, prepared and old authorities
kubectl exec -n trading-model deployment/spire-server -c spire-server -- \
  /opt/spire/bin/spire-server localauthority x509 show -socketPath /run/spire/server-sockets/api.sock

# 2. Prepare a new authority (new key, its CA certificate added to the bundle); note its authority ID
kubectl exec -n trading-model deployment/spire-server -c spire-server -- \
  /opt/spire/bin/spire-server localauthority x509 prepare -socketPath /run/spire/server-sockets/api.sock

# 3. Once agents and helpers have the new bundle (bundle.pem rewritten), activate it
kubectl exec -n trading-model deployment/spire-server -c spire-server -- \
  /opt/spire/bin/spire-server localauthority x509 activate -authorityID <ID> -socketPath /run/spire/server-sockets/api.sock
```

After a key compromise, `localauthority x509 taint` then `revoke` the old
authority (same flags) once every SVID it signed has been renewed.

## SPIRE Certificate Management

- SVID TTL: 4 hours (`default_x509_svid_ttl`), renewed by the agent at half-life.
- CA TTL: 168h (`ca_ttl`), managed by SPIRE's `ca_manager`.
- Trust bundle is served to all agents through the Workload API.