#!/usr/bin/env bash
# Backup encryption (scripts/backup-lib.sh): age round trip, refusals, and
# the restore scripts finding `*.age` backups. Needs bash and age.
#   bash tests/backup/backup-encryption.test.sh
set -euo pipefail

# shellcheck source=test-lib.sh
source "$(dirname "$0")/test-lib.sh"

# shellcheck source=../../scripts/backup-lib.sh
source "$ROOT/scripts/backup-lib.sh"

age_keys key
RECIPIENT="$(pub key)"

echo "seal / open_backup"
BACKUP_AGE_RECIPIENTS="$RECIPIENT" init_encryption
[ "$AGE_SUFFIX" = ".age" ] && pass "encryption enabled by BACKUP_AGE_RECIPIENTS" || failed "AGE_SUFFIX=$AGE_SUFFIX"
echo "CREATE TABLE market_candles (id INT);" | gzip | seal >"$WORK/dump.sql.gz.age"
readable_without_key() { gunzip -t <"$WORK/dump.sql.gz.age" 2>/dev/null; }
check "the sealed file is not readable without the key" not readable_without_key
check "open_backup decrypts with the private key" \
	test "$(BACKUP_AGE_IDENTITY="$WORK/key.txt" open_backup "$WORK/dump.sql.gz.age" | gunzip)" = "CREATE TABLE market_candles (id INT);"
open_without_identity() (
	unset BACKUP_AGE_IDENTITY
	open_backup "$WORK/dump.sql.gz.age" >/dev/null 2>&1
)
check "an encrypted backup needs BACKUP_AGE_IDENTITY" not open_without_identity

echo "refusals"
# init_with <VAR=value...>: init_encryption with these settings.
init_with() (
	AGE_ARGS=()
	export "$@"
	init_encryption 2>/dev/null
)
check "BACKUP_REQUIRE_ENCRYPTION refuses to run without recipient" \
	not init_with BACKUP_AGE_RECIPIENTS= BACKUP_REQUIRE_ENCRYPTION=true
check "an invalid recipient is rejected before any dump" not init_with BACKUP_AGE_RECIPIENTS=age1notakey
unencrypted_upload_refused() (
	AGE_SUFFIX="" BACKUP_S3_BUCKET="s3://bucket" METRICS_FILE="" OUTPUTS=("x")
	upload_offsite 2>/dev/null
	[ "$BACKUP_FAILURES" -eq 1 ]
)
check "unencrypted backups are never copied off-site" unencrypted_upload_refused
backup_without_recipient() {
	BACKUP_DIR="$WORK/none" BACKUP_REQUIRE_ENCRYPTION=true BACKUP_AGE_RECIPIENTS="" \
		K8S_NAMESPACE=test bash "$ROOT/scripts/backup-k8s.sh" >/dev/null 2>&1
}
check "backup-k8s.sh exits 1 without recipient under BACKUP_REQUIRE_ENCRYPTION" not backup_without_recipient

echo "volume dumps staged by one job, adopted by the next (ADR-0094)"
stub kubectl <<'SH'
#!/usr/bin/env bash
case "$1" in get) echo pod-1 ;; *) echo dump ;; esac
SH
volumes() { PATH="$WORK/bin:$PATH" BACKUP_DIR="$WORK/volumes" BACKUP_AGE_RECIPIENTS="$RECIPIENT" BACKUP_VOLUME_MODE="$1" \
	bash "$ROOT/scripts/backup-k8s.sh" --components checkpoints,risk >/dev/null 2>&1; }
if ! volumes adopt && volumes stage && volumes adopt &&
	[ "$(age -d -i "$WORK/key.txt" "$WORK"/volumes/manifests/*.age | grep -c "\"sha256\":\"$(echo dump | sha256sum | cut -d' ' -f1)\"")" -eq 2 ]; then
	pass "adopt fails without a staged dump, then lists the 2 staged dumps in its manifest"
else
	failed "stage / adopt of the volume dumps"
fi

echo "metrics"
METRICS_FILE="$WORK/metrics/backup.prom"
mkdir -p "$WORK/metrics"
echo 'backup_last_success_timestamp{component="mysql"} 1700000000' >"$METRICS_FILE"
_METRICS_TMP=""
write_metric mysql 0
write_metric redis 1
finalize_metrics 2>/dev/null
check "a failure keeps the previous success timestamp" \
	grep -qx 'backup_last_success_timestamp{component="mysql"} 1700000000' "$METRICS_FILE"
check "backup_encrypted 1 exported" grep -qx 'backup_encrypted 1' "$METRICS_FILE"
check "the metrics file is rewritten, not appended" test "$(grep -c 'component="redis"' "$METRICS_FILE")" -eq 2

echo "off-site copy required"
(
	METRICS_FILE="$WORK/offsite.prom"
	BACKUP_FAILURES=0
	BACKUP_S3_BUCKET="" BACKUP_REQUIRE_OFFSITE=true upload_offsite 2>/dev/null
	finalize_metrics 2>/dev/null
	[ "$BACKUP_FAILURES" -eq 1 ] && grep -qx 'backup_last_status{component="offsite"} 0' "$METRICS_FILE"
) && pass "BACKUP_REQUIRE_OFFSITE=true without bucket fails the run" ||
	failed "a run without off-site copy passed despite BACKUP_REQUIRE_OFFSITE=true"

echo "off-site bucket size"
stub rclone <<'SH'
#!/bin/sh
echo '{"count":3,"bytes":123456}'
SH
(
	PATH="$WORK/bin:$PATH" METRICS_FILE="$WORK/size.prom" BACKUP_S3_BUCKET="s3://b" _METRICS_TMP=""
	: >"$WORK/size.prom.tmp"
	_METRICS_TMP="$WORK/size.prom.tmp"
	write_offsite_size 2>/dev/null
	grep -qx 'backup_offsite_bytes 123456' "$_METRICS_TMP"
) && pass "backup_offsite_bytes published from rclone size" || failed "backup_offsite_bytes missing"

echo "audit anchors to the second bucket"
stub rclone <<'SH'
#!/usr/bin/env bash
src="${@: -2:1}" dest="${@: -1}"
echo "$*" >>"$RCLONE_LOG"
[ "${RCLONE_FAIL:-0}" = 1 ] && exit 1
case "$src" in
*audit-chain-mysql*) mkdir -p "$dest" && echo '{}' >"$dest/1-abc.json" && touch -d '2026-12-30 10:00:00' "$dest/1-abc.json" ;;
*) cp "$src" "$RCLONE_SENT" ;;
esac
SH
anchors() (
	export PATH="$WORK/bin:$PATH" RCLONE_LOG="$WORK/anchors.log" RCLONE_SENT="$WORK/sent" TIMESTAMP="${TS:-2026-12-31_020000}"
	export AUDIT_ANCHOR_BUCKET=anchors METRICS_FILE="" BACKUP_FAILURES=0 RCLONE_FAIL="${1:-0}"
	upload_audit_anchors s3://second/prod offsite-secondary-anchors 2>/dev/null
	echo "$BACKUP_FAILURES"
)
mkdir -p "$WORK/sent"
: >"$WORK/anchors.log"
check "a failed copy does not fail the backup" test "$(anchors 1)" = 0
failed_metric() (
	export METRICS_FILE="$WORK/anc.prom" BACKUP_FAILURES=0 AUDIT_ANCHOR_BUCKET=anchors RCLONE_FAIL=1 _METRICS_TMP=""
	export PATH="$WORK/bin:$PATH" RCLONE_LOG="$WORK/anchors.log" TIMESTAMP=2026-12-31_020000
	upload_audit_anchors s3://second/prod offsite-secondary-anchors 2>/dev/null
	finalize_metrics 2>/dev/null
	grep -qx 'backup_last_status{component="offsite-secondary-anchors"} 0' "$METRICS_FILE"
)
check "the failure shows in the component metric" failed_metric
skipped() (
	export METRICS_FILE="$WORK/skip.prom" BACKUP_FAILURES=0 AUDIT_ANCHOR_BUCKET="" _METRICS_TMP=""
	upload_audit_anchors s3://second/prod offsite-secondary-anchors 2>/dev/null
	finalize_metrics 2>/dev/null
	[ "$BACKUP_FAILURES" = 0 ] && grep -qx 'backup_last_status{component="offsite-secondary-anchors"} 0' "$METRICS_FILE"
)
check "a skipped copy is reported, not silent" skipped
check "anchors read from the anchor bucket, the run succeeds" test "$(anchors)" = 0
check "the send uses --ignore-existing under audit-anchors/" \
	test "$(grep -c ignore-existing "$WORK/anchors.log")" -ge 1 -a "$(grep -c 'audit-anchors' "$WORK/anchors.log")" -ge 1
TS=2026-12-31_140000 anchors >/dev/null
check "a second run the same day sends nothing new" test "$(ls "$WORK/sent" | wc -l)" -eq 1
restored() {
	mkdir -p "$WORK/restored" && BACKUP_AGE_IDENTITY="$WORK/key.txt" open_backup "$WORK/sent/anchors_2026-12-31.tar.age" | tar xf - -C "$WORK/restored" &&
		[ "$(date -r "$WORK/restored/1-abc.json" +%F)" = 2026-12-30 ]
}
check "the sealed tar restores the anchors with their original date (the stub sets it; real rclone copy sets mtime from LastModified)" restored

echo "restore scripts find *.age backups (through the run manifest)"
BACKUPS="$WORK/backups"
mkdir -p "$BACKUPS/mysql" "$BACKUPS/risk" "$BACKUPS/checkpoints"
BACKUP_DIR="$BACKUPS" TIMESTAMP=2026-01-01_020000 OUTPUTS=() MANIFEST_ENTRIES=()
write_dump mysql "$BACKUPS/mysql/financial_scraper_${TIMESTAMP}.sql.gz${AGE_SUFFIX}" sh -c "printf 'CREATE TABLE t (id INT);\n-- Dump completed\n' | gzip" 2>/dev/null
write_dump risk "$BACKUPS/risk/risk_${TIMESTAMP}.tar.gz${AGE_SUFFIX}" echo x 2>/dev/null
write_dump checkpoints "$BACKUPS/checkpoints/checkpoints_${TIMESTAMP}.tar.gz${AGE_SUFFIX}" echo x 2>/dev/null
write_manifest 2>/dev/null
out="$(RESTORE_HELPER_IMAGE=helper:test BACKUP_DIR="$BACKUPS" BACKUP_AGE_IDENTITY="$WORK/key.txt" bash "$ROOT/scripts/restore-k8s.sh" --dry-run \
	--components mysql,risk,checkpoints --timestamp 2026-01-01_020000 2>&1 || true)"
if echo "$out" | grep -q 'financial_scraper_2026-01-01_020000.sql.gz.age' &&
	echo "$out" | grep -q 'risk_2026-01-01_020000.tar.gz.age'; then
	pass "restore-k8s.sh resolves the encrypted files"
else
	failed "restore-k8s.sh did not find the encrypted files:"
	echo "$out" | sed 's/^/      /'
fi

exit "$FAILED"
