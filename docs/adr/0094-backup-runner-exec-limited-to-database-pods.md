# ADR-0094: The Backup Job Execs Into the Database Pods Only

**Status:** Accepted
**Date:** 2026-12
**Related:** [ADR-0031](./0031-point-in-time-recovery-hourly-archives.md), issue #3542
**Verified by:** `tests/backup/backup-encryption.test.sh`, `tests/k8s/run-kind.sh`

## Context

The Role `backup-runner` allowed `pods/exec` on every pod: a compromised backup pod could read the credentials of any of them. `resourceNames` cannot name the pods of a Deployment (`trader-trainer`, `spire-server`, `risk-execution`). Owner decision on issue #3542 (2026-12-08, option 1).

## Decision

1. `backup-runner` execs into `mysql-0` and `mongo-audit-0` to `-2` only.
2. The CronJob `db-backup-volumes`, with its own ServiceAccount and a Role that keeps the wide exec right, dumps `checkpoints`, `spire` and `risk` into `staging/` on `backup-data`. It has no off-site credentials.
3. `db-backup` links the dumps staged less than 4 h before into its own run: one manifest still holds every component, so restore, fetch, retention and alerts are unchanged.

## Consequences

- A new database replica must be added to `resourceNames`.
- The volume dumps are up to 15 minutes older than the database dumps of the same run.
- A manual `db-backup` needs a `db-backup-volumes` run first.
- The wide exec right still exists, in a job that holds no S3 credentials.

## Alternatives Considered

- StatefulSets for the three workloads, or no exec at all for volumes: much larger change.
- Two independent runs: a restore of all components would find no common run.
