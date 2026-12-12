# Runbook: Database Failover

Restores always go through `scripts/restore-k8s.sh` ([Before any restore](#before-any-restore)).
Never restore a plaintext dump by hand, never point a service at another
database host.

| Database | K8s topology ([ADR-0020](../../adr/0020-database-topology-as-deployed.md)) | Failover |
| --- | --- | --- |
| MySQL (market data, audit trail) | StatefulSet `mysql`, Service `mysql-primary` pinned to pod `mysql-0` | **none** |
| Redis (bus journal) | StatefulSet `redis`, 1 pod | **none** |

## Before any restore

Follow [BACKUP_DR.md, Restore Procedures](../../deployment/BACKUP_DR.md#restore-procedures)
(age key and its check, admin rights, writers stopped, where the restore runs,
`--until`, acknowledging an audit chain loss). Fetch a run to a workstation with
`bash scripts/fetch-offsite.sh --dest ./restore` (add `--pitr` for `--until`,
[From the off-site bucket](../../deployment/BACKUP_DR.md#from-the-off-site-bucket)),
then `BACKUP_DIR=./restore`.

## MySQL

**Alerts:** `ServiceDown` on `financial-scraper` or `audit-logger` with MySQL
connectivity errors, `MarketDataStale`, `AuditChainBroken` after a restore  
**Severity:** L1

One pod is accepted by ADR-0085, with the RTO 4 h of `BACKUP_DR.md`. Losing
`mysql-0` stops market data ingestion (financial-scraper)
and the audit trail (audit-logger: the bus keeps the events until it is back).
A cluster created before issue #814 may still have the empty PVCs
`mysql-data-mysql-1` / `mysql-data-mysql-2`: once `mysql-0` is healthy, mount
each one to confirm it is empty, then
`kubectl delete pvc -n trading-model mysql-data-mysql-1 mysql-data-mysql-2`.

### Symptom check

```bash
kubectl get pod -n trading-model mysql-0 -o wide          # status and node
kubectl get pvc -n trading-model mysql-data-mysql-0
kubectl logs -n trading-model mysql-0 -c mysql --tail=50
kubectl exec -n trading-model mysql-0 -c mysql -- \
  sh -c 'mysqladmin ping -h localhost -u root -p"$MYSQL_ROOT_PASSWORD"'
kubectl logs -n trading-model deployment/financial-scraper -c financial-scraper --tail=20 | grep -i "mysql\|database"
```

### Loss of `mysql-0` (pod or node)

**Node maintenance:** `kubectl drain` refuses to evict `mysql-0` and the
risk-execution pod (PDB `maxUnavailable: 0`, ADR-0092). Force it with
`kubectl drain <node> --ignore-daemonsets --disable-eviction` (or delete the
pod): this stops ingestion and trading, so re-arm the kill switch afterwards
([runbook-risk-execution](runbook-risk-execution.md)).

1. **Pod crashed, node healthy:** the StatefulSet recreates `mysql-0` on the
   same PVC `mysql-data-mysql-0`. Wait for it to be ready
   (`kubectl wait -n trading-model --for=condition=Ready pod/mysql-0 --timeout=300s`).
   Deleting the pod (`kubectl delete pod -n trading-model mysql-0`) is a full
   outage of ingestion while it restarts: only do it when the pod is already
   unusable.
2. **Node lost:** the pod stays `Terminating` or `Unknown` and is not
   rescheduled until Kubernetes knows the node is gone. Once you are sure the
   node is down (not only partitioned: two `mysql-0` on one volume corrupt it),
   delete the node object or force-delete the pod
   (`kubectl delete pod -n trading-model mysql-0 --grace-period=0 --force`).
   The pod comes back on another node only if the volume can attach there
   (same zone for zonal block storage).
3. **Volume lost or corrupted:** restore, step below.
4. Once `mysql-0` is ready, check that financial-scraper ingests again
   ([runbook-market-data-stale](runbook-market-data-stale.md)).

### MySQL volume lost or corrupted: restore

1. Note the replica counts (`kubectl get deployment -n trading-model`), then stop the
   MySQL writers, and trader-trainer while market data is suspect:
   `kubectl scale deployment -n trading-model financial-scraper audit-logger trader-trainer --replicas=0`.
2. If the volume is gone, let `mysql-0` start on a new empty PVC (delete the
   broken PVC `mysql-data-mysql-0` and the pod) and wait for it to be ready.
3. Restore the whole instance (never one table; audit trail included) with
   `restore-k8s.sh --components mysql` as in
   [BACKUP_DR.md, Kubernetes](../../deployment/BACKUP_DR.md#kubernetes), then run
   `K8S_NAMESPACE=trading-model bash scripts/verify-restore-k8s.sh` (exit 1 on any KO).
4. Scale the writers back to the noted counts. Never edit `audit_events` or
   `audit_chain_state` by hand; after `AuditChainBroken`, acknowledge the loss
   ([runbook-audit-chain-broken](runbook-audit-chain-broken.md#after-a-restore-from-an-older-backup))
   and escalate to compliance.

### Data corruption

Detected by hand: inconsistent market data, a gap in the audit sequence,
unparseable [dead letters](runbook-message-bus-outage.md#4-dead-letters-stuck-refused-or-lost),
a MySQL checksum mismatch, a broken audit chain. Severity L1.

1. Stop the writers (step 1 above).
2. Take a forensic snapshot **before** the restore, which overwrites the corrupted data:
   ```bash
   kubectl exec -n trading-model mysql-0 -c mysql -- \
     sh -c 'mysqldump -u root -p"$MYSQL_ROOT_PASSWORD" financial_scraper' \
     > corrupted_mysql_$(date +%Y%m%d_%H%M%S).sql
   # Redis: last RDB snapshot (no ACL user may run SAVE)
   kubectl exec -n trading-model redis-0 -c redis -- cat /data/dump.rdb > redis-dump.rdb
   ```
   These dumps are plaintext market data: keep them on an encrypted disk, delete them once the investigation is closed.
3. Pick the instant: restore the state just before the corruption started with
   `--until <instant>` (UTC, excluded), possible within the 72 h of archives
   (ADR-0031); older, use the newest daily run taken before it with `--timestamp <TS>`.
   Then restore as above. `--ns` and `--into-scratch` do not exist for MySQL: to
   recover a few rows, restore on a staging cluster and copy them by hand (never into `audit_events`).
4. Redis: drop the volume ([Full Redis data loss](#full-redis-data-loss)).
5. Root cause: the service logs around the window
   (`kubectl logs -n trading-model deployment/financial-scraper --since=<duration>`).

## Redis Outage

**Alerts:** `RedisDown` (critical), or several services degraded  
**Severity:** L1-L2

One pod, no failover: the bus waits for it, publishers get errors meanwhile.

```bash
# The default user is off: authenticate as ACL user `operator` (REDIS_INTERNAL_PASSWORD is in the pod env)
kubectl exec -n trading-model redis-0 -c redis -- sh /scripts/redis.sh probe && echo ok
kubectl get pod redis-0 -n trading-model -o wide
kubectl logs redis-0 -n trading-model -c redis --tail=50
```

A pod that does not come back: see `KubePodCrashLooping` / `KubePersistentVolumeFillingUp`
([runbook-infrastructure](runbook-infrastructure.md)). It reloads the journal from its AOF.

### Full Redis data loss

Redis is not backed up: if its volume is lost, undelivered messages and dead letters are gone (RPO in [BACKUP_DR.md](../../deployment/BACKUP_DR.md)). Read `mm_journal_oldest_pending_age_seconds` before the wipe (age of the oldest pending entry), then republish from the source. Redis restarts from AOF/RDB.
If persistence is corrupted:

1. Clear Redis data. No ACL user may run `FLUSHALL` (`default` is off): drop the volume instead.
   ```bash
   kubectl scale statefulset redis -n trading-model --replicas=0
   kubectl delete pvc -n trading-model redis-data-redis-0
   kubectl scale statefulset redis -n trading-model --replicas=1
   ```
2. Services will reconnect and rebuild cache
3. Watch `BusDeadLetters` and the consumer lag during rebuild

## Total outage or lost cluster

Follow [BACKUP_DR.md, Disaster Recovery Without a Second Region](../../deployment/BACKUP_DR.md#disaster-recovery-without-a-second-region).

The rescheduling of `mysql-0` on another node is not drilled in CI.
