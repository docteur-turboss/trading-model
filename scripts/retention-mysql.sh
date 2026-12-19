#!/usr/bin/env bash
#  Trading Model — MySQL retention job (ADR-0051, issue #534): batched DELETE
#  of rows past their retention, idempotent. Run daily by the db-retention
#  CronJob: docs/deployment/BACKUP_DR.md#retention-job. Variables:
#  docs/deployment/ENV.md#mysql-retention-job-adr-0051. Exits 1 when any table
#  fails; the others are still purged.
set -euo pipefail

MYSQL_HOST="${MYSQL_HOST:-mysql-primary}"
MYSQL_PORT="${MYSQL_PORT:-3306}"
MYSQL_USER="${MYSQL_USER:-retention}"
MYSQL_DATABASE="${MYSQL_DATABASE:-financial_scraper}"
RETENTION_DAYS="${RETENTION_DAYS:-1827}"
RETENTION_SIGNALS_DAYS="${RETENTION_SIGNALS_DAYS:-$RETENTION_DAYS}"
RETENTION_ORDER_BOOKS_DAYS="${RETENTION_ORDER_BOOKS_DAYS:-$RETENTION_DAYS}"
RETENTION_BATCH_SIZE="${RETENTION_BATCH_SIZE:-10000}"
RETENTION_PAUSE_SECONDS="${RETENTION_PAUSE_SECONDS:-1}"
METRICS_FILE="${METRICS_FILE:-}"

log() { echo "[retention] $*"; }

# A bad value must stop the run before any DELETE (a 0 would purge everything).
require_int() { # <name> <value> <min>
  case "$2" in "" | *[!0-9]*) log "$1 must be an integer, got '$2'" >&2; exit 1 ;; esac
  [ "$2" -ge "$3" ] || { log "$1 must be >= $3, got $2" >&2; exit 1; }
}
require_int RETENTION_DAYS "$RETENTION_DAYS" 1
require_int RETENTION_SIGNALS_DAYS "$RETENTION_SIGNALS_DAYS" 1
require_int RETENTION_ORDER_BOOKS_DAYS "$RETENTION_ORDER_BOOKS_DAYS" 1
require_int RETENTION_BATCH_SIZE "$RETENTION_BATCH_SIZE" 1
require_int RETENTION_PAUSE_SECONDS "$RETENTION_PAUSE_SECONDS" 0

# Table, date column and retention days: explicit, never derived.
TARGETS=(
  "market_candles timestamp ${RETENTION_DAYS}"
  "market_tickers timestamp ${RETENTION_DAYS}"
  "market_order_books timestamp ${RETENTION_ORDER_BOOKS_DAYS}"
  "market_trade_bars timestamp ${RETENTION_DAYS}"
  "signals observed_at ${RETENTION_SIGNALS_DAYS}"
  "signal_documents first_seen_at 90" # ADR-0084: no body, derived signals keep the numbers
  "audit_events expires_at 0" # expiry set by audit-logger from AUDIT_RETENTION_DAYS
)

# Prints the rows deleted by one batch.
purge_batch() { # <table> <column> <days> <limit> [<chain_sequence bound>]
  local cutoff="UTC_TIMESTAMP(3) - INTERVAL $3 DAY" extra="" order=""
  if [ "$1" = audit_events ]; then
    extra="AND \`chain_sequence\` < $5"
    order="ORDER BY \`chain_sequence\`"
  fi
  mysql -h "$MYSQL_HOST" -P "$MYSQL_PORT" -u "$MYSQL_USER" -N -B "$MYSQL_DATABASE" -e \
    "DELETE FROM \`$1\` WHERE \`$2\` < $cutoff $extra $order LIMIT $4;
     SELECT ROW_COUNT();"
}

failures=0
start=$(date +%s)
declare -A deleted
for target in "${TARGETS[@]}"; do
  read -r table column days <<<"$target"
  total=0
  bound=""
  batch=$RETENTION_BATCH_SIZE
  # An order book row is ~5 KB: keep each transaction to a few MB.
  if [ "$table" = market_order_books ] && [ "$batch" -gt 1000 ]; then batch=1000; fi
  if [ "$table" = audit_events ]; then
    # Chain order: only a prefix of chain_sequence may go (a gap breaks the
    # verifier), and expires_at is not monotonic in chain_sequence. A row not
    # expired now stays so during the run: one scan, not one per batch.
    if ! bound=$(mysql -h "$MYSQL_HOST" -P "$MYSQL_PORT" -u "$MYSQL_USER" -N -B "$MYSQL_DATABASE" -e \
      "SELECT COALESCE(MIN(\`chain_sequence\`), 18446744073709551615) FROM \`$table\` WHERE \`$column\` >= UTC_TIMESTAMP(3) - INTERVAL $days DAY"); then
      log "ERROR ${table}: bound query failed" >&2
      failures=$((failures + 1))
      deleted[$table]=0
      continue
    fi
  fi
  while true; do
    if ! rows=$(purge_batch "$table" "$column" "$days" "$batch" "$bound"); then
      log "ERROR ${table}: batch failed after ${total} rows" >&2
      failures=$((failures + 1))
      break
    fi
    total=$((total + rows))
    [ "$rows" -lt "$batch" ] && break
    sleep "$RETENTION_PAUSE_SECONDS"
  done
  deleted[$table]=$total
  log "${table}: ${total} rows older than ${days} days deleted"
done
duration=$(($(date +%s) - start))

if [ -n "$METRICS_FILE" ]; then
  mkdir -p "$(dirname "$METRICS_FILE")"
  now=$(date +%s)
  status=1
  last_success=$now
  if [ "$failures" -gt 0 ]; then
    status=0
    # A failure keeps the previous success time, so the staleness alert fires.
    last_success=$(grep '^retention_last_success_timestamp ' "$METRICS_FILE" 2>/dev/null | awk '{print $2}' | tail -1 || true)
    last_success="${last_success:-0}"
  fi
  {
    for table in "${!deleted[@]}"; do
      echo "retention_last_run_rows_deleted{table=\"${table}\"} ${deleted[$table]}"
    done
    echo "retention_last_success_timestamp ${last_success}"
    echo "retention_last_status ${status}"
    echo "retention_last_run_duration_seconds ${duration}"
  } >"${METRICS_FILE}.tmp"
  mv "${METRICS_FILE}.tmp" "$METRICS_FILE"
fi

[ "$failures" -eq 0 ] || exit 1
