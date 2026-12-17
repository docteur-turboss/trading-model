#!/usr/bin/env bash
#  Trading Model — Fetch a backup run from the off-site bucket
#  Usage:  bash scripts/fetch-offsite.sh --dest DIR [--timestamp TS] [--tier T] [--pitr] [--dry-run]
#            [--components mysql,mysql-core,checkpoints,risk]
#          BACKUP_S3_BUCKET=s3://bucket/prefix AWS_ACCESS_KEY_ID=... AWS_SECRET_ACCESS_KEY=...
#          RCLONE_S3_ENDPOINT / RCLONE_S3_PROVIDER for a non-AWS store
#
#  Copies ONE run, `*.age` files only, into empty DIR for restore-k8s.sh:
#  docs/deployment/BACKUP_DR.md#from-the-off-site-bucket.

set -euo pipefail

DEST=""
TIMESTAMP=""
DRY_RUN=false
PITR=false
COMPONENTS="mysql,checkpoints,risk"
TIER=""

usage() {
  sed -n 3,6p "$0" | sed 's/^#  //'
}

# shellcheck disable=SC2034 # COMPONENTS is read by parse_components (backup-lib.sh)
while [[ $# -gt 0 ]]; do
  case "$1" in
    --dest) DEST="${2:-}"; shift 2 ;;
    --timestamp) TIMESTAMP="${2:-}"; shift 2 ;;
    --components) COMPONENTS="${2:-}"; shift 2 ;;
    --tier) TIER="${2:-}"; shift 2 ;;
    --pitr) PITR=true; shift ;;
    --dry-run) DRY_RUN=true; shift ;;
    -h|--help) usage; exit 0 ;;
    *) echo "Unknown option: $1"; usage; exit 1 ;;
  esac
done

# shellcheck source=backup-lib.sh
source "$(dirname "$0")/backup-lib.sh"

# Relative paths (inside the bucket prefix) of component `$1` for run `$2`,
# with its PITR starting points when --pitr.
component_files() {
  case "$1" in
    mysql)
      echo "mysql/financial_scraper_$2.sql.gz.age"
      ! $PITR || echo "mysql/financial_scraper_$2.pitr.age"
      ;;
    mysql-core) echo "mysql-core/financial_scraper_$2.sql.gz.age" ;;
    checkpoints|risk) echo "$1/$1_$2.tar.gz.age" ;;
  esac
}

# Binlog archives of LISTING archived at or after run `$1` (--pitr): the
# dump's binlog was still open when it started. restore-k8s.sh --until picks
# the chain.
pitr_archives() {
  local file stamp
  [[ " ${PARTS[*]} " == *" mysql "* ]] || return 0
  grep -E "^mysql/binlog/[^/]+/[^/]+_${TS_PATTERN}\.gz\.age$" <<<"$LISTING" | while read -r file; do
    stamp="$(grep -oE "${TS_PATTERN}\.gz\.age$" <<<"$file")"
    [[ "${stamp%.gz.age}" < "$1" ]] || echo "$file"
  done
}

# Files of the runs after run `$1` that restore-k8s.sh takes on their own
# (checkpoints, risk): each one's newest (none with --timestamp), or with
# --pitr all of them, for restore-k8s.sh --until to pick from.
newer_volume_files() {
  local part ts file
  { [ -z "$TIMESTAMP" ] || $PITR; } || return 0
  for part in "${PARTS[@]}"; do
    [[ "$part" == @(checkpoints|risk) ]] || continue
    while read -r ts; do
      file="$(component_files "$part" "$ts")"
      if [[ "$ts" > "$1" ]] && grep -qxF "$file" <<<"$LISTING" &&
        grep -qxF "manifests/manifest_${ts}.json.age" <<<"$LISTING"; then
        echo "$file manifests/manifest_${ts}.json.age"
      fi
    done <<<"$RUNS" | if $PITR; then cat; else tail -1; fi
  done | tr ' ' '\n' | sort -u
}

# Timestamps of the runs present in the listing on stdin, oldest first.
run_timestamps() {
  grep -oE "^(mysql(-core)?/financial_scraper_${TS_PATTERN}|checkpoints/checkpoints_${TS_PATTERN}|manifests/manifest_${TS_PATTERN})" |
    grep -oE "$TS_PATTERN" | sort -u
}

# Files of run `$1` missing from LISTING for the requested components, run
# manifest included.
missing_files() {
  local part file
  for part in "${PARTS[@]}"; do
    while read -r file; do
      grep -qxF "$file" <<<"$LISTING" || echo "$file"
    done < <(component_files "$part" "$1")
  done
  file="manifests/manifest_$1.json.age"
  grep -qxF "$file" <<<"$LISTING" || echo "$file"
}

if [ -z "$DEST" ] && ! $DRY_RUN; then
  die "--dest is required: the directory to fetch the run into"
fi
check_timestamp "$TIMESTAMP"
case "$TIER" in
  ""|flat|daily|weekly|monthly) ;;
  *) die "--tier must be daily, weekly, monthly or flat, not '${TIER}'" ;;
esac
parse_parts fetch

BUCKET="${BACKUP_S3_BUCKET:-}"
if [ -z "$BUCKET" ]; then
  die "BACKUP_S3_BUCKET is not set: the off-site bucket to fetch from (s3://bucket/prefix)"
fi
need rclone
# Same remote and credentials as upload_offsite (backup-lib.sh).
REMOTE="$(offsite_remote "$BUCKET")"
export RCLONE_S3_ENV_AUTH=true

banner "Trading Model — Fetch Off-site Backup" "Bucket: ${BUCKET}" "Timestamp: ${TIMESTAMP:-latest complete run}"   "Components: ${PARTS[*]}" "Destination: ${DEST:-(dry run)}"

if [ -n "$DEST" ] && [ -d "$DEST" ] && [ -n "$(find "$DEST" -type f -print -quit)" ]; then
  die "${DEST} already holds files: fetch into an empty directory so that runs are never mixed"
fi

log "Listing ${BUCKET}..."
LISTING=""
if ! LISTING="$(rclone lsf -R --files-only "$REMOTE")"; then
  die "Cannot list ${BUCKET}: unreachable, wrong credentials (AWS_*) or RCLONE_S3_ENDPOINT, or no such bucket or prefix"
fi
# Only encrypted files ever leave the cluster (upload_offsite).
LISTING="$(grep -E '\.age$' <<<"$LISTING" || true)"
# Tiered bucket (upload_offsite, BACKUP_OFFSITE_LAYOUT=tiered): one tier only.
if [ -z "$TIER" ]; then
  TIER=flat
  grep -q '^daily/' <<<"$LISTING" && TIER=daily
fi
if [ "$TIER" != flat ]; then
  log "Tier ${TIER}/"
  LISTING="$(sed -n "s|^${TIER}/||p" <<<"$LISTING")"
  REMOTE="$(offsite_remote "${BUCKET%/}/${TIER}")"
fi
RUNS="$(run_timestamps <<<"$LISTING" || true)"
if [ -z "$RUNS" ]; then
  [ "$TIER" = flat ] || die "No backup run in ${BUCKET%/}/${TIER}"
  die "No backup run in ${BUCKET}"
fi

SELECTED=""
while read -r ts; do
  # Half-hourly runs (no MySQL dump) are not candidates for a MySQL restore.
  [[ "${PARTS[*]}" == *mysql* ]] && ! grep -qE "^(mysql|mysql-core)/[^/]*_${ts}\." <<<"$LISTING" && continue
  missing="$(missing_files "$ts")"
  if [ -z "$missing" ]; then
    log "  run ${ts}: complete"
  else
    log "  run ${ts}: incomplete, missing $(tr '\n' ' ' <<<"$missing")"
  fi
  if [ -n "$TIMESTAMP" ]; then
    [ "$ts" = "$TIMESTAMP" ] && [ -z "$missing" ] && SELECTED="$ts"
  elif [ -z "$missing" ]; then
    # Oldest first: the last complete run wins.
    SELECTED="$ts"
  fi
done <<<"$RUNS"

if [ -n "$TIMESTAMP" ] && [ -z "$SELECTED" ]; then
  grep -qxF "$TIMESTAMP" <<<"$RUNS" || die "No run ${TIMESTAMP} in ${BUCKET}"
  die "Run ${TIMESTAMP} is incomplete for ${PARTS[*]}: missing $(missing_files "$TIMESTAMP" | tr '\n' ' ')"
fi
if [ -z "$SELECTED" ]; then
  fail "No complete run (every dump and its run manifest) in ${BUCKET} for ${PARTS[*]}"
  case "$TIER" in
    weekly|monthly) warn "The ${TIER} tier only holds the mysql-core dump (no PITR starting point): try --components mysql-core without --pitr" ;;
  esac
  exit 1
fi

FILES=()
for part in "${PARTS[@]}"; do
  while read -r file; do FILES+=("$file"); done < <(component_files "$part" "$SELECTED")
done
FILES+=("manifests/manifest_${SELECTED}.json.age")
ok "Selected run ${SELECTED} (${#FILES[@]} file(s))"
NEWER=""
while read -r file; do
  [ -n "$file" ] || continue
  FILES+=("$file")
  # Sorted: the manifests come before risk/, the newest one last.
  [[ "$file" != manifests/* ]] || NEWER="$(grep -oE "$TS_PATTERN" <<<"$file")"
done < <(newer_volume_files "$SELECTED")
[ -z "$NEWER" ] || ok "Newer checkpoints/risk state up to run ${NEWER}"
if $PITR; then
  ARCHIVES=0
  while read -r file; do
    [ -n "$file" ] || continue
    FILES+=("$file")
    ARCHIVES=$((ARCHIVES + 1))
  done < <(pitr_archives "$SELECTED")
  if [ "$ARCHIVES" -eq 0 ]; then
    warn "No binlog archive after run ${SELECTED}: restore-k8s.sh --until can only reach the dump itself"
  else
    ok "${ARCHIVES} binlog archive(s) after run ${SELECTED}"
  fi
fi

if $DRY_RUN; then
  for file in "${FILES[@]}"; do warn "[DRY-RUN] Would fetch ${file}"; done
  exit 0
fi

mkdir -p "$DEST"
LIST="$(mktemp)"
trap 'rm -f "$LIST"' EXIT
printf '%s\n' "${FILES[@]}" >"$LIST"
started=$SECONDS
log "Fetching ${#FILES[@]} file(s) into ${DEST}..."
if ! rclone copy --s3-no-check-bucket --files-from "$LIST" "$REMOTE" "$DEST"; then
  die "Fetch from ${BUCKET} failed"
fi
for file in "${FILES[@]}"; do
  if [ ! -s "${DEST}/${file}" ]; then
    die "${file} is missing or empty after the fetch"
  fi
done

echo ""
ok "Run ${SELECTED} fetched in $((SECONDS - started)) s ($(du -sh "$DEST" | cut -f1))"
# No --timestamp: restore-k8s.sh would then skip the newer checkpoints and risk state.
point=""
! $PITR || point="--until <instant, UTC> "
banner "Restore it (writers stopped):" "BACKUP_DIR=${DEST} BACKUP_AGE_IDENTITY=<key file> \\" \
  "  bash scripts/restore-k8s.sh ${point}--components $(IFS=,; echo "${PARTS[*]}")"
