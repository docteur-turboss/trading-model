#!/usr/bin/env bash
# tests/k8s/check-overlays.mjs on a copy whose staging-local SealedSecret holds a placeholder.  bash tests/k8s/check-overlays.test.sh
# shellcheck source=tests/k8s/test-lib.sh
. "$(dirname "$0")/test-lib.sh"
cp -r "$ROOT/deploy" "$ROOT/scripts" "$ROOT/.github" "$ROOT/docker-compose.yml" "$WORK"
mkdir -p "$WORK/services/api-gateway/src/shared" && cp "$ROOT/services/api-gateway/src/shared/public-routes.ts" "$WORK/services/api-gateway/src/shared/"
# The base kustomization builds the ConfigMap financial-scraper-signal-registry from this file (issue #1308).
mkdir -p "$WORK/services/financial-scraper/src/config"
cp "$ROOT/services/financial-scraper/src/config/signal-registry.json" "$WORK/services/financial-scraper/src/config/"
# refused <label> <file under deploy/> <sed expression> <expected error line>:
# on a fresh copy of deploy/.
refused() {
  rm -r "$WORK/deploy" && cp -r "$ROOT/deploy" "$WORK/deploy"
  sed -i "$3" "$WORK/deploy/$2"
  if out="$(cd "$WORK" && node "$ROOT/tests/k8s/check-overlays.mjs" 2>&1)"; then
    ko "$1 accepted"
  elif grep -q "$4" <<<"$out"; then
    ok "$1 refused"
  else
    ko "unexpected failure:"; echo "$out"
  fi
}
refused "staging-local placeholder" k8s/overlays/staging-local/sealed-secrets.yaml \
  's/^\(    MYSQL_PASSWORD: \).*/\1AgCHANGE_ME_RUN_KUBESEAL_Ag==/' \
  '^staging-local: placeholder AgCHANGE_ME for MYSQL_PASSWORD:'
# Issue #1456: a bare-named configMap volume on a database StatefulSet, even one ending in 10 letters.
refused "bare ConfigMap" k8s/infra/mysql.yaml \
  's/^            name: mysql-config$/            name: mysql-entrypoint/' \
  '^staging: StatefulSet mysql mounts ConfigMap mysql-entrypoint by a bare name'
# Issue #1685: a spire-agent newer than the spire-server it talks to.
refused "newer spire-agent" k8s/node-agents/spire-agent.yaml \
  's#spire-agent:1\.[0-9]*\.[0-9]*@#spire-agent:9.0.0@#' \
  '^staging: spire-agent 9.0 is newer than spire-server'
# ADR-0064 §6 (issue #1695): EXECUTION_MODE=live in a base shared with staging.
refused "live outside production" k8s/config/risk-execution.properties \
  's/^EXECUTION_MODE=paper$/EXECUTION_MODE=live/' \
  '^staging: risk-execution-config sets EXECUTION_MODE=live outside production'
# ADR-0064 §10 (issue #2879): risk-execution switched to RollingUpdate would run two writers of its volume.
refused "risk-execution RollingUpdate" k8s/services/risk-execution.yaml \
  's/^    type: Recreate$/    type: RollingUpdate/' \
  '^staging: Deployment risk-execution must stay replicas: 1, strategy Recreate'
exit "$FAILED"
