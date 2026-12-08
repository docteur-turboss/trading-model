#!/usr/bin/env bash
# scripts/fetch-offsite.sh against a real S3 API: `rclone serve s3` on a
# temporary directory, filled by upload_offsite (backup-lib.sh) the way the
# db-backup CronJob fills the bucket. Covers run selection, the layout read by
# restore-k8s.sh and the refusals. Needs bash, age and rclone >= 1.65 (serve
# s3); backup-test.yml runs it in the backup-tools image:
#   docker build -t backup-tools deploy/backup
#   docker run --rm -v "$PWD:/repo:ro" -w /repo backup-tools bash tests/backup/fetch-offsite.test.sh
set -euo pipefail

# shellcheck source=test-lib.sh
source "$(dirname "$0")/test-lib.sh"
FETCH="$ROOT/scripts/fetch-offsite.sh"
SERVER_PID=""
cleanup() {
	[ -z "$SERVER_PID" ] || kill "$SERVER_PID" 2>/dev/null || true
	rm -rf "$WORK"
}
trap cleanup EXIT

# shellcheck source=../../scripts/backup-lib.sh
source "$ROOT/scripts/backup-lib.sh"

# --- S3 store ----------------------------------------------------------------
PORT=$((20000 + RANDOM % 20000))
mkdir -p "$WORK/s3/backups"
rclone serve s3 --addr "127.0.0.1:${PORT}" --auth-key test,test-secret-key "$WORK/s3" >"$WORK/s3.log" 2>&1 &
SERVER_PID=$!
export AWS_ACCESS_KEY_ID=test AWS_SECRET_ACCESS_KEY=test-secret-key AWS_REGION=us-east-1
export RCLONE_S3_ENDPOINT="http://127.0.0.1:${PORT}" RCLONE_S3_PROVIDER=Other
export BACKUP_S3_BUCKET=s3://backups/staging BACKUP_OFFSITE_LAYOUT=flat
for _ in $(seq 50); do
	RCLONE_S3_ENV_AUTH=true rclone lsd :s3: >/dev/null 2>&1 && break
	sleep 0.2
done
RCLONE_S3_ENV_AUTH=true rclone lsd :s3: >/dev/null 2>&1 || {
	cat "$WORK/s3.log"
	echo "rclone serve s3 did not start"
	exit 1
}
# rclone ignores AWS_REGION (serve s3 accepts any region, a real store does not).
[ "$(AWS_REGION=eu-west-3 offsite_remote s3://b/p)" = ":s3,region=eu-west-3:b/p" ] &&
	pass "the remote carries AWS_REGION" || failed "offsite_remote drops AWS_REGION: $(AWS_REGION=eu-west-3 offsite_remote s3://b/p)"

# --- Backup runs, uploaded with upload_offsite -------------------------------
age_keys key
BACKUP_AGE_RECIPIENTS="$(pub key)" init_encryption
METRICS_FILE=""

# Writes the plaintext `$1`.
plain() {
	printf '%s\n' "$1"
}

# sealed_output <relative path> <content>: encrypted file of the run.
sealed_output() {
	mkdir -p "$BACKUP_DIR/$(dirname "$1")"
	echo "$2" | seal >"$BACKUP_DIR/$1"
	record_output "$BACKUP_DIR/$1"
}
# queue_archives <relative paths...>: each file holds its own path.
queue_archives() {
	local file
	for file in "$@"; do
		sealed_output "$file" "$file"
	done
}

# Writes and uploads run `$1` with the components `$2` (comma separated), the
# way backup-k8s.sh does (write_dump, then write_manifest). `$3`: `nomanifest`
# for a run whose manifest was not written.
backup_run() {
	local ts="$1" part
	BACKUP_DIR="$WORK/local/$ts"
	TIMESTAMP="$ts"
	OUTPUTS=()
	MANIFEST_ENTRIES=()
	mkdir -p "$BACKUP_DIR"/{mongodb/"$ts",mysql,mysql-core,checkpoints,risk,spire}
	IFS=',' read -ra parts <<<"$2"
	for part in "${parts[@]}"; do
		case "$part" in
		mongodb-audit) write_dump "$part" "$BACKUP_DIR/mongodb/$ts/$part.archive.gz.age" plain "$part $ts" ;;
		mysql)
			write_dump mysql "$BACKUP_DIR/mysql/financial_scraper_$ts.sql.gz.age" plain "mysql $ts"
			write_dump mysql-core "$BACKUP_DIR/mysql-core/financial_scraper_$ts.sql.gz.age" plain "mysql-core $ts"
			;;
		checkpoints | risk) write_dump "$part" "$BACKUP_DIR/$part/${part}_$ts.tar.gz.age" plain "$part $ts" ;;
		spire) write_dump spire "$BACKUP_DIR/spire/data_$ts.tar.age" plain "spire tar $ts" ;;
		pitr)
			# PITR starting points (backup-k8s.sh, ADR-0031).
			sealed_output "mongodb/$ts/mongodb-audit.pitr.age" "oplog_ts=1.1"
			sealed_output "mysql/financial_scraper_$ts.pitr.age" "binlog_file=binlog.000002"
			;;
		esac
	done
	BACKUP_FAILURES=0
	[ "${3:-}" = nomanifest ] || write_manifest 2>/dev/null
	upload_offsite 2>/dev/null
	[ "$BACKUP_FAILURES" -eq 0 ] || {
		echo "upload_offsite failed for run $ts"
		exit 1
	}
}

# No run manifest: refused, even with --timestamp.
OLD=2026-10-30_020000
GOOD=2026-10-31_020000
# The mongodb-audit dump failed: upload_offsite never received it.
BROKEN=2026-11-01_020000
# Every dump, but no run manifest: restore-k8s.sh could not check it.
NOMANIFEST=2026-11-02_020000
backup_run "$OLD" mongodb-audit,mysql,checkpoints,spire,risk nomanifest
backup_run "$GOOD" mongodb-audit,mysql,checkpoints,spire,risk,pitr
backup_run "$BROKEN" mysql,checkpoints,spire
backup_run "$NOMANIFEST" mongodb-audit,mysql,checkpoints,spire,risk nomanifest
# Binlog and oplog archives (backup-incremental-k8s.sh): one before GOOD
# (never needed by it), two after.
GOOD_EPOCH="$(stamp_epoch "$GOOD")"
BACKUP_DIR="$WORK/local/archives"
OUTPUTS=()
ARCHIVES_BEFORE="mysql/binlog/uuid-1/binlog.000001_2026-10-30_230000.gz.age
mongodb/oplog/mongodb-audit/$((GOOD_EPOCH - 7200)).1_$((GOOD_EPOCH - 3600)).4.bson.gz.age"
ARCHIVES_AFTER="mongodb/oplog/mongodb-audit/$((GOOD_EPOCH - 60)).1_$((GOOD_EPOCH + 3600)).2.bson.gz.age
mysql/binlog/uuid-1/binlog.000002_${GOOD}.gz.age
mysql/binlog/uuid-1/binlog.000003_2026-10-31_030000.gz.age"
# shellcheck disable=SC2086 # one word per archive
queue_archives $ARCHIVES_BEFORE $ARCHIVES_AFTER
BACKUP_FAILURES=0
upload_offsite 2>/dev/null
# A stray plaintext file in the bucket is never fetched.
echo "plaintext" >"$WORK/s3/backups/staging/mysql/financial_scraper_${BROKEN}.sql"

# Runs fetch-offsite.sh with `$@`, output in $WORK/out.
fetch() {
	bash "$FETCH" "$@" >"$WORK/out" 2>&1
}
said() { grep -q -- "$1" "$WORK/out"; }
# refused <message> <fetch args...>: exit status not 0, with this message.
refused() {
	local message="$1"
	shift
	! fetch "$@" && said "$message"
}
# fetched <dir> <expected files> <fetch args...>: exactly these files.
fetched() {
	local dir="$1" want="$2"
	shift 2
	fetch --dest "$dir" "$@" && [ "$(files "$dir")" = "$want" ]
}
on_failure() { indent "$(cat "$WORK/out")"; }

echo "latest complete run"
DEST="$WORK/fetched-latest"
check "exit 0" fetch --dest "$DEST"
expected="checkpoints/checkpoints_${GOOD}.tar.gz.age
manifests/manifest_${GOOD}.json.age
mongodb/${GOOD}/mongodb-audit.archive.gz.age
mysql/financial_scraper_${GOOD}.sql.gz.age
risk/risk_${GOOD}.tar.gz.age
spire/data_${GOOD}.tar.age"
check "the newest complete run (${GOOD}) and its manifest are fetched, not ${BROKEN} (a dump missing) nor ${NOMANIFEST} (no manifest)" \
	test "$(files "$DEST")" = "$expected"
same=true
while read -r file; do
	cmp -s "$DEST/$file" "$WORK/local/$GOOD/$file" || same=false
done <<<"$expected"
check "fetched files are byte-identical to the uploaded ones" "$same"
readable_without_key() { gunzip -t <"$DEST/mysql/financial_scraper_${GOOD}.sql.gz.age" 2>/dev/null; }
check "fetched files stay encrypted (nothing decrypted, no plaintext written)" not readable_without_key
# restore-k8s.sh lookups (backup-lib.sh): run manifest, then size and sha256.
restore_lookup() {
	(
		export BACKUP_AGE_IDENTITY="$WORK/key.txt"
		BACKUP_DIR="$1" RESTORE_TIMESTAMP="$2"
		resolve_and_verify "$3" >/dev/null 2>&1 && echo "$RESOLVED_FILE"
	)
}
layout=true
for key in mongodb-audit mysql checkpoints spire risk; do
	for ts in latest "$GOOD"; do
		resolved="$(restore_lookup "$DEST" "$ts" "$key")" || resolved=""
		case "$resolved" in
		"$DEST"/*"$GOOD"*) ;;
		*) layout=false ;;
		esac
	done
done
check "restore-k8s.sh finds every component of ${GOOD} through its manifest, checksums verified" "$layout"
check "prints the restore command" said "restore-k8s.sh --timestamp ${GOOD}"

echo "--timestamp"
check "a run without manifest is refused even with --timestamp" \
	refused "manifests/manifest_${OLD}" --dest "$WORK/fetched-old" --timestamp "$OLD"
incomplete_refused() {
	refused "incomplete" --dest "$WORK/fetched-broken" --timestamp "$BROKEN" &&
		said "mongodb-audit.archive.gz.age" &&
		[ ! -e "$WORK/fetched-broken" ]
}
check "exit 1 on an incomplete run, naming the missing file, nothing copied" incomplete_refused
check "exit 1 on a run absent from the bucket" \
	refused "No run 2020-01-01_000000" --dest "$WORK/fetched-none" --timestamp 2020-01-01_000000
check "exit 1 on a malformed timestamp" not fetch --dest "$WORK/fetched-bad" --timestamp latest

echo "--components"
check "a run complete for the requested components is enough (${BROKEN} for mysql,spire)" \
	fetched "$WORK/fetched-mysql" "manifests/manifest_${BROKEN}.json.age
mysql/financial_scraper_${BROKEN}.sql.gz.age
spire/data_${BROKEN}.tar.age" --components mysql,spire
check "exit 1 on an unknown component" not fetch --dest "$WORK/fetched-unknown" --components mysql,postgres

echo "--pitr"
check "exit 1 with --pitr on a run without starting points (taken before ADR-0031)" \
	refused "financial_scraper_${OLD}.pitr.age" --dest "$WORK/fetched-pitr" --pitr --timestamp "$OLD"
expected="$(printf '%s\n' "checkpoints/checkpoints_${GOOD}.tar.gz.age" \
	"mongodb/${GOOD}/mongodb-audit.archive.gz.age" "mongodb/${GOOD}/mongodb-audit.pitr.age" \
	"manifests/manifest_${GOOD}.json.age" \
	"mysql/financial_scraper_${GOOD}.pitr.age" "mysql/financial_scraper_${GOOD}.sql.gz.age" \
	"risk/risk_${GOOD}.tar.gz.age" "spire/data_${GOOD}.tar.age"; echo "$ARCHIVES_AFTER")"
expected="$(sort <<<"$expected" | grep .)"
pitr_fetched() {
	fetched "$WORK/fetched-pitr" "$expected" --pitr &&
		said "restore-k8s.sh --until"
}
check "the run, its starting points and only the archives that can follow it (${GOOD}) are fetched" pitr_fetched
check "--pitr --components mysql leaves the oplog archives out" \
	fetched "$WORK/fetched-pitr-mysql" "$(printf '%s\n' \
		"manifests/manifest_${GOOD}.json.age" \
		"mysql/binlog/uuid-1/binlog.000002_${GOOD}.gz.age" "mysql/binlog/uuid-1/binlog.000003_2026-10-31_030000.gz.age" \
		"mysql/financial_scraper_${GOOD}.pitr.age" "mysql/financial_scraper_${GOOD}.sql.gz.age")" --pitr --components mysql

echo "--dry-run"
dry_run() {
	fetch --dest "$WORK/fetched-dry" --dry-run &&
		[ ! -e "$WORK/fetched-dry" ] &&
		[ "$(grep -c "Would fetch" "$WORK/out")" = 6 ] &&
		said "$GOOD"
}
check "lists the 6 files of ${GOOD} (manifest included) and copies nothing" dry_run

echo "--tier (BACKUP_OFFSITE_LAYOUT=tiered)"
TIERED=2026-11-02_030000
TIERED_EPOCH="$(stamp_epoch "$TIERED")"
BACKUP_S3_BUCKET=s3://backups/tiered BACKUP_OFFSITE_LAYOUT=tiered backup_run "$TIERED" mongodb-audit,mysql,checkpoints,spire,risk,pitr
# The incremental job (backup-incremental-cronjob.yaml) uploads tiered too:
# its archives go under daily/ only, next to the dumps and .pitr files.
BACKUP_DIR="$WORK/local/tiered-archives"
OUTPUTS=()
TIERED_ARCHIVES="mysql/binlog/uuid-2/binlog.000010_${TIERED}.gz.age
mongodb/oplog/mongodb-audit/$((TIERED_EPOCH - 60)).1_$((TIERED_EPOCH + 3600)).1.bson.gz.age"
# shellcheck disable=SC2086
queue_archives $TIERED_ARCHIVES
BACKUP_FAILURES=0
BACKUP_S3_BUCKET=s3://backups/tiered BACKUP_OFFSITE_LAYOUT=tiered upload_offsite 2>/dev/null
long_tiers="$(cd "$WORK/s3/backups/tiered" && find weekly monthly -type f | sort)"
long_tiers_only() {
	[ "$BACKUP_FAILURES" -eq 0 ] &&
		! grep -qE '\.pitr\.age$|/binlog/|/oplog/|/mysql/' <<<"$long_tiers" &&
		[ "$(grep -c . <<<"$long_tiers")" = 6 ]
}
check "weekly/ and monthly/ hold the audit dump, the mysql-core dump and the manifest only: no full mysql, no .pitr, no binlog / oplog archive" long_tiers_only
export BACKUP_S3_BUCKET=s3://backups/tiered
daily_default() {
	fetch --dest "$WORK/fetched-tiered" &&
		[ "$(find "$WORK/fetched-tiered" -type f | grep -c "$TIERED")" = 6 ] &&
		[ -f "$WORK/fetched-tiered/mysql/financial_scraper_${TIERED}.sql.gz.age" ]
}
check "a tiered bucket is read from daily/ by default, in the layout restore-k8s.sh reads" daily_default
daily_pitr() {
	fetch --dest "$WORK/fetched-tiered-pitr" --pitr &&
		[ "$(files "$WORK/fetched-tiered-pitr" | grep -E '/(binlog|oplog)/')" = "$(sort <<<"$TIERED_ARCHIVES")" ] &&
		[ "$(files "$WORK/fetched-tiered-pitr" | grep -c '\.pitr\.age$')" = 2 ]
}
check "--pitr on a tiered bucket fetches the run, its starting points and the archives, all from daily/" daily_pitr
check "--tier monthly --components mysql-core fetches the monthly MySQL dump and its manifest" \
	fetched "$WORK/fetched-monthly" "manifests/manifest_${TIERED}.json.age
mysql-core/financial_scraper_${TIERED}.sql.gz.age" --tier monthly --components mysql-core
AUDIT_DIR="$WORK/fetched-monthly-audit"
monthly_audit() {
	fetched "$AUDIT_DIR" "manifests/manifest_${TIERED}.json.age
mongodb/${TIERED}/mongodb-audit.archive.gz.age" --tier monthly --components mongodb-audit &&
		said "restore-k8s.sh --timestamp ${TIERED} --components mongodb-audit"
}
check "--tier monthly --components mongodb-audit fetches the audit trail alone, with its manifest" monthly_audit
weekly_long() {
	fetch --dest "$WORK/fetched-weekly-long" --tier weekly --components mongodb-audit,mysql-core &&
		[ "$(files "$WORK/fetched-weekly-long" | grep -c .)" = 3 ]
}
check "--tier weekly --components mongodb-audit,mysql-core fetches both long-term dumps" weekly_long
check "exit 1 on the monthly tier for every component, suggesting --components mongodb-audit,mysql-core" \
	refused "try --components mongodb-audit,mysql-core" --dest "$WORK/fetched-monthly-all" --tier monthly
check "exit 1 with --pitr on the monthly tier (no .pitr there)" \
	not fetch --dest "$WORK/fetched-monthly-pitr" --tier monthly --components mysql --pitr
export BACKUP_S3_BUCKET=s3://backups/staging
check "exit 1 on an unknown tier" not fetch --dest "$WORK/fetched-badtier" --tier yearly

echo "restore-k8s.sh: the audit trail alone, from the monthly tier"
# kubectl is a stub that records the commands it gets (as in pitr-chain.test.sh).
STUB="$WORK/bin"
stub kubectl <<'STUB_EOF'
#!/usr/bin/env bash
echo "$*" >>"$KUBECTL_LOG"
case " $* " in *" -i "*) cat >/dev/null ;; esac
case "$*" in
*"get pods"*) echo "mongo-0" ;;
*isWritablePrimary*) echo "true" ;;
esac
exit 0
STUB_EOF
export KUBECTL_LOG="$WORK/kubectl.log"
: >"$KUBECTL_LOG"
audit_restored() {
	PATH="$STUB:$PATH" BACKUP_DIR="$AUDIT_DIR" BACKUP_AGE_IDENTITY="$WORK/key.txt" \
		bash "$ROOT/scripts/restore-k8s.sh" --timestamp "$TIERED" --components mongodb-audit >"$WORK/out" 2>&1 &&
		[ "$(grep -c 'mongorestore --quiet --gzip --archive --drop --oplogReplay' "$KUBECTL_LOG")" -eq 1 ] &&
		said "MongoDB restore complete: mongodb-audit" &&
		said "Checksum verified" &&
		! said "Starting MongoDB restore (mongodb "
}
check "--components mongodb-audit restores the monthly audit dump alone (checksum verified, exit 0)" audit_restored
unset KUBECTL_LOG
echo "off-site catch-up of the incremental archives"
# backup-incremental-k8s.sh: run N cannot reach the store, run N+1 can. Run
# N+1 must send N's archive too (record_incremental_archives), or the chain
# off-site keeps a hole the next alert-free hour hides.
BACKUP_DIR="$WORK/local/catchup"
CATCHUP=s3://backups/catchup
OUTPUTS=()
queue_archives mysql/binlog/uuid-9/binlog.000001_2026-11-01_013000.gz.age mongodb/oplog/mongodb-audit/1000.1_2000.1.bson.gz.age
# One quick failure instead of rclone's retries.
export RCLONE_LOW_LEVEL_RETRIES=1 RCLONE_RETRIES=1 RCLONE_CONTIMEOUT=2s
BACKUP_FAILURES=0
BACKUP_S3_BUCKET="$CATCHUP" RCLONE_S3_ENDPOINT="http://127.0.0.1:1" \
	upload_offsite >/dev/null 2>&1
on_failure() { indent "off-site holds: $(files "$WORK/s3/backups/catchup")"; }
store_down() { [ "$BACKUP_FAILURES" -gt 0 ] && [ ! -e "$WORK/s3/backups/catchup" ]; }
check "run N: the store is unreachable, the copy fails (offsite 0), nothing off-site" store_down
OUTPUTS=()
queue_archives mysql/binlog/uuid-9/binlog.000002_2026-11-01_023000.gz.age mongodb/oplog/mongodb-audit/2000.1_3000.1.bson.gz.age
record_incremental_archives
BACKUP_FAILURES=0
BACKUP_S3_BUCKET="$CATCHUP" upload_offsite >/dev/null 2>&1
copied_to() {
	[ "$BACKUP_FAILURES" -eq 0 ] &&
		[ "$(files "$1")" = "$(files "$2")" ]
}
check "run N+1 copies its own archives and run N's: the off-site chain is complete" copied_to "$WORK/s3/backups/catchup" "$BACKUP_DIR"
mkdir -p "$WORK/catchup-fetched"
RCLONE_S3_ENV_AUTH=true rclone copy "$(offsite_remote "$CATCHUP")" "$WORK/catchup-fetched" 2>/dev/null
chains_complete() {
	binlog_chain "$WORK/catchup-fetched/mysql/binlog/uuid-9" binlog.000001 2026-11-01_020000 >/dev/null 2>&1 &&
		oplog_chain "$WORK/catchup-fetched/mongodb/oplog/mongodb-audit" 1500.1 2500 >/dev/null 2>&1
}
check "the chains fetched back from off-site reach across run N" chains_complete
# Second bucket (BACKUP_S3_SECONDARY_*): same files, same layout, own metric;
# an unreachable one fails the run without touching the primary copy.
SECOND=s3://backups/second
BACKUP_DIR="$WORK/local/catchup"
BACKUP_FAILURES=0
BACKUP_S3_BUCKET="$CATCHUP" BACKUP_S3_SECONDARY_BUCKET="$SECOND" BACKUP_S3_SECONDARY_ENDPOINT="$RCLONE_S3_ENDPOINT" \
	BACKUP_S3_SECONDARY_ACCESS_KEY_ID=test BACKUP_S3_SECONDARY_SECRET_ACCESS_KEY=test-secret-key BACKUP_S3_SECONDARY_REGION=us-east-1 \
	upload_offsite >/dev/null 2>&1
check "second bucket receives the same files as the primary" copied_to "$WORK/s3/backups/second" "$WORK/s3/backups/catchup"
BACKUP_FAILURES=0
BACKUP_S3_BUCKET="$CATCHUP" BACKUP_S3_SECONDARY_BUCKET="$SECOND" BACKUP_S3_SECONDARY_ENDPOINT="http://127.0.0.1:1" \
	upload_offsite >/dev/null 2>&1
check "an unreachable second bucket counts as a failure" test "$BACKUP_FAILURES" -gt 0
BACKUP_DIR="$WORK/local/archives"

echo "refusals"
check "exit 1 when --dest is not empty (runs never mixed)" refused "already holds files" --dest "$DEST"
check "exit 1 without --dest" not fetch
mkdir -p "$WORK/s3/empty"
if BACKUP_S3_BUCKET=s3://empty/staging fetch --dest "$WORK/fetched-empty"; then
	failed "an empty bucket gave a run"
elif [ ! -e "$WORK/fetched-empty" ]; then
	pass "exit 1 on an empty bucket: $(grep -o '✗.*' "$WORK/out" | head -1)"
else
	failed "empty bucket created the destination"
fi
mkdir -p "$WORK/s3/backups/other/mysql"
echo "plaintext" >"$WORK/s3/backups/other/mysql/financial_scraper_${GOOD}.sql"
BACKUP_S3_BUCKET=s3://backups/other check "exit 1 on a prefix holding no encrypted run" \
	refused "No backup run" --dest "$WORK/fetched-norun"
RCLONE_S3_ENDPOINT="http://127.0.0.1:1" check "exit 1 on an unreachable store" \
	refused "Cannot list" --dest "$WORK/fetched-down"
BACKUP_S3_BUCKET="" check "exit 1 without BACKUP_S3_BUCKET" not fetch --dest "$WORK/fetched-nobucket"

echo "verify-backup-key.sh --offsite (issue #327)"
# The key the runs were sealed for decrypts the newest complete run; another
# key does not. The run is fetched into a temporary directory, removed after.
verify() { bash "$ROOT/scripts/verify-backup-key.sh" --identity "$WORK/$1.txt" --offsite >"$WORK/out" 2>&1; }
key_passes() {
	verify key &&
		said "Run: ${GOOD}" &&
		said "Result: PASS (5 component(s) decrypted)"
}
check "the backup key decrypts every component of ${GOOD}, fetched from the bucket" key_passes
age_keys foreign
foreign_fails() { ! verify foreign && said "does not decrypt"; }
check "exit 1 with a key the runs are not sealed for" foreign_fails

echo ""
finish "fetch-offsite tests passed" "fetch-offsite tests FAILED"
