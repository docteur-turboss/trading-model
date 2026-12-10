# MongoDB client TLS (issue #769)

The replica set `mongo-audit` runs `--tlsMode requireTLS` (contract step of ADR-0060; `preferTLS` was release 3.1.0): clear text is refused. Server certificates come from **cert-manager** (`deploy/k8s/infra/mongo-tls.yaml`, prerequisite as in [MYSQL_TLS.md](./MYSQL_TLS.md)); audit-logger uses `tls=true&tlsCAFile=/etc/mongo-tls/ca.crt` and verify the host name. Clients still authenticate with their password (ADR-0067); x.509 client certificates are not part of this step.

| Object | Role |
|---|---|
| Issuer `mongo-selfsigned`, Certificate `mongo-ca` (5 years, renewed 90 days before), Issuer `mongo-ca` | internal CA |
| Certificate `mongo-audit-tls` (90 days, renewed 30 days before, new key each time) | server certificates; SANs: Service, one name per member (`mongo-audit-0.mongo-audit-headless`…), `localhost`, `127.0.0.1` |

The init container of each pod writes `server.pem` (certificate + key) and `ca.crt` to the in-memory `/keyfile` volume. Clients mount `ca.crt` only (Secret `mongo-ca`, item `ca.crt`): the CA key never leaves the Secret.

## Rotation

After cert-manager renews `mongo-audit-tls` (30 days before the end), the `tls-reload` sidecar of each pod rewrites `/keyfile/server.pem` and runs `rotateCertificates` (checked every minute): no restart. `MongoServerCertificateExpiring` fires when a member still serves a certificate with under 7 days left. The CA is read at start: after a CA renewal (~4 years) restart the servers (`kubectl rollout restart statefulset/mongo-audit`, rolling), then `deployment/audit-logger`.

## Clients

Exporter sidecars, `mongo-*-users` Jobs, backup / oplog scripts and restore connect with `--tls --tlsCAFile` (`ca.crt`: `/keyfile` in the mongod container, Secret `mongo-ca` elsewhere).
