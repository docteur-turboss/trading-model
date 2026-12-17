#!/usr/bin/env bash
#  Trading Model — Incremental Backup (Kubernetes): MySQL binlog archives
#  (ADR-0031), the staged trainer checkpoints and risk-execution state (RPO 1 h):
#  docs/deployment/BACKUP_DR.md#point-in-time-archives-adr-0031.
#  Usage:  bash scripts/backup-incremental-k8s.sh [--components mysql,checkpoints,risk]
#          BACKUP_DIR=/backups BACKUP_AGE_RECIPIENTS=age1... BACKUP_S3_BUCKET=s3://...
#          INCREMENTAL_RETENTION_HOURS=72
#  The state is in the archive names only (see backup-lib.sh).
#  Exits 1 when any step fails, a gap in the archives included.

set -euo pipefail

BACKUP_DIR="${BACKUP_DIR:-/backups}"
TIMESTAMP="$(date -u +%Y-%m-%d_%H%M%S)"
COMPONENTS="mysql,checkpoints,risk"
# shellcheck disable=SC2034 # read by backup-lib.sh, sourced below
DRY_RUN=false
INCREMENTAL_RETENTION_HOURS="${INCREMENTAL_RETENTION_HOURS:-72}"
K8S_NAMESPACE="${K8S_NAMESPACE:-trading-model-staging}"
METRICS_FILE="${METRICS_FILE:-}"
# shellcheck disable=SC2034 # read by backup-lib.sh, sourced below
BACKUP_RUN="incremental"

while [[ $# -gt 0 ]]; do
  case "$1" in
    --components) COMPONENTS="$2"; shift 2 ;;
    *) echo "Unknown option: $1"; exit 1 ;;
  esac
done

# shellcheck source=backup-lib.sh
source "$(dirname "$0")/backup-lib.sh"

binlog_stream() {
  kubectl_exec "$1" -c mysql -- cat "$2" | gzip
}

archive_binlogs() {
  log "Archiving MySQL binlogs..."
  local pod
  if ! pod=$(mysql_primary_pod); then
    fail "No MySQL pod found"
    write_metric "mysql-binlog" 0
    return
  fi
  local uuid basename logs
  if ! uuid=$(mysql_query "$pod" 'SELECT @@server_uuid') || [ -z "$uuid" ] ||
    ! basename=$(mysql_query "$pod" 'SELECT @@log_bin_basename') || [ -z "$basename" ] ||
    ! mysql_query "$pod" 'FLUSH BINARY LOGS' >/dev/null ||
    ! logs=$(mysql_query "$pod" 'SHOW BINARY LOGS' | awk '{print $1}'); then
    fail "Cannot read the binary logs of ${pod}"
    write_metric "mysql-binlog" 0
    return
  fi
  # One directory per server: a recreated volume restarts the numbering.
  local dest="${BACKUP_DIR}/mysql/binlog/${uuid}"
  mkdir -p "$dest"
  local last first status=1 count=0
  last=$(binlog_archives "$dest" | tail -1 | awk '{print $1}')
  first=$(echo "$logs" | head -1)
  first=$((10#${first##*.}))
  if [ -n "$last" ] && [ "$first" -gt $((last + 1)) ]; then
    fail "Binlogs $((last + 1)) to $((first - 1)) of ${uuid} were purged before being archived: point-in-time restore is impossible across that gap"
    status=0
  fi
  local file index
  # The last binlog is the one the flush just opened: still being written.
  for file in $(echo "$logs" | sed '$d'); do
    index=$((10#${file##*.}))
    if [ -n "$last" ] && [ "$index" -le "$last" ]; then
      continue
    fi
    local out="${dest}/${file}_${TIMESTAMP}.gz${AGE_SUFFIX}"
    if sealed_write "$out" binlog_stream "$pod" "$(dirname "$basename")/${file}"; then
      record_output "$out"
      count=$((count + 1))
    else
      fail "Archiving binlog ${file} failed"
      status=0
      # Later binlogs would leave a hole behind them: retried next run.
      break
    fi
  done
  [ "$status" -eq 1 ] && ok "MySQL binlogs archived: ${count} file(s) (server ${uuid})"
  write_metric "mysql-binlog" "$status"
}

# backup_pitr_gap per archived store: 1 while its chain is broken after the
# newest daily dump, also on the next runs (BACKUP_DR.md#point-in-time-chain-broken).
report_pitr_gaps() {
  local part dir
  for part in "${PARTS[@]}"; do
    [ "$part" = mysql ] || continue
    # The current server's chain: the newest directory written to.
    dir=$(find "${BACKUP_DIR}/mysql/binlog" -mindepth 1 -maxdepth 1 -type d -printf '%T@ %p\n' 2>/dev/null |
      sort -n | tail -1 | cut -d' ' -f2-)
    if [ -n "$dir" ] && pitr_broken "$dir"; then
      fail "mysql-binlog: the archive chain is broken after the newest daily dump: no point-in-time restore past the break until the next daily dump"
      write_pitr_gap mysql-binlog 1
    else
      write_pitr_gap mysql-binlog 0
    fi
  done
}

prune_incremental() {
  log "Pruning incremental archives older than ${INCREMENTAL_RETENTION_HOURS} h..."
  local dir="${BACKUP_DIR}/mysql/binlog"
  if [ -d "$dir" ]; then
    find "$dir" -type f -name '*.partial' -delete
    # Age from the name, never the mtime (ADR-0032). The newest archive stays:
    # without it the next run cannot see a gap.
    local cutoff stamp path
    cutoff=$(date -u -d "@$(($(date +%s) - INCREMENTAL_RETENTION_HOURS * 3600))" +%Y-%m-%d_%H%M%S)
    find "$dir" -mindepth 1 -maxdepth 1 -type d | while read -r path; do binlog_archives "$path"; done |
      sort -k2,2 -k1,1n | sed '$d' |
      while read -r _ stamp path; do
        if [[ "$stamp" < "$cutoff" ]]; then rm -f "$path"; fi
      done
    find "$dir" -mindepth 1 -type d -empty -delete
  fi
  ok "Old incremental archives pruned"
}

start_run "Trading Model — Incremental Backup (K8s)"

IFS=',' read -ra PARTS <<< "$COMPONENTS"
for part in "${PARTS[@]}"; do
  case "$part" in
    mysql)                   archive_binlogs ;;
    # A run of its own in a manifest, so that resolve_backup picks it.
    checkpoints|risk)        adopt_dump "$part" 1800 ;;
    *)                       fail "Unknown component: ${part}"; write_metric "$part" 0 ;;
  esac
done

# After archiving, so that this run's archives are the newest ones.
prune_incremental
report_pitr_gaps
# Every archive still here, not only this run's: a copy that failed earlier
# is caught up now, so the chain off-site has no hole.
record_incremental_archives
# A failure is counted by write_metric (component "manifest").
write_manifest || true
upload_offsite
finalize_metrics

echo ""
if [ "$BACKUP_FAILURES" -gt 0 ]; then
  fail "${BACKUP_FAILURES} incremental backup step(s) failed"
  exit 1
fi
ok "Incremental backup complete"
