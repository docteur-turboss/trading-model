# Runbook: Deployment Failure

**Severity:** L1-L2  
**Alert:** `SLOAvailabilityFastBurn`, `ServiceDown` post-deployment

Also: `CrashLoopBackOff` or unavailable replicas, or failing smoke tests.

## Immediate Response

Roll back as in [DEPLOY.md, Rollback](../../deployment/DEPLOY.md#rollback)
(what the `Deploy` workflow undoes by itself, one service by hand, the whole
release).

## Database Rollback

The automatic rollback never touches the schema. Roll it back only if the
N+1 migrations broke N (images already back on N).

Prerequisites:

1. A recent backup exists.
2. Images first: services on N must run before the schema goes back.
3. `MIGRATE_IMAGE` pinned to the digest of the release that **applied** the
   migrations (an older image lacks the `.down.sql` of newer ones).

```bash
# Applied migrations before
kubectl exec -n trading-model mysql-0 -c mysql -- sh -c   'MYSQL_PWD="$MYSQL_ROOT_PASSWORD" mysql -uroot -N -e "SELECT id FROM financial_scraper._migrations ORDER BY id"'

# Roll back the last N migrations (default 1), or all
MIGRATE_IMAGE=<registry>/db-migrate@sha256:<digest-of-release-N+1>   ./deploy/k8s/scripts/deploy-k8s.sh migrate-down [N|all]
```

`<registry>` is `${IMAGE_REGISTRY:-ghcr.io/<owner>}` (not the logical name
`ghcr.io/trading-model/`). Verify: rerun the `SELECT` (rolled-back ids are
gone), then `kubectl logs -n trading-model job/db-migrate-down` and the health
checks above.

Limits:

- Destructive migrations do not return data: `004_fix_market_data_primary_keys`
  down re-adds `id` to the primary keys, not what the up step discarded.
  Restore instead: `restore-k8s.sh --until <instant>` (PITR, RPO 1 h,
  [ADR-0031](../../adr/0031-point-in-time-recovery-hourly-archives.md)).
- A failed run resumes at the failed statement: check `_migration_steps` before rerunning.
- `Lock schema_migrations not obtained within 120s`: `SELECT IS_USED_LOCK('schema_migrations')` gives the holder's connection id; wait for it, or `KILL <id>` if that run is dead.
- `Applied migrations changed since they ran`: never edit an applied migration; restore the file and put the change in a new one ([ADR-0040](../../adr/0040-locked-resumable-migrations-and-expand-contract.md)).

## Root Cause Investigation

### 1. Check what changed

```bash
# <env> = staging | production. Kustomize first: raw manifests are not what deploy.yml applies.
kubectl kustomize --load-restrictor LoadRestrictionsNone deploy/k8s/overlays/<env> \
  | kubectl diff -n trading-model -f -

# Check container image tag
kubectl get deployment -n trading-model <service-name> -o jsonpath='{.spec.template.spec.containers[0].image}'
```

### 2. Check logs and pod events

As in [runbook-service-down, Initial Triage](runbook-service-down.md#initial-triage).

## Post-Recovery

After the rollback: health endpoints return 200, the smoke test passes
(`deploy/k8s/scripts/deploy-k8s.sh smoke-test`), alerts resolve, post-mortem
written. Redeploy only once the cause is fixed and CI is green: staging first
(watch it 30 minutes), then production, with a canary for major changes.
