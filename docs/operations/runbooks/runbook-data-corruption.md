# Runbook: Data Corruption

**Severity:** L1 (if detected)  

Detected by hand: inconsistent market data, a gap in the audit sequence,
unparseable [dead letters](runbook-message-bus-outage.md#4-dead-letters-stuck-refused-or-lost),
a MySQL checksum or MongoDB replica set mismatch.

## Immediate Response

### 1. Isolate the affected data

Stop every writer of the database you will restore. Note the replica counts first.

```bash
kubectl get deployment -n trading-model -o wide   # note the replica counts
# MySQL: market data
kubectl scale deployment -n trading-model financial-scraper financial-scraper-collector --replicas=0
# MongoDB audit trail
kubectl scale deployment -n trading-model audit-logger --replicas=0
```

Scale `trader-trainer` to 0 as well while market data is suspect.

### 2. Take forensic snapshot

Run the dumps **before** the restore: the restore overwrites the corrupted data.

```bash
# MySQL dump (root password from the container's own environment)
kubectl exec -n trading-model mysql-0 -c mysql -- \
  sh -c 'mysqldump -u root -p"$MYSQL_ROOT_PASSWORD" financial_scraper' \
  > corrupted_mysql_$(date +%Y%m%d_%H%M%S).sql

# MongoDB dumps stay inside the pod (/tmp): copy them out with kubectl cp
# mongo_tool setup: runbook-database-failover.md, MongoDB (audit trail)
mongo_tool backup mongo-audit-0 mongodump --db audit --out /tmp/dump_audit_$(date +%Y%m%d_%H%M%S)

# Redis dump (last RDB snapshot: no ACL user may run SAVE)
# $REDIS_MASTER: see runbook-database-failover.md, Redis Failover
kubectl exec -n trading-model "$REDIS_MASTER" -c redis -- cat /data/dump.rdb > redis-dump.rdb
```

The forensic dumps are plaintext and hold market data: keep them on an
encrypted disk and delete them once the investigation is closed.

### 3. Restore from backup

Restore only with `scripts/restore-k8s.sh`, never a plaintext dump by hand. Prerequisites and fetch:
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

**Redis:** drop the volumes
([Full Redis data loss](runbook-database-failover.md#full-redis-data-loss), which
says what is lost for good).

## Root Cause Investigation

```bash
# Service logs around the corruption time window
kubectl logs -n trading-model deployment/financial-scraper \
  --since=<corruption-detection-time - 1h> | grep -i "error\|warn\|exception"
```
