#!/usr/bin/env bash
# deploy/k8s/scripts/run-migrations.sh (issue #422) with a stub kubectl: the
# MYSQL_MIGRATE_PASSWORD guard on a cluster that has the key, one that lacks it
# (explicit error before any Job), `user-only`, and
# the TLS path read on pod mysql-0 (issue #1066); `deploy-k8s.sh migrate-down`
# refuses to run without MIGRATE_IMAGE (issue #3219).
#   bash tests/k8s/run-migrations.test.sh
# shellcheck source=tests/k8s/test-lib.sh
. "$(dirname "$0")/test-lib.sh"
RUN="$ROOT/deploy/k8s/scripts/run-migrations.sh"

stub kubectl <<'STUB'
#!/usr/bin/env bash
echo "$*" >>"$STUB_LOG"
if [ "$1" = apply ] && [ "${*: -1}" = - ]; then cat >>"$STUB_LOG.manifests"; exit 0; fi
if [ "$1" = get ] && [ "$2" = job ]; then exit 1; fi
if [ "$1" = get ] && [ "$2" = statefulset ]; then printf 'mysql-data mysql-tls'; exit 0; fi
if [ "$1" = get ] && [[ "$2" == job/* ]]; then printf "Complete "; exit 0; fi # wait-job.sh: Job done
if [ "$1" = get ] && [ "$2" = secret ] && [[ "$3" == trading-model-secrets ]] && [ -n "${STUB_GET_ERR:-}" ]; then echo "$STUB_GET_ERR" >&2; exit 1; fi
if [ "$1" = get ] && [ "$2" = secret ]; then printf '%s' "${STUB_KEY:-}"; exit 0; fi
exit 0
STUB
export STUB_LOG="$WORK/log"

run() { : >"$STUB_LOG"; : >"$STUB_LOG.manifests"; set +e; OUT=$("$@" 2>&1); RC=$?; set -e; }

STUB_KEY=c2VjcmV0 run bash "$RUN" ns
{ [ $RC = 0 ] && grep -q 'job/db-migrate ' "$STUB_LOG" && grep -q 'job/db-migrate-user ' "$STUB_LOG"; } && ok "key present: both jobs run" || ko "key present"
{ grep -q 'name: db-index-build$' "$STUB_LOG.manifests" && ! grep -q 'job/db-index-build ' "$STUB_LOG"; } && ok "db-index-build applied last, not waited for" || ko "index build job"
{ [ "$(grep -c 'activeDeadlineSeconds: 180$' "$STUB_LOG.manifests")" = 2 ] && grep -q 'activeDeadlineSeconds: 900$' "$STUB_LOG.manifests" && grep -q 'image: ghcr.io/trading-model/db-migrate:latest' "$STUB_LOG.manifests"; } &&
  ok "no DEPLOY_TIMEOUT_FACTOR: base Job deadline, manifest image" || ko "default deadline: $(grep activeDeadlineSeconds "$STUB_LOG.manifests")"

# Issue #760: wait-job.sh waited 180 s x 4 but the Job died at its own 180 s deadline.
STUB_KEY=c2VjcmV0 DEPLOY_TIMEOUT_FACTOR=4 MIGRATE_IMAGE=reg/db-migrate@sha256:abc run bash "$RUN" ns
{ [ $RC = 0 ] && [ "$(grep -c 'activeDeadlineSeconds: 720$' "$STUB_LOG.manifests")" = 2 ] && grep -q 'activeDeadlineSeconds: 3600$' "$STUB_LOG.manifests" && grep -q 'image: reg/db-migrate@sha256:abc' "$STUB_LOG.manifests"; } &&
  ok "DEPLOY_TIMEOUT_FACTOR=4: Job deadline 720 s like the wait, pinned image" || ko "scaled deadline: $(grep activeDeadlineSeconds "$STUB_LOG.manifests")"

STUB_KEY= run bash "$RUN" ns
{ [ $RC = 1 ] && grep -q 'no MYSQL_MIGRATE_PASSWORD' <<<"$OUT" && ! grep -q 'apply\|wait' "$STUB_LOG"; } && ok "key missing: explicit error, no Job" || ko "key missing"

STUB_KEY=c2VjcmV0 run bash "$RUN" ns user-only
{ [ $RC = 0 ] && grep -q 'job/db-migrate-user ' "$STUB_LOG" && ! grep -q 'job/db-migrate ' "$STUB_LOG"; } && ok "user-only: no migration job" || ko "user-only"

STUB_GET_ERR='Error from server (Forbidden): secrets is forbidden' run bash "$RUN" ns
{ [ $RC = 1 ] && grep -q 'cannot read Secret' <<<"$OUT" && ! grep -q '^apply\|job/' "$STUB_LOG"; } && ok "unreadable Secret: fatal, nothing applied" || ko "read error"

STUB_GET_ERR='Error from server (NotFound): secrets "trading-model-secrets" not found' run bash "$RUN" ns
{ [ $RC = 1 ] && grep -q 'no MYSQL_MIGRATE_PASSWORD' <<<"$OUT"; } && ok "Secret NotFound: treated as missing key" || ko "notfound"

# Issue #3219: no default image for a schema rollback.
MIGRATE_IMAGE= run bash "$ROOT/deploy/k8s/scripts/deploy-k8s.sh" migrate-down
{ [ $RC != 0 ] && grep -q 'MIGRATE_IMAGE' <<<"$OUT" && ! grep -qv '^auth can-i' "$STUB_LOG"; } && ok "migrate-down without MIGRATE_IMAGE: refused, cluster untouched" || ko "migrate-down without MIGRATE_IMAGE: $OUT"

exit $FAILED
