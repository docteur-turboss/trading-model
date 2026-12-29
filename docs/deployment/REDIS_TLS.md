# Redis TLS (issue #930)

Server certificate issued by **cert-manager** (same chain as [MySQL](./MYSQL_TLS.md)); clients verify it. Clients authenticate with their ACL password, not a certificate (ADR-0047). cert-manager is a cluster prerequisite.

## Mode

Redis listens in TLS only (`port 0`, `6380`, [ADR-0047](../adr/0047-redis-isolation-per-service.md)); clients set `REDIS_TLS_MODE=required` and `REDIS_TLS_CA`. The NetworkPolicy allows only `6380`.

## What exists

| Object | Role |
|---|---|
| Issuer `redis-selfsigned`, Certificate `redis-ca` (5 years), Issuer `redis-ca` | internal CA |
| Certificate `redis-tls` (90 days, renewed 30 days before, new key each time) → Secret `redis-tls` | SANs `redis`, `redis-headless`, `*.redis-headless`, `localhost`, `127.0.0.1` |

Clients set `servername` to `redis` (`REDIS_TLS_SERVERNAME`), and Node checks that name, so the chain and the name are both verified. The pod mounts the whole Secret; the exporter sidecar and the services mount `ca.crt` only.

## Rotation

cert-manager renews the leaf 30 days before the end and the kubelet refreshes the Secret, but Redis reads the files at start only. Inside that 30-day window run `kubectl --as=trading-model-deployer rollout restart statefulset/redis` (the bus pauses while the pod restarts). Not automated, but `CertificateExpiry` fires when the certificate Redis serves has under 14 days left (blackbox job `blackbox-redis`; MySQL reloads through its `tls-reload` sidecar, no probe needed): no reload sidecar, because a restart is already a documented operation here. CA renewal (every ~4 years): restart the services too (they read `ca.crt` at start); the gap is like the MySQL one. Not rehearsed in CI.

Compose Redis stays plain (dev).
