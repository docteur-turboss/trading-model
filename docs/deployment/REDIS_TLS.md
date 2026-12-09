# Redis and Sentinel TLS (issue #930)

Server certificate issued by **cert-manager** (same chain as [MySQL](./MYSQL_TLS.md)); clients verify it. Clients authenticate with their ACL password, not a certificate (ADR-0047). cert-manager is a cluster prerequisite.

## Mode

`REDIS_TLS_MODE=required` is active (issue #2529, [ADR-0047](../adr/0047-redis-isolation-per-service.md)): `port 0`, `tls-replication yes`, Redis on `6380`, sentinels on `26380`, `tls-expected-peer-name redis`. A change of `REDIS_TLS_MODE` makes `deploy-release.sh apply-overlay` roll Redis with the Deployments instead of last: the bus is down for the pods of the other release meanwhile (accepted, owner, 2026-11-30). The NetworkPolicies allow 6380/26380 only (issue #3284); they are not versioned with the pod template, so a rollback to a clear-text N-1 (v3.4.x) cuts its pods off from Redis (accepted, owner, 2026-12-03).

## What exists

| Object | Role |
|---|---|
| Issuer `redis-selfsigned`, Certificate `redis-ca` (5 years), Issuer `redis-ca` | internal CA |
| Certificate `redis-tls` (90 days, renewed 30 days before, new key each time) → Secret `redis-tls` | SANs `redis`, `redis-headless`, `*.redis-headless`, `redis-sentinel-headless`, `*.redis-sentinel-headless`, `localhost`, `127.0.0.1` |

Nodes are reached by the IP Sentinel announces, which no certificate lists: clients set `servername` to `redis` (`REDIS_TLS_SERVERNAME`), and Node checks that name, so the chain and the name are both verified. The pods mount the whole Secret; the exporter sidecars and the services mount `ca.crt` only.

## Rotation

cert-manager renews the leaf 30 days before the end and the kubelet refreshes the Secret, but Redis and Sentinel read the files at start only. Inside that 30-day window run `kubectl rollout restart statefulset/redis statefulset/redis-sentinel` (one pod at a time, failover as usual). Not automated: no reload sidecar, because a restart is already a documented operation here. CA renewal (every ~4 years): restart the services too (they read `ca.crt` at start); the gap is like the MySQL one. Not rehearsed in CI.

Compose Redis stays plain (dev).
