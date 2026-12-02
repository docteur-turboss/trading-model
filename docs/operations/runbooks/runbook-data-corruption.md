# Runbook: Data Corruption

**Severity:** L1 (if detected)  
**Alert:** Manual detection or anomaly in data

## Detection

- Financial scraper returns inconsistent market data
- Audit logger shows gap in event sequence
- DLQ messages have unparseable payloads
- MySQL checksum mismatch
- MongoDB replica set inconsistency

## Immediate Response

### 1. Isolate the affected data

Stop every writer of the database you will restore (the SPIRE server no longer
writes to MySQL: its datastore is SQLite on its own volume, ADR-0065). Note the
replica counts first, to scale back to them afterwards.

```bash
kubectl get deployment -n trading-model -o wide   # note the replica counts
# MySQL: market data
kubectl scale deployment -n trading-model financial-scraper financial-scraper-collector --replicas=0
# MongoDB audit trail
kubectl scale deployment -n trading-model audit-logger --replicas=0
```

`trader-trainer` does not write these databases but read
what is corrupted: scale `trader-trainer` to 0 as well while market data is
suspect.

### 2. Take forensic snapshot

MySQL runs only on `mysql-0` (behind `mysql-primary`, ADR-0020): never use
`statefulset/mysql`. Run the dumps
**before** the restore: the restore overwrites the corrupted data.

```bash
# MySQL dump (root password from the container's own environment)
kubectl exec -n trading-model mysql-0 -c mysql -- \
  sh -c 'mysqldump -u root -p"$MYSQL_ROOT_PASSWORD" financial_scraper' \
  > corrupted_mysql_$(date +%Y%m%d_%H%M%S).sql

# MongoDB dumps stay inside the pod (/tmp): copy them out with kubectl cp
kubectl exec -n trading-model mongo-audit-0 -c mongodb -- \
  mongodump --db audit --out /tmp/dump_audit_$(date +%Y%m%d_%H%M%S)

# Redis dump (last RDB snapshot: no ACL user may run SAVE)
# Any pod of the Redis HA group can be master: find the current one
REDIS_MASTER=$(for p in redis-0 redis-1 redis-2; do
  [ "$(kubectl exec -n trading-model "$p" -c redis -- sh -c 'REDISCLI_AUTH="$REDIS_INTERNAL_PASSWORD" redis-cli --tls --cacert /etc/redis-tls/ca.crt --sni redis -p 6380 --user ha --raw ROLE' | head -n 1)" = master ] && echo "$p"
done)
kubectl exec -n trading-model "$REDIS_MASTER" -c redis -- cat /data/dump.rdb > redis-dump.rdb
```

The forensic dumps are plaintext and hold market data: keep them on an
encrypted disk and delete them once the investigation is closed.

### 3. Restore from backup

Backups are age-encrypted (`*.age`), chosen from the run manifest and restored
only by `scripts/restore-k8s.sh`. Never restore a plaintext dump by hand
(`mysql < file.sql`, `mongorestore` on a directory). Prerequisites and fetch:
[runbook-database-failover.md, Before any restore](runbook-database-failover.md#before-any-restore).

**Pick the instant.** Corruption has a start: restore the state just before it
with `--until <instant>` (UTC, the instant itself excluded). It needs the
archives of the last 72 h (ADR-0031). Older than that, no `--until`: use the
newest daily run taken before the corruption with `--timestamp <TS>`.

Then, with the writers stopped (step 1):

- **MySQL** (the whole instance, never one table):
  [MySQL volume lost or corrupted](runbook-database-failover.md#mysql-volume-lost-or-corrupted-restore).
  `--ns` and `--into-scratch` do not exist for MySQL: to recover a few rows,
  restore on a staging cluster and copy them by hand.
- **MongoDB audit trail**:
  [Full data loss: audit trail](runbook-database-failover.md#full-data-loss-audit-trail-mongo-audit).
  Some documents only:
  [Restoring part of MongoDB](../../deployment/BACKUP_DR.md#restoring-part-of-mongodb---ns---into-scratch)
  (never `audit.*` in place).

**Verify and resume:**

```bash
K8S_NAMESPACE=trading-model bash scripts/verify-restore-k8s.sh   # exit 1 on any KO
kubectl scale deployment -n trading-model <deployment> --replicas=<noted count>
```

Scale back every deployment stopped in step 1, to the counts noted there.

**Redis:**
Redis data is ephemeral and can be rebuilt. If corruption is detected:

No ACL user may run `FLUSHALL`: drop the volumes
([runbook-database-failover.md, Full Redis data loss](runbook-database-failover.md#full-redis-data-loss)).
Services repopulate the cache from source data.

## Root Cause Investigation

### Database corruption causes:

1. Hardware failure (disk errors)
2. Software bug in write path
3. Concurrent write conflict
4. Incomplete transaction (crash during write)
5. Malicious data injection

### Check for software bugs:

```bash
# Check service logs around corruption time window
kubectl logs -n trading-model deployment/financial-scraper \
  --since=<corruption-detection-time - 1h> | grep -i "error\|warn\|exception"
```

## Prevention

- Enable MySQL `innodb_checksum_algorithm=crc32`
- MongoDB default checksums on WiredTiger
- Redis RDB persistence (900s + 300s checkpoints)
- Regular backup verification (monthly test restores)
- Database health monitoring in Prometheus
