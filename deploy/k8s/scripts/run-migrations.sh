#!/usr/bin/env bash
# Applies the pending MySQL migrations in a namespace through the db-migrate Job.
# The migrations are in the db-migrate image (deploy/migrate, released by
# release.yml): nothing is installed at run time. Used by deploy.yml.
#   MIGRATE_IMAGE=<registry>/db-migrate@sha256:... run-migrations.sh <namespace> [user-only]
# `user-only` provisions the `migrator` user and stops (used by migrate-down).
# The key MYSQL_MIGRATE_PASSWORD must be in Secret trading-model-secrets, which
# deploy.yml applies from the SOPS file of the overlay before this script
# (deploy-release.sh apply-secrets); a missing key stops here with an explicit error.
# MIGRATE_IMAGE pins the image (deploy.yml passes the digest of the release);
# unset, the manifest's ghcr.io/trading-model/db-migrate:latest is used.
set -euo pipefail

NS="${1:?usage: run-migrations.sh <namespace> [user-only]}"
JOBS="$(dirname "${BASH_SOURCE[0]}")/../jobs"

# Jobs run once: drop the previous runs (kept ttlSecondsAfterFinished) so a new
# deploy applies again. The user job is idempotent and runs as root; the
# migrations themselves run as the least-privilege `migrator` user.
# The Job's activeDeadlineSeconds is multiplied by DEPLOY_TIMEOUT_FACTOR like the
# wait-job.sh timeout: otherwise a slow cluster has the Job killed at its base
# deadline while still waited for (issue #760).
# `nowait` (db-index-build, ADR-0088): apply and go on, the build outlasts the deploy; a build still running is left alone.
run_job() { # <job> <manifest> [nowait]
  if [ "${3:-}" = nowait ] && [ -n "$(kubectl get job "$1" -n "$NS" -o jsonpath='{.status.active}' --ignore-not-found)" ]; then
    echo "$1 is still running: left alone"
    return 0
  fi
  kubectl delete job "$1" -n "$NS" --ignore-not-found
  sed "s#ghcr.io/trading-model/db-migrate:latest#${MIGRATE_IMAGE:-ghcr.io/trading-model/db-migrate:latest}#" "$2" |
    awk -v f="${DEPLOY_TIMEOUT_FACTOR:-1}" '/^ *activeDeadlineSeconds: *[0-9]+ *$/ { sub(/[0-9]+ *$/, $2 * f) } 1' |
    kubectl apply -n "$NS" -f -
  [ "${3:-}" = nowait ] && return 0
  bash "$(dirname "${BASH_SOURCE[0]}")/wait-job.sh" "$NS" "$1" "$(awk '$1 == "activeDeadlineSeconds:" { print $2; exit }' "$2")"
}

# Prints the requested field of trading-model-secrets. A missing Secret prints nothing;
# any other read error (RBAC, API) is fatal: it must not pass as "no key" (ADR-0017).
read_secret() {
  local out err
  err=$(mktemp)
  if out=$(kubectl get secret trading-model-secrets -n "$NS" "$@" 2>"$err"); then
    rm -f "$err"; printf '%s' "$out"; return 0
  fi
  if grep -q NotFound "$err"; then rm -f "$err"; return 0; fi
  echo "::error::cannot read Secret trading-model-secrets in $NS: $(cat "$err")" >&2
  rm -f "$err"; return 1
}

require_migrate_password() {
  local v
  v=$(read_secret -o jsonpath='{.data.MYSQL_MIGRATE_PASSWORD}') || exit 1
  [ -n "$v" ] && return 0
  echo "::error::Secret trading-model-secrets has no MYSQL_MIGRATE_PASSWORD: add it to the SOPS file of the overlay (docs/deployment/secrets.md), then rerun."
  exit 1
}

require_migrate_password
# The jobs below mount the client certificate Secrets of cert-manager (issue #767), which the
# overlay (applied after the migrations) would otherwise create too late on an upgrade from a
# release without them: the pod would wait on a missing Secret until the Job deadline.
kubectl apply -n "$NS" -f "$JOBS/../infra/mysql-tls.yaml"
# Waits on the Certificate (cert-manager object), not on its Secret: deploy-app does not read mysql-client-* (issue #2791).
for s in mysql-client-root mysql-client-migrator mysql-client-retention; do
  kubectl wait --for=condition=Ready "certificate/$s" -n "$NS" --timeout=120s || {
    echo "::error::cert-manager did not issue Secret $s (kubectl describe certificate $s -n $NS)"
    exit 1
  }
done

run_job db-migrate-user "$JOBS/migration-user-job.yaml"
[ "${2:-}" = user-only ] && exit 0
run_job db-migrate "$JOBS/migration-job.yaml"
# Again once the tables exist: the `retention` user is granted per table (ADR-0051),
# and on a new database the first run came before the migrations created them.
run_job db-migrate-user "$JOBS/migration-user-job.yaml"
# Last: the indexes are not needed to serve (reads are slower until they exist), so no deploy waits for them.
run_job db-index-build "$JOBS/index-build-job.yaml" nowait
