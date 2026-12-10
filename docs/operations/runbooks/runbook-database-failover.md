# Runbook: Database Failover

Restores always go through `scripts/restore-k8s.sh` ([Before any restore](#before-any-restore)).
Never restore a plaintext dump by hand, never point a service at another
database host.

| Database | K8s topology ([ADR-0020](../../adr/0020-database-topology-as-deployed.md)) | Failover |
| --- | --- | --- |
| MySQL (market data) | StatefulSet `mysql`, Service `mysql-primary` pinned to pod `mysql-0` | **none** |
| SPIRE server (SQLite datastore + CA keys, [ADR-0065](../../adr/0065-spire-datastore-sqlite-and-4h-svid-ttl.md)) | Deployment `spire-server`, 1 replica, PVC `spire-server-data` | **none** (SVIDs stay valid about 2 h after it stops) |
| MongoDB audit trail | StatefulSet `mongo-audit`, replica set `rs0-audit`, database `audit` | automatic (replica set) |
| Redis (bus journal) | StatefulSet `redis`, 1 pod | **none** |

## Before any restore

Follow [BACKUP_DR.md, Restore Procedures](../../deployment/BACKUP_DR.md#restore-procedures)
(age key and its check, admin rights, writers stopped, where the restore runs,
`--until`). The commands of this runbook assume the workstation case: a run
fetched with `bash scripts/fetch-offsite.sh --dest ./restore` (add `--pitr`
for `--until`, see
[From the off-site bucket](../../deployment/BACKUP_DR.md#from-the-off-site-bucket)),
then `BACKUP_DIR=./restore`.

## MySQL

**Alerts:** `ServiceDown` on `financial-scraper` with MySQL connectivity
errors, `MarketDataStale`  
**Severity:** L1

One pod is accepted by ADR-0085, with the RTO 4 h of `BACKUP_DR.md`. Losing
`mysql-0` stops market data ingestion (financial-scraper, financial-scraper-collector).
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

1. Stop the MySQL writers:
   ```bash
   kubectl scale deployment -n trading-model financial-scraper financial-scraper-collector --replicas=0
   ```
2. If the volume is gone, let `mysql-0` start on a new empty PVC (delete the
   broken PVC `mysql-data-mysql-0` and the pod) and wait for it to be ready.
3. Restore MySQL:
   ```bash
   BACKUP_DIR=./restore K8S_NAMESPACE=trading-model BACKUP_AGE_IDENTITY=~/backup-key.txt \
     bash scripts/restore-k8s.sh --components mysql
   # or point in time (fetch-offsite.sh --pitr, mysqlbinlog needed)
   BACKUP_DIR=./restore K8S_NAMESPACE=trading-model BACKUP_AGE_IDENTITY=~/backup-key.txt \
     bash scripts/restore-k8s.sh --until <instant> --components mysql
   ```
4. Scale the writers back to the replica counts of the overlay:
   ```bash
   kubectl scale deployment -n trading-model financial-scraper financial-scraper-collector --replicas=<overlay replicas>
   ```

## SPIRE server

**Alerts:** `CertificateExpiry` (an SVID with less than 90 minutes left), `KubeWorkloadUnavailable`,
workloads failing mTLS, pods stuck without SVID  
**Severity:** L1

Datastore and CA keys (`datastore.sqlite3`, `keys-sqlite.json`) live on the
RWO PVC `spire-server-data`. Recovery window: about 2 h after the server stops.
Pods started meanwhile get no identity.

1. **Pod crashed:** the Deployment recreates it on the same volume. Check
   `kubectl exec -n trading-model deployment/spire-server -c spire-server -- /opt/spire/bin/spire-server healthcheck -socketPath /run/spire/server-sockets/api.sock`.
2. **Node lost:** as for `mysql-0`, the pod comes back once the node is known
   gone and the volume can attach elsewhere.
3. **Volume lost or corrupted:** restore the datastore and CA keys of the
   last run (the script stops the server, writes both files, starts it and
   runs its healthcheck):
   ```bash
   BACKUP_DIR=./restore K8S_NAMESPACE=trading-model BACKUP_AGE_IDENTITY=~/backup-key.txt \
     bash scripts/restore-k8s.sh --components spire
   ```
   The trust bundle comes back unchanged. If the server already started a new
   CA on an empty volume, the SPIRE agents notice the change and bootstrap
   again from the `spire-bundle` ConfigMap within about a minute
   (`rebootstrap_mode`); `kubectl -n trading-model-node rollout restart daemonset/spire-agent`
   does it at once. A workload that still rejects its peers holds an SVID of
   the other CA: restart its pod.
4. **No usable backup:** delete the PVC and let the server start empty. It
   creates a new CA in the same trust domain, the `spire-entries` sidecar
   recreates the entries and the agents bootstrap again; restart the
   workloads that keep failing mTLS.

## MongoDB (audit trail)

**Alerts:** `ServiceDown` on `audit-logger`,
`AuditChainBroken` after a restore  
**Severity:** L1

One replica set: `mongo-audit-*` (audit-logger). Losing one member is absorbed by the election.

mongod refuses clients without TLS and credentials (ADR-0060, ADR-0067): run
every tool through `mongo_tool` ([backup-lib.sh](../../../scripts/backup-lib.sh)),
which takes the password from the pod's own environment. In a `bash` shell at
the repository root, once per shell:

```bash
source scripts/backup-lib.sh
export K8S_NAMESPACE=trading-model
# mongo_tool root|backup <pod> mongosh --quiet --eval '<script>'   (this argument order only)
# mongo_tool root|backup <pod> mongodump|mongorestore <options>
```

### Symptom check

```bash
mongo_tool root mongo-audit-0 mongosh --quiet --eval "rs.status().members.map(m => m.name + ' ' + m.stateStr)"
mongo_tool root mongo-audit-0 mongosh --quiet --eval "db.hello().primary"

# Services see their database
kubectl exec -n trading-model deployment/audit-logger -c audit-logger -- \
  wget -qO- http://localhost:3001/health/ready
```

### No primary elected

```bash
# Ask the current primary to step down
mongo_tool root mongo-audit-0 mongosh --quiet --eval "rs.stepDown()"

# A member that will not come back: remove it; once rebuilt, its pod adds
# itself back at start (mongodb-bootstrap sidecar, issue #2197)
mongo_tool root mongo-audit-0 mongosh --quiet --eval "rs.remove('mongo-audit-2.mongo-audit-headless:27017')"
```

Run these against the primary (or, with no primary, a member that sees the
majority).

### Full data loss: audit trail (`mongo-audit`)

Never edit `audit_events` or `audit_chain_state` by hand, never restore part
of `audit.*` in place (use `--into-scratch` to inspect).

1. Stop the writer: `kubectl scale deployment -n trading-model audit-logger --replicas=0`.
2. Restore the audit replica set alone:
   ```bash
   BACKUP_DIR=./restore K8S_NAMESPACE=trading-model BACKUP_AGE_IDENTITY=~/backup-key.txt \
     bash scripts/restore-k8s.sh --components mongodb-audit
   # point in time (fetch-offsite.sh --pitr: PITR archives of mongodb-audit)
   BACKUP_DIR=./restore K8S_NAMESPACE=trading-model BACKUP_AGE_IDENTITY=~/backup-key.txt \
     bash scripts/restore-k8s.sh --until <instant> --components mongodb-audit
   ```
   Older than the daily tier: `fetch-offsite.sh --tier weekly|monthly --components mongodb-audit`.
3. Scale audit-logger back. `AuditChainBroken` fires when anchors were
   written after the restored point: those events are lost. Once the restore
   is explained, acknowledge the loss with `chain-cli.js acknowledge-loss`, as
   in [runbook-audit-chain-broken, After a restore from an older backup](runbook-audit-chain-broken.md#after-a-restore-from-an-older-backup),
   and escalate to compliance.

### After a MongoDB or MySQL restore

```bash
# Read-only business checks: audit chain, market_candles, SPIRE entries and bundle
K8S_NAMESPACE=trading-model bash scripts/verify-restore-k8s.sh
```

Exit 1 on any KO
([BACKUP_DR.md, Recovery Verification](../../deployment/BACKUP_DR.md#recovery-verification)).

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
