#!/usr/bin/env bash
#  Trading Model — Database Restore Script (Kubernetes)
#  Usage:  bash scripts/restore-k8s.sh [--dry-run] [--components mysql,mysql-core,checkpoints,risk]
#          [--timestamp 2025-01-01_120000 | --until 2025-01-01T13:45:00Z]
#          [--no-retention]
#          [--allow-mixed-runs]
#          BACKUP_DIR=/backups RESTORE_TIMESTAMP=2025-01-01_120000
#          BACKUP_AGE_IDENTITY=~/backup-key.txt (to read *.age backups)
#
#  Details: docs/deployment/BACKUP_DR.md, "Restore Procedures". Stop the writers
#  first. Every component and archive is checked before the first write; without
#  --timestamp all components come from ONE run, except checkpoints and risk:
#  each the newest one (at or before --until). Exits 1 when any step fails.

set -euo pipefail

BACKUP_DIR="${BACKUP_DIR:-/backups}"
RESTORE_TIMESTAMP="${RESTORE_TIMESTAMP:-latest}"
DRY_RUN=false
COMPONENTS="mysql,checkpoints,risk"
K8S_NAMESPACE="${K8S_NAMESPACE:-trading-model-staging}"
# Account every kubectl call acts as: an in-cluster restore pod writes Jobs, Pods and
# CronJobs, which the admission policy only accepts from trading-model-deployer (ADR-0011).
if [ -n "${K8S_AS:-}" ]; then kubectl() { command kubectl --as="$K8S_AS" "$@"; }; fi
# In a pod without kubeconfig, --as makes kubectl drop the in-cluster config (client-go
# DeferredLoadingClientConfig: an overridden config is no longer "default") and call
# localhost:8080; an explicit kubeconfig of the pod's own ServiceAccount keeps the API server.
SA_DIR=/var/run/secrets/kubernetes.io/serviceaccount
if [ -n "${K8S_AS:-}" ] && [ -z "${KUBECONFIG:-}" ] && [ -n "${KUBERNETES_SERVICE_HOST:-}" ] && [ -r "$SA_DIR/token" ]; then
  KUBECONFIG="$(mktemp)"
  export KUBECONFIG
  # shortcut: IPv4 service host only (no [] for IPv6), enough for kind and staging-local.
  cat >"$KUBECONFIG" <<EOF
apiVersion: v1
kind: Config
clusters: [{name: in-cluster, cluster: {server: "https://${KUBERNETES_SERVICE_HOST}:${KUBERNETES_SERVICE_PORT:-443}", certificate-authority: ${SA_DIR}/ca.crt}}]
users: [{name: service-account, user: {tokenFile: ${SA_DIR}/token}}]
contexts: [{name: in-cluster, context: {cluster: in-cluster, user: service-account}}]
current-context: in-cluster
EOF
fi
# Helper pod writing the risk and checkpoints volumes; default: resolve_helper_image (issue #323).
RESTORE_HELPER_IMAGE="${RESTORE_HELPER_IMAGE:-}"
RESTORE_FAILURES=0
ALLOW_MIXED_RUNS="${ALLOW_MIXED_RUNS:-false}"
CHECKED=false
# false (--no-retention): keep the rows past their retention (forensics).
RUN_RETENTION=true
# Upper bound for the purge Job (the CronJob allows 4 h: activeDeadlineSeconds).
RETENTION_WAIT="${RETENTION_WAIT:-4h}"

while [[ $# -gt 0 ]]; do
  case "$1" in
    --dry-run) DRY_RUN=true; shift ;;
    --components) COMPONENTS="$2"; shift 2 ;;
    --timestamp) RESTORE_TIMESTAMP="$2"; shift 2 ;;
    --until) RESTORE_UNTIL="$2"; shift 2 ;;
    --allow-mixed-runs) ALLOW_MIXED_RUNS=true; shift ;;
    --no-retention) RUN_RETENTION=false; shift ;;
    *) echo "Unknown option: $1"; exit 1 ;;
  esac
done

# --until: the instant as Unix time, as a backup stamp (to pick the backups
# taken before it) and as mysqlbinlog reads it (UTC).
RESTORE_UNTIL="${RESTORE_UNTIL:-}"
UNTIL_EPOCH=""
UNTIL_STAMP=""
UNTIL_SQL=""
if [ -n "$RESTORE_UNTIL" ]; then
  if [ "$RESTORE_TIMESTAMP" != "latest" ]; then
    echo "--until and --timestamp exclude each other: --until picks the backups itself"
    exit 1
  fi
  if ! UNTIL_EPOCH="$(date -u -d "$RESTORE_UNTIL" +%s 2>/dev/null)"; then
    echo "--until: not a date: ${RESTORE_UNTIL}"
    exit 1
  fi
  if [ "$UNTIL_EPOCH" -gt "$(date -u +%s)" ]; then
    echo "--until: ${RESTORE_UNTIL} is in the future"
    exit 1
  fi
  UNTIL_STAMP="$(date -u -d "@${UNTIL_EPOCH}" +%Y-%m-%d_%H%M%S)"
  UNTIL_SQL="$(date -u -d "@${UNTIL_EPOCH}" '+%Y-%m-%d %H:%M:%S')"
  # shellcheck disable=SC2034 # resolve_backup (backup-lib.sh) skips the runs taken after it
  RESTORE_NOT_AFTER="$UNTIL_STAMP"
fi

fail() { log "✗ $*"; RESTORE_FAILURES=$((RESTORE_FAILURES + 1)); }

# shellcheck source=backup-lib.sh
source "$(dirname "$0")/backup-lib.sh"

pitr_value() {
  open_backup "$1" | pitr_field "$2"
}

# load_chain <who> <kind> <chain command...>: sets the
# caller's `chain` to the archives listed, then decrypts and decompresses
# each, output discarded: a gap, a damaged archive or a wrong key fails here
# (after `fail`), before any data is touched (once: by the check pass).
load_chain() {
  local who="$1" kind="$2" list archive
  shift 2
  if ! list=$("$@"); then
    fail "${who}: cannot restore up to ${UNTIL_SQL} UTC (reason above)"
    return 1
  fi
  mapfile -t chain <<< "$list"
  $CHECKED && return 0
  for archive in "${chain[@]}"; do
    if ! open_backup "$archive" | gunzip -t 2>/dev/null; then
      echo "archive unreadable (key or content): ${archive}" >&2
      fail "${who}: ${kind} archive cannot be read"
      return 1
    fi
  done
}

# Replays binlog archives `$3...` into MySQL pod `$1`, the first one from
# position `$2`, up to --until (excluded). Through the server like any client
# write, without SQL_LOG_BIN=0: the replayed transactions reach the binlog,
# hence the replicas, with new GTIDs (--skip-gtids: the server may still hold
# the original ones, which would make it skip them).
replay_binlogs() {
  local pod="$1" pos="$2"
  shift 2
  local archive args
  for archive in "$@"; do
    args=(--skip-gtids "--stop-datetime=${UNTIL_SQL}")
    [ -n "$pos" ] && args+=("--start-position=${pos}")
    pos=""
    if ! open_backup "$archive" | gunzip | TZ=UTC mysqlbinlog "${args[@]}" - |
      mysql_root_sh "${pod}" 'mysql --user=root'; then
      echo "binlog replay stopped at ${archive}" >&2
      return 1
    fi
  done
}

# Data policy: a restore must not bring back rows past their retention. Runs
# the db-retention CronJob once (same user, secrets and metrics), waits for it.
purge_expired_rows() {
  # `user-only` on an empty volume ran before the audit tables existed: audit-logger cannot start without these grants.
  printf '%s\n' "GRANT SELECT, INSERT ON financial_scraper.audit_events TO 'audit-logger'@'%';" \
    "GRANT SELECT, INSERT, UPDATE ON financial_scraper.audit_chain_state TO 'audit-logger'@'%';" |
    mysql_root_sh "$(mysql_primary_pod)" 'mysql --user=root' ||
    warn "audit-logger grants not applied (no audit-logger user?): run db-migrate-user again"
  # The image of a new volume gave `scraper` ALL on the database (`_` escaped): back to its own tables.
  local t
  {
    for t in market_candles market_tickers market_order_books market_trade_bars signals signal_documents source_quarantine; do
      echo "GRANT SELECT, INSERT, UPDATE ON financial_scraper.${t} TO 'scraper'@'%';"
    done
    echo "REVOKE IF EXISTS ALL PRIVILEGES ON \`financial\\_scraper\`.* FROM 'scraper'@'%';"
  } | mysql_root_sh "$(mysql_primary_pod)" 'mysql --user=root' ||
    warn "scraper rights not limited to its tables: run db-migrate-user again"
  if ! $RUN_RETENTION; then
    warn "--no-retention: rows past their retention stay until the next db-retention run"
    return
  fi
  # `user-only` on an empty volume ran before these tables existed: the retention user has no grant yet.
  for t in market_candles market_tickers market_order_books market_trade_bars signals signal_documents audit_events; do
    echo "GRANT SELECT, DELETE ON financial_scraper.${t} TO 'retention'@'%';"
  done | mysql_root_sh "$(mysql_primary_pod)" 'mysql --user=root' ||
    warn "Retention grants not applied (no retention user?): the purge below may be denied"
  local job
  job="db-retention-post-restore-$(date -u +%Y%m%d%H%M%S)"
  log "Purging rows past their retention (Job ${job})..."
  # The Job has backoffLimit 0: a failed purge must end the wait at once, not after RETENTION_WAIT.
  local wc wf
  if kubectl create job -n "${K8S_NAMESPACE}" "$job" --from=cronjob/db-retention >/dev/null &&
    {
      kubectl wait -n "${K8S_NAMESPACE}" --for=condition=complete "job/${job}" --timeout="${RETENTION_WAIT}" >/dev/null 2>&1 &
      wc=$!
      kubectl wait -n "${K8S_NAMESPACE}" --for=condition=failed "job/${job}" --timeout="${RETENTION_WAIT}" >/dev/null 2>&1 &
      wf=$!
      wait -n "$wc" "$wf"
      kill "$wc" "$wf" 2>/dev/null
      [ "$(kubectl get -n "${K8S_NAMESPACE}" "job/${job}" -o jsonpath='{.status.succeeded}')" = "1" ]
    }; then
    ok "Retention purge complete (${job})"
  else
    kubectl logs -n "${K8S_NAMESPACE}" "job/${job}" --tail=20 2>&1 || true
    fail "Retention purge failed (${job}): expired rows may be back, run it again"
  fi
}

restore_mysql() {
  local key="${1:-mysql}"
  log "Starting MySQL restore (${key})..."
  resolve_and_verify "$key" || return 0
  local file="$RESOLVED_FILE"
  verify_mysql_dump_complete "$file" || return 0

  local pod
  if ! pod=$(mysql_primary_pod); then
    fail "No MySQL pod found"
    return
  fi

  # --until: the binlog archives of the dumped server must reach the instant
  # from the dump's coordinates, unbroken and readable, before anything is
  # dropped. mysqlbinlog runs here (backup-tools image).
  local chain=() pos=""
  if [ -n "$UNTIL_EPOCH" ] && [ "$key" = mysql-core ]; then
    fail "MySQL: mysql-core has no binlog coordinates: --until needs --components mysql"
    return
  elif [ -n "$UNTIL_EPOCH" ]; then
    local meta stamp uuid binlog
    stamp="${file##*/financial_scraper_}"
    stamp="${stamp%%.*}"
    meta=$(backup_file "${BACKUP_DIR}/mysql/financial_scraper_${stamp}.pitr")
    if [ -z "$meta" ]; then
      fail "MySQL: ${file} has no binlog coordinates (taken before ADR-0031): no point-in-time restore from it"
      return
    fi
    if ! uuid=$(pitr_value "$meta" server_uuid) || ! binlog=$(pitr_value "$meta" binlog_file) ||
      ! pos=$(pitr_value "$meta" binlog_pos) || [ -z "$uuid" ] || [ -z "$binlog" ] || [ -z "$pos" ]; then
      fail "MySQL: cannot read the binlog coordinates ${meta} (age key?)"
      return
    fi
    if ! [[ "$binlog" =~ ^[A-Za-z0-9_.-]+[.][0-9]+$ ]] || ! [[ "$pos" =~ ^[0-9]+$ ]]; then
      fail "MySQL: malformed binlog coordinates in ${meta}: no point-in-time restore from it"
      return
    fi
    if ! command -v mysqlbinlog >/dev/null; then
      fail "mysqlbinlog is not installed: run the restore from the backup-tools image"
      return
    fi
    load_chain MySQL "a binlog" binlog_chain "${BACKUP_DIR}/mysql/binlog/${uuid}" "$binlog" "$UNTIL_STAMP" || return 0
    log "MySQL: ${#chain[@]} binlog archive(s) to replay from ${binlog}:${pos}"
  fi

  if $DRY_RUN; then
    warn "[DRY-RUN] Would restore MySQL into ${pod} from ${file}${UNTIL_SQL:+, then its binlogs up to ${UNTIL_SQL} UTC}"
    return
  fi

  if ! open_backup "$file" | gunzip | mysql_root_sh "${pod}" 'mysql --user=root'; then
    fail "MySQL restore failed (${pod})"
    return
  fi
  [ "$key" = mysql ] || warn "MySQL: ${key} does not hold the rows of ${MYSQL_CORE_EXCLUDED_TABLES}: created empty if missing in ${pod}, existing rows left as they were; signals now holds no ${MYSQL_CORE_EXCLUDED_SIGNAL_SOURCE} row"
  if [ "${#chain[@]}" -eq 0 ]; then
    ok "MySQL restore complete (${pod})"
    purge_expired_rows
  elif replay_binlogs "$pod" "$pos" "${chain[@]}"; then
    ok "MySQL restore complete (${pod}), up to ${UNTIL_SQL} UTC"
    purge_expired_rows
  else
    fail "MySQL binlog replay failed (${pod}): the data stopped between the dump and ${UNTIL_SQL} UTC, restore again"
  fi
}

restore_checkpoints() {
  log "Starting checkpoints restore..."
  # Trained agents do not depend on the other stores: the hourly runs count.
  local RESTORE_TIMESTAMP="$REQUESTED_TIMESTAMP"
  resolve_and_verify checkpoints || return 0
  # The volume is emptied first: a newer (corrupted) version must not survive the restore.
  restore_into_volume trader-trainer trainer-checkpoints "$RESOLVED_FILE" 'rm -rf /data/restore.tmp; mkdir /data/restore.tmp
    tar -xzf - -C /data/restore.tmp
    find /data -mindepth 1 -maxdepth 1 ! -name restore.tmp -exec rm -rf {} +
    cp -a /data/restore.tmp/. /data/; rm -rf /data/restore.tmp' || return 0
  ok "Checkpoints restore complete"
}

# restore_into_volume <component> <volume> <file> <script>
# Writes backup <file> into volume <volume> of statefulset <component>: stops
# it, runs <script> (stdin: the plaintext backup) in a helper pod mounting the
# volume at /data as the StatefulSet's user, then starts it again. Returns 0
# once written, 1 after `fail`, 2 in dry-run.
restore_into_volume() {
  local component="$1" volume="$2" file="$3" script="$4"
  local deploy="statefulset/${component}" pod="${component}-restore"
  local claim uid gid
  claim=$(kube get "$deploy" \
    -o jsonpath="{.spec.template.spec.volumes[?(@.name==\"${volume}\")].persistentVolumeClaim.claimName}" 2>/dev/null || true)
  if [ -z "$claim" ]; then
    fail "${component} has no ${volume} volume claim"
    return 1
  fi
  uid=$(kube get "$deploy" -o jsonpath='{.spec.template.spec.securityContext.runAsUser}')
  gid=$(kube get "$deploy" -o jsonpath='{.spec.template.spec.securityContext.runAsGroup}')

  if $DRY_RUN; then
    warn "[DRY-RUN] Would restore ${file} into claim ${claim} of ${component}"
    return 2
  fi

  local plain
  plain=$(mktemp)
  chmod 600 "$plain"
  if ! open_backup "$file" > "$plain"; then
    rm -f "$plain"
    fail "${component} restore failed: cannot read ${file}"
    return 1
  fi

  log "Stopping ${component}..."
  # errexit is off in a function called with `||`: never write under a running service.
  if ! kube scale "$deploy" --replicas=0 >/dev/null; then
    rm -f "$plain"
    fail "${component} restore failed: cannot stop ${deploy}"
    return 1
  fi
  kube wait --for=delete pod -l "app.kubernetes.io/component=${component}" --timeout=120s >/dev/null 2>&1 || true

  kube delete pod "$pod" --ignore-not-found >/dev/null
  kube apply -f - >/dev/null <<EOF
apiVersion: v1
kind: Pod
metadata:
  name: ${pod}
  labels:
    app.kubernetes.io/component: ${pod}
spec:
  restartPolicy: Never
  securityContext:
    runAsNonRoot: true
    runAsUser: ${uid:-1000}
    runAsGroup: ${gid:-1000}
    fsGroup: ${gid:-1000}
    seccompProfile:
      type: RuntimeDefault
  containers:
    - name: restore
      image: ${RESTORE_HELPER_IMAGE}
      imagePullPolicy: IfNotPresent
      command: ["sleep", "600"]
      securityContext:
        allowPrivilegeEscalation: false
        capabilities:
          drop: ["ALL"]
      volumeMounts:
        - name: data
          mountPath: /data
  volumes:
    - name: data
      persistentVolumeClaim:
        claimName: ${claim}
EOF
  local written=false
  if kube wait --for=condition=ready "pod/${pod}" --timeout=120s >/dev/null &&
    kubectl_exec -i "$pod" -- sh -c "set -e; umask 077; ${script}" < "$plain"; then
    written=true
  fi
  rm -f "$plain"
  kube delete pod "$pod" --wait=true >/dev/null 2>&1 || true

  log "Starting ${component}..."
  kube scale "$deploy" --replicas=1 >/dev/null
  if ! $written; then
    fail "${component} restore failed: ${file} was not written (restarted with its previous state)"
    return 1
  fi
  kube rollout status "$deploy" --timeout=180s >/dev/null || {
    fail "${component} is not ready after the restore"
    return 1
  }
}

# state.json and paper-ledger.json together (ADR-0064): the files on the
# volume are replaced only once the whole tar is extracted.
restore_risk() {
  log "Starting risk-execution state restore..."
  # The half-hourly runs count (RPO 1 h): an older state holds stale orders.
  local RESTORE_TIMESTAMP="$REQUESTED_TIMESTAMP"
  resolve_and_verify risk || return 0
  restore_into_volume risk-execution state "$RESOLVED_FILE" 'rm -rf /data/restore.tmp; mkdir /data/restore.tmp
    tar -xzf - -C /data/restore.tmp
    rm -f /data/*.json; mv /data/restore.tmp/*.json /data/; rmdir /data/restore.tmp' || return 0
  ok "risk-execution state restore complete"
}

# Sets RESTORE_HELPER_IMAGE when no override: the image of the `backup`
# container of the db-backup CronJob; refuses (nothing touched) when it cannot
# be read: never a mobile tag during a recovery.
resolve_helper_image() {
  [ -z "$RESTORE_HELPER_IMAGE" ] || return 0
  local img
  img="$(kubectl get cronjob db-backup -n "${K8S_NAMESPACE}"     -o jsonpath='{.spec.jobTemplate.spec.template.spec.containers[?(@.name=="backup")].image}' 2>/dev/null)" || img=""
  if [ -n "$img" ]; then
    RESTORE_HELPER_IMAGE="$img"
  else
    echo "Restore REFUSED: CronJob db-backup not readable in ${K8S_NAMESPACE}; set RESTORE_HELPER_IMAGE to the released image digest (BACKUP_DR.md, step 5)"
    exit 1
  fi
}

# One run for every component (backup-lib.sh select_common_run), before the
# banner prints the timestamp.
parse_parts restore
REQUESTED_TIMESTAMP="$RESTORE_TIMESTAMP"
COMMON=()
for part in "${PARTS[@]}"; do [[ "$part" == @(checkpoints|risk) ]] || COMMON+=("$part"); done
if ! select_common_run ${COMMON[@]+"${COMMON[@]}"}; then
  echo "Restore REFUSED: nothing was touched"
  exit 1
fi

if [[ ",${COMPONENTS}," == *,risk,* || ",${COMPONENTS}," == *,checkpoints,* ]]; then resolve_helper_image; fi

banner "Trading Model — Database Restore (K8s)" "Backup Dir: ${BACKUP_DIR}" \
  "Timestamp: ${RESTORE_TIMESTAMP}" ${RESTORE_UNTIL:+"Until: ${UNTIL_SQL} UTC (point-in-time, excluded)"} \
  "Components: ${COMPONENTS}" ${RESTORE_HELPER_IMAGE:+"Helper image: ${RESTORE_HELPER_IMAGE}"}

# Logs `restore-timing component=<c> seconds=<n>` after each component really
# restored (not in the checking pass): tests/backup/drill-timings.sh reads these
# lines, and an operator sees what each component costs of the RTO.
run_components() {
  local part started
  for part in "${PARTS[@]}"; do
    started=$SECONDS
    case "$part" in
      mysql)       restore_mysql ;;
      mysql-core)  restore_mysql mysql-core ;;
      checkpoints) restore_checkpoints ;;
      risk)        restore_risk ;;
    esac
    $DRY_RUN || log "restore-timing component=${part} seconds=$((SECONDS - started))"
  done
}

# A backup or purge firing during the restore would snapshot a half-restored
# database (it becomes `latest`) or delete rows the binlog replay needs.
# Suspends the CronJobs not already suspended; resume_cronjobs (EXIT trap)
# reactivates only those.
SUSPENDED_CRONJOBS=()
suspend_cronjobs() {
  local cj
  for cj in db-backup db-backup-incremental db-retention; do
    [ "$(kubectl get cronjob "$cj" -n "${K8S_NAMESPACE}" -o jsonpath='{.spec.suspend}' 2>/dev/null)" = true ] && continue
    kubectl patch cronjob "$cj" -n "${K8S_NAMESPACE}" -p '{"spec":{"suspend":true}}' >/dev/null ||
      { echo "Restore REFUSED: cannot suspend CronJob ${cj}; nothing was touched"; exit 1; }
    SUSPENDED_CRONJOBS+=("$cj")
  done
}
resume_cronjobs() {
  local cj
  for cj in ${SUSPENDED_CRONJOBS[@]+"${SUSPENDED_CRONJOBS[@]}"}; do
    kubectl patch cronjob "$cj" -n "${K8S_NAMESPACE}" -p '{"spec":{"suspend":false}}' >/dev/null ||
      warn "CronJob ${cj} still suspended: kubectl patch cronjob ${cj} -p '{\"spec\":{\"suspend\":false}}'"
  done
}

# Check pass (backups, checksums, --until chains, archives decrypted) before
# any write: a late refusal would leave the databases at different instants.
if ! $DRY_RUN; then
  log "Checking every component before touching any data..."
  DRY_RUN=true
  run_components
  DRY_RUN=false
  if [ "$RESTORE_FAILURES" -gt 0 ]; then
    banner "Restore REFUSED: ${RESTORE_FAILURES} check(s) failed, nothing was touched"
    exit 1
  fi
  ok "Every component checked: restoring"
  CHECKED=true
  trap resume_cronjobs EXIT
  suspend_cronjobs
fi
RESTORE_STARTED=$SECONDS
run_components
$DRY_RUN || log "restore-timing component=total seconds=$((SECONDS - RESTORE_STARTED))"

if [ "$RESTORE_FAILURES" -gt 0 ]; then
  banner "Restore FAILED: ${RESTORE_FAILURES} step(s)"
  exit 1
fi
banner "Restore complete!"
