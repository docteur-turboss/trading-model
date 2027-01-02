#!/usr/bin/env bash
# Rotates application secrets of trading-model-secrets, by hand (no CronJob does it).
# Usage: bash scripts/rotate-secrets.sh [--component tokens|mysql|migrator|retention|audit|redis|auto|all]
#   auto     mysql migrator retention audit, then redis for every REDIS_USER (the quarterly workflow)
#   tokens   AUTH_TOKENS           -> api-gateway (only the key API_KEY_NAME is replaced, the others kept;
#            ADR-0059 `name:scopes:secret`). The new key is written to a 0600 file, path logged.
#   all      tokens (mysql only when named)
#   mysql | migrator | retention | audit   MYSQL_PASSWORD (user scraper) / MYSQL_MIGRATE_PASSWORD /
#            MYSQL_RETENTION_PASSWORD / MYSQL_AUDIT_PASSWORD (user audit-logger) without downtime; other database passwords are refused: docs/deployment/secrets.md.
#   redis    REDIS_USER=<audit-logger|trader-trainer|risk-execution|decision-consumer|model-evaluator|admin-interface|exporter>:
#            REDIS_<USER>_PASSWORD, restarts the single redis pod (the message bus pauses until the user's
#            service is back, ADR-0047), then that service. REDIS_INTERNAL_PASSWORD stays manual.
# The new value goes into SECRETS_FILE (SOPS, commit it afterwards), then the Secret is applied.
# Env: DRY_RUN=true (no file change, apply or restart), NAMESPACE, SECRETS_FILE, and the age key
# of the environment for sops (SOPS_AGE_KEY or SOPS_AGE_KEY_FILE).
# K8S_AS (default trading-model-deployer): account every `rollout restart` acts as, the only one the
# admission policy lets write a workload; the caller needs the `impersonate` right on it.

set -euo pipefail

DRY_RUN=${DRY_RUN:-false}
NAMESPACE=${NAMESPACE:-trading-model-staging}
SECRETS_FILE=${SECRETS_FILE:-deploy/k8s/overlays/staging-local/secrets.enc.yaml}
# Gateway API key `name:scopes:secret` (ADR-0059); only the entry named API_KEY_NAME is replaced.
# It keeps its scopes unless API_KEY_SCOPES is set; a new key defaults to `read`. The name must match api-keys.ts.
API_KEY_NAME=${API_KEY_NAME:-op-01}
API_KEY_SCOPES=${API_KEY_SCOPES:-}
K8S_AS=${K8S_AS:-trading-model-deployer}

log() { echo "[rotate-secrets] $(date -u +%Y-%m-%dT%H:%M:%SZ) $*"; }
die() { echo "[rotate-secrets] ERROR: $*" >&2; exit 1; }

# Secret values travel through 0600 files, never argv (visible in ps), removed on exit.
TMP_FILES=()
trap 'rm -f "${TMP_FILES[@]}"' EXIT
tmpfile() { local f; f=$(umask 077; mktemp); TMP_FILES+=("$f"); echo "$f"; }

# Scopes of the rotated key: API_KEY_SCOPES, else those of its live entry, else read.
token_scopes() {
  local entry scopes=$API_KEY_SCOPES
  local IFS=,
  if [ -z "$scopes" ]; then
    for entry in $(sops decrypt --extract '["stringData"]["AUTH_TOKENS"]' "$SECRETS_FILE"); do
      [ "${entry%%:*}" != "$API_KEY_NAME" ] || { scopes=${entry#*:}; scopes=${scopes%:*}; }
    done
  fi
  echo "${scopes:-read}"
}

# Keep every AUTH_TOKENS entry except the one named $API_KEY_NAME, then add the new key ($1).
merge_tokens() {
  local live entry kept=""
  live=$(sops decrypt --extract '["stringData"]["AUTH_TOKENS"]' "$SECRETS_FILE")
  local IFS=,
  for entry in $live; do
    [ -z "$entry" ] || [ "${entry%%:*}" = "$API_KEY_NAME" ] || kept="${kept}${entry},"
  done
  printf '%s%s' "$kept" "$1"
}

# Database steps of rotate_secret: $1 = file holding the new password (fed on stdin, never argv).
ROTATE_MYSQL_USER=scraper # MySQL user being rotated, set by mysql_rotate
PRE_HOOK="" # runs before the Secret is applied: adds the new password, the old one stays valid
POST_HOOK="" # runs after the consumers restarted: removes the old password

mysql_pod() {
  local pod
  pod=$(kubectl get service -n "$NAMESPACE" mysql-primary -o 'jsonpath={.spec.selector.statefulset\.kubernetes\.io/pod-name}')
  [ -n "$pod" ] || die "no pod behind the mysql-primary Service"
  echo "$pod"
}
mysql_alter() { # $1 file, $2 clause ($p = the password read from the file)
  local sql="ALTER USER '$ROTATE_MYSQL_USER'@'%' $2"
  kubectl exec -i -n "$NAMESPACE" "$(mysql_pod)" -c mysql -- sh -c     "IFS= read -r p; echo \"$sql;\" | MYSQL_PWD=\"\$MYSQL_ROOT_PASSWORD\" mysql --user=root" <"$1"
}
mysql_add() {
  # RETAIN CURRENT on a user that already has a secondary password would discard the real old one.
  local has
  has=$(kubectl exec -n "$NAMESPACE" "$(mysql_pod)" -c mysql -- sh -c "MYSQL_PWD=\"\$MYSQL_ROOT_PASSWORD\" mysql --user=root -N -e \"SELECT JSON_EXTRACT(User_attributes,'\\$.additional_password') IS NOT NULL FROM mysql.user WHERE User='$ROTATE_MYSQL_USER' AND Host='%'\"")
  [ -n "$has" ] || die "MySQL user ${ROTATE_MYSQL_USER} does not exist: db-migrate-user did not run or its optional key is absent from the Secret"
  [ "$has" = 0 ] || die "${ROTATE_MYSQL_USER} already has a secondary password (an earlier rotation stopped midway): check which value the live Secret holds, run ALTER USER '${ROTATE_MYSQL_USER}'@'%' DISCARD OLD PASSWORD by hand, then rerun"
  mysql_alter "$1" "IDENTIFIED BY '\$p' RETAIN CURRENT PASSWORD"
}
mysql_discard() { mysql_alter "$1" "DISCARD OLD PASSWORD"; }

# $1 Secret key, $2 random bytes, $3 value prefix, rest: workloads (kind/name) restarted to read the key
rotate_secret() {
  local key="$1" bytes="$2" prefix="$3" deployment
  shift 3
  log "Rotating ${key} (restarts: $*)"
  if [ "$DRY_RUN" = true ]; then
    log "[DRY-RUN] Would: generate ${key}, set it in ${SECRETS_FILE}, apply, restart $*"
    return
  fi

  [ -f "$SECRETS_FILE" ] || die "${SECRETS_FILE} not found: set SECRETS_FILE to the SOPS file of the overlay"
  local plain
  plain=$(sops decrypt "$SECRETS_FILE") || die "${SECRETS_FILE} does not decrypt: SOPS_AGE_KEY of its environment? (docs/deployment/secrets.md)"
  ! grep -q CHANGE_ME <<<"$plain" || die "${SECRETS_FILE} holds CHANGE_ME placeholders (docs/deployment/secrets.md)"

  local new_value entry value_file secret_file
  entry="${prefix}$(openssl rand -hex "$bytes")"
  new_value="$entry"
  if [ "$key" = AUTH_TOKENS ]; then
    entry="${API_KEY_NAME}:$(token_scopes):${entry##*:}"
    new_value=$(merge_tokens "$entry")
    value_file=$(umask 077; mktemp)
    printf '%s\n' "$entry" >"$value_file"
    log "New API key (${API_KEY_NAME}) written to ${value_file} (0600): hand it over, then delete the file"
  fi
  secret_file=$(tmpfile)
  printf '%s' "$new_value" >"$secret_file"
  # JSON string on stdin (values are hex, `name:scopes:secret` and commas): never argv.
  printf '"%s"' "$new_value" | sops set --value-stdin "$SECRETS_FILE" "[\"stringData\"][\"${key}\"]"
  [ -z "$PRE_HOOK" ] || "$PRE_HOOK" "$secret_file"
  sops decrypt "$SECRETS_FILE" | kubectl apply -n "$NAMESPACE" -f -

  for deployment in "$@"; do
    kubectl rollout restart "$deployment" -n "$NAMESPACE" --as="$K8S_AS"
  done
  for deployment in "$@"; do
    kubectl rollout status "$deployment" -n "$NAMESPACE" --timeout=120s
  done
  # Reached only when every consumer is rolled out on the new password.
  [ -z "$POST_HOOK" ] || "$POST_HOOK" "$secret_file"
  log "${key} rotated: commit ${SECRETS_FILE}"
}

mysql_rotate() { # $1 MySQL user, $2 Secret key, rest: workloads restarted
  ROTATE_MYSQL_USER=$1 PRE_HOOK=mysql_add POST_HOOK=mysql_discard rotate_secret "$2" 24 "" "${@:3}"
}

redis_rotate() {
  local user=${REDIS_USER:-}
  [[ "$user" =~ ^(audit-logger|trader-trainer|risk-execution|decision-consumer|model-evaluator|admin-interface|exporter)$ ]] || die "set REDIS_USER to audit-logger, trader-trainer, risk-execution, decision-consumer, model-evaluator, admin-interface or exporter"
  log "The message bus pauses from the redis restart until ${user} is back (the AOF keeps the journal)"
  local key=${user^^}
  rotate_secret "REDIS_${key//-/_}_PASSWORD" 24 "" statefulset/redis
  # The exporter sidecar lives in the redis pod: no service to restart.
  local workload=deployment/${user}
  [[ "$user" =~ ^(trader-trainer|risk-execution)$ ]] && workload=statefulset/${user}
  [ "$DRY_RUN" = true ] || [ "$user" = exporter ] || {
    kubectl rollout restart "$workload" -n "$NAMESPACE" --as="$K8S_AS"
    kubectl rollout status "$workload" -n "$NAMESPACE" --timeout=120s
  }
}

# Quarterly run (secret-rotation.yml): one component at a time, stops at the first failure
# (die exits), only on a healthy staging. tokens and the manual passwords are left out.
rotate_auto() {
  local w c u
  [ "$DRY_RUN" = true ] || for w in $(kubectl get deployment,statefulset -n "$NAMESPACE" -o name); do
    kubectl rollout status "$w" -n "$NAMESPACE" --timeout=60s || die "staging not healthy: ${w}, nothing rotated"
  done
  for c in mysql migrator retention audit; do
    log "auto: starting ${c}"
    rotate_component "$c"
  done
  for u in audit-logger trader-trainer risk-execution decision-consumer model-evaluator admin-interface exporter; do
    log "auto: starting redis ${u}"
    REDIS_USER=$u rotate_component redis
  done
}

rotate_component() {
  case "$1" in
    tokens)
      [[ "$API_KEY_NAME" =~ ^(op-[0-9]{2,4}|svc-[a-z0-9-]{1,32})$ ]] || die "API_KEY_NAME '${API_KEY_NAME}' must match op-[0-9]{2,4} or svc-[a-z0-9-]{1,32}: api-gateway refuses any other name"
      rotate_secret AUTH_TOKENS 24 "${API_KEY_NAME}:${API_KEY_SCOPES}:" deployment/api-gateway ;;
    mysql) mysql_rotate scraper MYSQL_PASSWORD deployment/financial-scraper ;;
    migrator) mysql_rotate migrator MYSQL_MIGRATE_PASSWORD ;;
    retention) mysql_rotate retention MYSQL_RETENTION_PASSWORD ;;
    audit) mysql_rotate audit-logger MYSQL_AUDIT_PASSWORD deployment/audit-logger ;;
    redis) redis_rotate ;;
    *) die "unknown component '$1'" ;;
  esac
}

COMPONENT=all
USAGE="Usage: $0 [--component tokens|mysql|migrator|retention|audit|redis|auto|all]"
if [ $# -gt 0 ]; then
  [ $# -eq 2 ] && [ "$1" = --component ] || { echo "$USAGE" >&2; exit 1; }
  COMPONENT="$2"
fi

case "$COMPONENT" in
  tokens | mysql | migrator | retention | audit | redis) rotate_component "$COMPONENT" ;;
  auto) rotate_auto ;;
  all) rotate_component tokens ;;
  exporter | MYSQL_EXPORTER_PASSWORD)
    die "exporter is not rotated by this script: the sidecar reads the password from an env var, so the rotation restarts the single-pod StatefulSet mysql and stops MySQL for every service. Set it in the SOPS file, apply the Secret and restart mysql in a quiet window, then rerun db-migrate-user (docs/deployment/secrets.md)" ;;
  MYSQL_* | REDIS_*)
    die "this database password is not rotated by this script (Redis: use --component redis with REDIS_USER): follow 'Rotation' in docs/deployment/secrets.md" ;;
  *) echo "$USAGE" >&2; exit 1 ;;
esac
log "Secret rotation complete"
