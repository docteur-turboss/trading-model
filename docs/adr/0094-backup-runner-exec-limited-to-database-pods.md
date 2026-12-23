# ADR-0094: The Backup Job Execs Into the Database Pods Only

**Status:** Accepted
**Date:** 2026-12
**Related:** [ADR-0031](./0031-point-in-time-recovery-hourly-archives.md), issue #3542
**Verified by:** `tests/backup/backup-encryption.test.sh`, `tests/k8s/run-kind.sh`

## Context

The Role `backup-runner` allowed `pods/exec` on every pod: a compromised backup pod could read the credentials of any of them. `resourceNames` cannot name the pods of a Deployment (`trader-trainer`, `risk-execution`). Owner decision on issue #3542 (2026-12-08, option 1).

## Decision

1. `backup-runner` execs into `mysql-0` only.
2. The CronJob `db-backup-volumes`, with its own ServiceAccount and a Role limited to `pods/exec` on `trader-trainer-0` and `risk-execution-0` (amendment below), dumps `checkpoints` and `risk` into `staging/` on `backup-data`. It has no off-site credentials.
3. `db-backup` links the dumps staged less than 4 h before into its own run: one manifest still holds every component, so restore, fetch, retention and alerts are unchanged.

## Consequences

- A new database replica must be added to `resourceNames`.
- The volume dumps are about 1 h older than the database dumps of the same run.
- A manual `db-backup` needs a `db-backup-volumes` run first.
- The Role of `db-backup-volumes` was wide at first (job with no S3 credentials); see the amendment.

## Alternatives Considered

- No exec at all for volumes: much larger change. StatefulSets, first rejected for #3542, were adopted in #4701.
- Two independent runs: a restore of all components would find no common run.

## Amendment (issue #4701, owner decision 2026-12-22, option 1)

`trader-trainer` and `risk-execution` are StatefulSets (`stateful: true` in `values.yaml`, `templates/services.yaml`): their pods are named `trader-trainer-0` and `risk-execution-0`, and the Role `backup-volumes-runner` lists them in `resourceNames`. The token of the job can no longer exec into `api-gateway` or any other pod. Replicas stay at 1 and a StatefulSet update stops the old pod first (same guarantee as `Recreate` for the ReadWriteOnce volumes). Helm creates the new StatefulSet before it removes the old Deployment, so `release.sh app` deletes the two Deployments (foreground, waits for their pods) before `helm upgrade`. A Helm rollback to N-1 has no such step: it creates the Deployment while the StatefulSet pod is still ending, so for a moment two pods share the volume (on one node both may write; on several, `Multi-Attach` delays the new one). Accepted: the rollback is the failure path, and the chart does not add a hook for it. The CI `k8s-overlays` job checks that exactly these two services are StatefulSets and that the Role lists `<service>-0`. A new volume to back up needs its pod name in the Role.
