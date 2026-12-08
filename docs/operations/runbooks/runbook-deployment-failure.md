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

1. A recent backup exists (`db-backup` CronJob, daily; hourly archives for PITR).
2. Images first: services on N must run before the schema goes back, or N+1
   code hits a schema it does not know.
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
- Expand/contract (ADR-0040): N+1 only adds, so N normally runs on the N+1
  schema and a schema rollback is rarely needed.
- A failed run resumes at the failed statement: check `_migration_steps` before rerunning.

## Root Cause Investigation

### 1. Check what changed

```bash
# Compare current vs previous deployment
# <env> = staging | production. Kustomize first: raw manifests are not what deploy.yml applies.
kubectl kustomize --load-restrictor LoadRestrictionsNone deploy/k8s/overlays/<env> \
  | kubectl diff -n trading-model -f -

# Check container image tag
kubectl get deployment -n trading-model <service-name> -o jsonpath='{.spec.template.spec.containers[0].image}'
```

### 2. Check logs

```bash
# Previous pod logs (before crash)
kubectl logs -n trading-model deployment/<service-name> --previous --tail=100

# Current pod logs
kubectl logs -n trading-model deployment/<service-name> --tail=100
```

### 3. Check resource issues

```bash
kubectl describe pod -n trading-model -l app.kubernetes.io/component=<service-name>
```

## Post-Recovery

After the rollback: health endpoints return 200, the smoke test passes
(`deploy/k8s/scripts/deploy-k8s.sh smoke-test`), alerts resolve, post-mortem
written. Redeploy only once the cause is fixed and CI is green: staging first
(watch it 30 minutes), then production, with a canary for major changes. `deploy.yml` verifies the release and rolls back
by itself ([DEPLOY.md](../../deployment/DEPLOY.md), "Release verification").
