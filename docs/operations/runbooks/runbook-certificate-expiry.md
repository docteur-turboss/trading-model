# Runbook: SVID / TLS Certificate Expiry

**Alert:** `CertificateExpiry`  
**Severity:** L1 (critical)

Symptoms: mTLS handshake failures, "certificate has expired" in the logs, a pod
stuck in `ContainerCreating` on a CSI mount error.

## Automated Renewal

Each pod's SVID comes from the cert-manager CSI driver (volume
`csi.cert-manager.io`, Issuer `spiffe-ca` of the namespace, ADR-0011). It lives
1 h and is renewed 20 min before expiry. `CertificateExpiry` fires below 15 min
left: the driver has not renewed it. Services re-read `tls.crt`, `tls.key` and
`ca.crt` within 5 s.

## Diagnosis

```bash
# 1. The certificate a workload presents (no openssl CLI in service images)
kubectl exec -n trading-model deployment/audit-logger -c audit-logger -- \
  node -e 'console.log(new (require("crypto").X509Certificate)(require("fs").readFileSync("/var/run/secrets/spiffe.io/tls.crt")).validTo)'

# 2. Requests of the driver: Approved and Ready, or the reason they are not
kubectl get certificaterequests -n trading-model --sort-by=.metadata.creationTimestamp | tail
kubectl get issuer spiffe-ca certificate spiffe-ca -n trading-model   # CA Issuer and its CA READY

# 3. Mount errors of a pod that does not start
kubectl describe pod -n trading-model <pod> | grep -A5 -i 'MountVolume'

# 4. Logs of cert-manager and of the CSI driver on the pod's node
kubectl logs -n cert-manager deployment/cert-manager --since=30m | grep -iE 'error|spiffe-ca'
kubectl logs -n cert-manager daemonset/cert-manager-csi-driver -c cert-manager-csi-driver --since=30m
```

Fix the cause the logs name (cert-manager down, CA Secret `spiffe-ca` missing,
driver not running on the node), then restart the workload: its volume is
issued again at mount.

## Lost or Replaced CA

The SPIFFE CA is not backed up. If the Secret `spiffe-ca` is lost, cert-manager
creates a new CA; restart every Deployment so that each pod holds a certificate
and a `ca.crt` of the new CA:

```bash
kubectl rollout restart deployment -n trading-model
```

## MongoServerCertificateExpiring

A mongo-audit member serves a certificate with under 7 days left: cert-manager did not renew `mongo-audit-tls`, or the `tls-reload` sidecar did not reload mongod.

```bash
kubectl -n trading-model get certificate mongo-audit-tls    # READY, renewal time
kubectl -n trading-model logs mongo-audit-0 -c tls-reload   # "reload failed, retrying"?
```

Last resort: `kubectl rollout restart statefulset/mongo-audit` (rolling, a majority stays up).
