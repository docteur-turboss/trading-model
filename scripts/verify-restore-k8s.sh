#!/usr/bin/env bash
#  Trading Model — Post-restore verification (Kubernetes), issue #322
#  Usage:  bash scripts/verify-restore-k8s.sh [--max-candle-age-hours N]
#          K8S_NAMESPACE=trading-model
#          BACKUP_DIR=/backups BACKUP_AGE_IDENTITY=~/key.txt (optional: run
#          manifest checks)
#
#  Run after restore-k8s.sh. Read-only checks, OK or KO each, exit 1 when any
#  KO: docs/deployment/BACKUP_DR.md, "Recovery Verification". No default
#  --max-candle-age-hours: restored data is as old as its backup.

set -euo pipefail

K8S_NAMESPACE="${K8S_NAMESPACE:-trading-model}"
BACKUP_DIR="${BACKUP_DIR:-}"
MAX_CANDLE_AGE_HOURS=""
FAILURES=0

while [[ $# -gt 0 ]]; do
  case "$1" in
    --max-candle-age-hours)
      [[ "${2:-}" =~ ^[0-9]+$ ]] || { echo "--max-candle-age-hours needs an integer"; exit 1; }
      MAX_CANDLE_AGE_HOURS="$2"; shift 2 ;;
    *) echo "Unknown option: $1"; exit 1 ;;
  esac
done

ok()   { log "OK $*"; }
fail() { log "KO $*"; FAILURES=$((FAILURES + 1)); }
warn() { log "!! $*"; }

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
# shellcheck source=backup-lib.sh
source "${SCRIPT_DIR}/backup-lib.sh"

# Field `$2` of the flat JSON object `$1` (no node nor jq needed). Returns 1
# when the field is absent.
json_field() {
  local v
  v="$(printf '%s' "$1" | sed -n "s/.*\"$2\":\(\"[^\"]*\"\|[^,}]*\).*/\1/p")"
  [ -n "$v" ] || return 1
  v="${v#\"}"
  echo "${v%\"}"
}

MYSQL_POD="$(mysql_primary_pod || true)"

# The audit trail is verified by audit-logger's own verifier (ADR-0027):
# chain-cli report exits 1 on a broken chain. audit-logger must be running.
check_audit() {
  local out
  if out="$(kubectl exec -n "${K8S_NAMESPACE}" deploy/audit-logger -c audit-logger -- \
    node services/audit-logger/dist/application/chain-cli.js report 2>&1)"; then
    if grep -q '"head": null' <<<"$out"; then
      fail "audit trail: no event"
    else
      ok "audit trail: chain intact (chain-cli report)"
    fi
  else
    fail "audit trail: chain-cli report failed (broken chain or audit-logger not running): $(grep -m1 '"broken"' <<<"$out" || tail -1 <<<"$out")"
  fi
}

check_candles() {
  local row rows latest
  if [ -z "$MYSQL_POD" ] || ! row="$(mysql_query "$MYSQL_POD" "SELECT COUNT(*), IFNULL(DATE_FORMAT(MAX(timestamp), '%Y-%m-%d %H:%i:%s'), 'none'), IFNULL(TIMESTAMPDIFF(HOUR, MAX(timestamp), UTC_TIMESTAMP()), -1) FROM financial_scraper.market_candles" 2>/dev/null)"; then
    fail "market_candles: cannot be read"
    return
  fi
  local age
  IFS=$'\t' read -r rows latest age <<<"$row"
  if ! [[ "$rows" =~ ^[0-9]+$ ]] || ! [[ "$age" =~ ^-?[0-9]+$ ]]; then
    fail "market_candles: unreadable result: ${row}"
  elif [ "$rows" -le 0 ]; then
    fail "market_candles: empty"
  elif [ -n "$MAX_CANDLE_AGE_HOURS" ] && [ "$age" -gt "$MAX_CANDLE_AGE_HOURS" ]; then
    fail "market_candles: ${rows} rows, latest ${latest} UTC is ${age} h old (limit ${MAX_CANDLE_AGE_HOURS} h)"
  else
    ok "market_candles: ${rows} rows, latest ${latest} UTC"
  fi
}

check_manifest() {
  local manifest content
  if [ -z "$BACKUP_DIR" ] || [ ! -d "${BACKUP_DIR}/manifests" ]; then
    warn "run manifest: BACKUP_DIR not set or without manifests: no count comparison"
    return
  fi
  # Newest run that dumped MySQL: the hourly runs hold checkpoints only.
  while read -r manifest; do
    if ! content="$(open_backup "$manifest" </dev/null 2>/dev/null)"; then
      fail "run manifest: ${manifest} cannot be read (BACKUP_AGE_IDENTITY?)"
      return
    fi
    [[ $content != *'"component":"mysql"'* ]] || break
  done < <(manifests_newest_first)
  [ -n "$manifest" ] || { warn "run manifest: none found: no count comparison"; return; }
  # Restored tables may hold MORE rows than the dump counted (PITR replays later
  # writes), or fewer only if db-retention purged since: a table with fewer
  # rows than the manifest is a partial restore, so it fails.
  local line comp pair name want got compared=0
  while IFS= read -r line; do
    comp="$(json_field "$line" component)" || continue
    for pair in $(printf '%s' "$line" | sed -n 's/.*"rows":{\([^}]*\)}.*/\1/p' | tr -d '"' | tr ',' ' '); do
      name="${pair%%:*}"; want="${pair#*:}"
      [ "$comp" = mysql ] || continue
      got="$(mysql_query "$MYSQL_POD" "SELECT COUNT(*) FROM ${name}" 2>/dev/null || true)"
      compared=1
      if ! [[ "$got" =~ ^[0-9]+$ ]]; then fail "${name}: cannot count rows (manifest ${want})"
      elif [ "$got" -lt "$want" ]; then fail "${name}: ${got} rows, manifest counted ${want}"
      else ok "${name}: ${got} rows (manifest ${want})"; fi
    done
  done <<<"$content"
  [ "$compared" -eq 1 ] || warn "run manifest: $(basename "$manifest") has no row counts (written before #1941): nothing to compare"
}

log "Post-restore verification (namespace ${K8S_NAMESPACE}, read-only)"
check_audit
check_candles
check_manifest

if [ "$FAILURES" -gt 0 ]; then
  log "${FAILURES} check(s) KO"
  exit 1
fi
log "all checks OK"
