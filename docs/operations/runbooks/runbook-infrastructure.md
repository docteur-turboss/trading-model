# Runbook: Infrastructure (pods, nodes, volumes, databases)

```bash
NS=trading-model-staging
```

## Where the metrics come from

Sources ([ADR-0056](../../adr/0056-infrastructure-metrics-exporters.md)):
kube-state-metrics, kubelet/cAdvisor, node-exporter and one exporter sidecar per
database pod. In compose, the rules on `kube_*` and `kubelet_*` have no data.

An exporter that cannot log in reports its database down: `MySQLDown` and
`RedisDown` also fire when the `exporter` user is missing or has another
password. Look at the exporter logs first:

```bash
kubectl -n $NS logs mysql-0 -c mysqld-exporter --tail=20     # "Access denied" = user
kubectl -n $NS logs redis-0 -c redis-exporter --tail=20      # "WRONGPASS" = user
```

The users come from the keys `MYSQL_EXPORTER_PASSWORD` and
`REDIS_EXPORTER_PASSWORD` of `trading-model-secrets`
([secrets.md](../../deployment/secrets.md)):
MySQL user created by Job `db-migrate-user` (runs at every deploy), Redis user
by `redis.sh` when the pod starts (`kubectl -n $NS rollout restart
statefulset/redis` after adding the key).

### Kubelet TLS (issue #851)

Production verifies the kubelet serving certificate against the cluster CA
(`ca_file` of the ServiceAccount, `kubeletTLS` of
`deploy/k8s/infra/monitoring-values.yaml`). Each node needs `serverTLSBootstrap: true` in its
kubelet config, and the `kubernetes.io/kubelet-serving` CSRs approved
(`kubectl get csr`, `kubectl certificate approve <name>`). Without it the
`kubelet` and `cadvisor` targets are down (`x509: certificate signed by unknown
authority`). The staging overlays replace it with
`insecure_skip_verify: true` (kind signs the certificates itself).


## KubePodCrashLooping

```bash
kubectl -n $NS get pods | grep -v Running
kubectl -n $NS describe pod <pod> | sed -n '/Last State/,/Ready/p'
kubectl -n $NS logs <pod> -c <container> --previous --tail=100
```

- Exit after a configuration error (missing env var, Secret key, ConfigMap):
  fix the overlay or the Secret, then `kubectl -n $NS rollout restart`.
- Dependency down at startup (MySQL, Redis): fix it first,
  the pod recovers by itself.
- Bad release: roll back
  ([DEPLOY.md, Rollback](../../deployment/DEPLOY.md#rollback)).
- Service pods: also [runbook-service-down](runbook-service-down.md).

## KubeWorkloadUnavailable

A lost node shows up here and as `KubePodPending`.

```bash
kubectl -n $NS get deploy,sts
kubectl -n $NS get pods -o wide | grep -v Running   # NODE column: pods of a lost node
kubectl get nodes                                   # needs a cluster-scope kubeconfig
```

Pods `Pending`: see `KubePodPending`. Pods crash looping: see
`KubePodCrashLooping`. Pods running but not ready: `kubectl -n $NS describe
pod <pod>` (readiness probe events).

## KubePodPending

```bash
kubectl -n $NS describe pod <pod> | sed -n '/Events/,$p'
```

- `didn't match Pod's node affinity` / `volume node affinity conflict`: its
  RWO volume is bound to a lost node. Bring the node back, or restore the data
  on a new volume ([runbook-database-failover](runbook-database-failover.md)).
- `Insufficient cpu` / `Insufficient memory`: add a node or lower requests.
- `ImagePullBackOff` (phase stays `Pending`): wrong tag or registry access.

## KubeContainerOOMKilled

`KubeContainerMemoryNearLimit` warns before the kill. `HighMemoryUsage` only
sees the V8 heap of the services: a database, an exporter or native memory shows
up here only.

```bash
kubectl -n $NS describe pod <pod> | grep -A5 "Last State"
# Memory against the limit over the last day (Grafana or Prometheus):
#   container_memory_working_set_bytes{pod="<pod>",container="<container>"}
#   container_spec_memory_limit_bytes{pod="<pod>",container="<container>"}
```

Repeated kills: raise `resources.limits.memory` of that container in its
manifest (or the overlay), and look for the cause (growing cache, large
query, leak) in the service logs. A single kill after a load peak: watch.

## KubePersistentVolumeFillingUp

Volumes whose driver reports no statistics (`local-path` on kind) are not seen.

```bash
kubectl -n $NS get pvc
kubectl -n $NS exec <pod> -- df -h <mount path>
```

- `mysql-data-*`: market data grows; check that `db-retention` runs
  ([BACKUP_DR](../../deployment/BACKUP_DR.md#retention-job)), then grow the
  volume.
- `redis-data-*`: grow the volume; for Redis also check the
  journal backlog ([runbook-message-bus-outage](runbook-message-bus-outage.md#3-backlog-of-a-subscriber)).
- `prometheus-monitoring-db-prometheus-monitoring-*` (operator name), `data-loki-*`: retention (Prometheus 30 days, 7 days on staging-local) or volume size.
- `backup-data`: `BackupVolumeFilling` covers it ([BACKUP_DR](../../deployment/BACKUP_DR.md#monitoring)).

Grow a volume when its StorageClass allows it (`allowVolumeExpansion: true`):
`kubectl -n $NS patch pvc <pvc> -p '{"spec":{"resources":{"requests":{"storage":"<size>"}}}}'`,
then raise the `volumeClaimTemplates` size in the manifest for new pods.

## NodeFilesystemAlmostFull

Past the kubelet eviction threshold, pods are evicted. On a Docker Desktop
compose host the Windows drives show up as 9p devices (`C:\`) and the Docker disk never shrinks ([AGENTS.md](../../../AGENTS.md)).

```bash
kubectl get nodes
kubectl describe node <node> | grep -A8 Conditions      # DiskPressure
# Compose host:
docker system df
```

Free space: unused images (`crictl rmi --prune` on the node, `docker image
prune` on a compose host), leftover stacks and kind clusters (AGENTS.md),
old logs. Then grow the disk if the usage is real.

## MySQLDown

1. Exporter login (see above): `Access denied for user 'exporter'` means the
   user or its password, not MySQL.
2. Otherwise MySQL itself:
   [runbook-database-failover#mysql](runbook-database-failover.md#mysql).

## MySQLSecureTransportOff

`mysql_global_variables_require_secure_transport == 0` for 15 minutes: someone
set it OFF by hand or `mysql.cnf` was not applied. Redeploy with `deploy.yml`:
`db-migrate-user` sets `ON` again.

## RedisDown

1. Exporter login (see above): `WRONGPASS` or `NOPERM` means the `exporter`
   ACL user (`redis.sh`), not Redis.
2. Otherwise:
   [runbook-database-failover#redis-outage](runbook-database-failover.md#redis-outage).

## RedisMemoryHigh

Redis uses over 80 % of its `maxmemory` (384 MiB, 75 % of the container
limit) for 10 minutes. Redis runs with `noeviction` and the journal streams are
trimmed by age only (`MINID` 24 h, ADR-0073): nothing unread is dropped, so at
100 % Redis refuses writes and publishes fail with `OOM command not allowed`.

```bash
kubectl -n $NS top pod -l app.kubernetes.io/component=redis
```

A subscriber group stopped during a burst: restart it so it reads and acks.
Otherwise raise the `redis` container memory limit and `--maxmemory` (75 % of it) in `redis.yaml`.

## EventLoopLagHigh

A blocked loop delays bus deliveries (90 s timeout). Find the
service in the alert's `job` label, then its CPU throttling, GC and logs.

```bash
kubectl -n $NS top pod -l app.kubernetes.io/component=<job>
```

Causes: CPU limit, JSON parsing, GC, memory pressure.

Trainer: the DQN step is another cause (the GA runs in a worker thread and does not
block the loop). Above 10 s, `ServiceDown` and `BusDeadLetters` follow. Raise the CPU
limit, lower `TRAINER_POPULATION_SIZE`. Peak lag: `kubectl -n $NS exec prometheus-monitoring-0 -c prometheus -- wget -qO- 'http://localhost:9090/api/v1/query?query=max_over_time(nodejs_eventloop_lag_max_seconds{job="trader-trainer"}[1h])'`.

## DbIndexBuildFailed

Job `db-index-build` (ADR-0088) failed. Paged reads by symbol use the old
`idx_*_symbol` index and a sort until it succeeds.

```bash
kubectl -n $NS logs job/db-index-build
```

The build is idempotent: fix the cause (error 1205 lock wait, disk), delete the
failed Job and rerun `bun scripts/migrate.mjs index-build` with
`deploy/k8s/scripts/release.sh index-build $NS <db-migrate image@digest>`.

## StatefulSetStuckOnOldRevision

`status.currentRevision` differs from `status.updateRevision` for 7 days: the
pods run an older pod template than the one applied. On `staging-local` this is
the `partition: 1` of issue #700 (a deploy never restarts the data pods), so
new sidecars such as the exporters do not run and `MySQLDown` and `RedisDown`
stay silent.

```bash
kubectl -n $NS get sts -o custom-columns=NAME:.metadata.name,CUR:.status.currentRevision,UPD:.status.updateRevision
```

Do the planned restart of the section "Database pods across releases" of
[STAGING_LOCAL](../../deployment/STAGING_LOCAL.md#database-pods-across-releases).
Elsewhere (no partition), the rollout is blocked: look at the pod events.
