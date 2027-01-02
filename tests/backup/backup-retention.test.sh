#!/usr/bin/env bash
# GFS retention of the backups (scripts/backup-lib.sh, ADR-0032, issue #292):
# 400 days of fake runs (timestamped files + run manifests, some runs failed),
# then checks exactly which files prune_old keeps, with the default policy
# (daily only) and with weekly + monthly tiers, and the off-site tiers
# upload_offsite copies each file to. No age, no bucket: an rclone stub
# records the copies. Needs GNU date (expected sets computed independently).
#   bash tests/backup/backup-retention.test.sh
set -euo pipefail

# shellcheck source=test-lib.sh
source "$(dirname "$0")/test-lib.sh"

# shellcheck source=../../scripts/backup-lib.sh
source "$ROOT/scripts/backup-lib.sh"
# The scenario promotes the `mysql` directory; the default (mysql-core, the
# full mysql dump daily only) is checked in "off-site tiers".
DEFAULT_LONG_COMPONENTS="$RETENTION_LONG_COMPONENTS"
RETENTION_LONG_COMPONENTS="mysql-core mysql"

NOW_DAY="2026-11-03"
NOW="${NOW_DAY}_020000"
DAYS=400
BACKUP_DIR="$WORK/backups"

# Run days, oldest first, with their calendar data from ONE date(1) call
# (independent of gfs_plan's arithmetic): EPOCH (days since 1970-01-01),
# MONDAY (epoch day of the Monday of its ISO week), MONTH (year*12+month-1).
declare -A EPOCH=() MONDAY=() MONTH=()
RUN_DAYS=()
for ((i = DAYS - 1; i >= 0; i--)); do echo "${NOW_DAY} -${i} days"; done >"$WORK/dates"
while read -r d secs dow; do
	RUN_DAYS+=("$d")
	EPOCH[$d]=$((secs / 86400))
	MONDAY[$d]=$((secs / 86400 - dow + 1))
	MONTH[$d]=$((10#${d:0:4} * 12 + 10#${d:5:2} - 1))
done < <(date -u -f "$WORK/dates" +'%Y-%m-%d %s %u')
TODAY="${EPOCH[$NOW_DAY]}"
CHECKPOINTS_STOP="${RUN_DAYS[$((DAYS - 1 - 45))]}"

# Failures of the scenario:
#  - mysql fails on the 1st and the 2nd of every odd month (no file): its
#    monthly backup moves to the 3rd;
#  - every 10th run is killed before its manifest (files, no manifest): never
#    complete, never promoted;
#  - checkpoints stop being backed up 45 days ago: the guard keeps its last
#    complete run.
mysql_failed() {
	local m=$((10#${1:5:2}))
	[ $((m % 2)) -eq 1 ] && { [ "${1:8:2}" = 01 ] || [ "${1:8:2}" = 02 ]; }
}
no_manifest() { [ $((EPOCH[$1] % 10)) -eq 0 ]; }

# Sets P to the relative path of component `$2` for run day `$1`, as
# backup-k8s.sh names it (empty when the dump failed).
component_path() {
	local d="$1" ts="${1}_020000"
	P=""
	case "$2" in
	mysql-core) P="mysql-core/financial_scraper_${ts}.sql.gz.age" ;;
	mysql) mysql_failed "$d" || P="mysql/financial_scraper_${ts}.sql.gz.age" ;;
	checkpoints) [[ "$d" > "$CHECKPOINTS_STOP" ]] || P="checkpoints/checkpoints_${ts}.tar.gz.age" ;;
	risk) P="risk/risk_${ts}.tar.gz.age" ;;
	esac
}
EXTRA_DAYS=("${RUN_DAYS[$((DAYS - 1 - 10))]}" "${RUN_DAYS[$((DAYS - 1 - 2))]}")
COMPONENTS=(mysql-core mysql checkpoints risk)

# Point-in-time recovery files (ADR-0031), written when WITH_PITR=true: a
# `.pitr` starting point next to each full MySQL dump, and binlog archives,
# which backup-incremental-k8s.sh prunes itself (72 h).
WITH_PITR=false
# Sets Q to the `.pitr` file of dump P (empty for the other components).
pitr_path() {
	Q=""
	case "$P" in
	mysql/*) Q="${P%.sql.gz.age}.pitr.age" ;;
	esac
}
# Archives: an old binlog (its name carries a timestamp, 200 days old), one
# newer than every dump (would become mysql's newest file).
ARCHIVES="mysql/binlog/uuid-1/binlog.000001_2025-04-17_013000.gz.age
mysql/binlog/uuid-1/binlog.000002_${NOW_DAY}_033000.gz.age"

build_tree() {
	rm -rf "$BACKUP_DIR"
	mkdir -p "$BACKUP_DIR"/{mysql-core,mysql,checkpoints,risk,manifests,metrics}
	local d c
	for d in "${RUN_DAYS[@]}"; do
		for c in "${COMPONENTS[@]}"; do
			component_path "$d" "$c"
			[ -z "$P" ] || echo x >"$BACKUP_DIR/$P"
			if $WITH_PITR && [ -n "$P" ]; then
				pitr_path
				[ -z "$Q" ] || echo x >"$BACKUP_DIR/$Q"
			fi
		done
		no_manifest "$d" || echo '{}' >"$BACKUP_DIR/manifests/manifest_${d}_020000.json.age"
	done
	# A second volume copy of the day (every 30 min): kept within 3 days only.
	for d in "${EXTRA_DAYS[@]}"; do echo x >"$BACKUP_DIR/risk/risk_${d}_023500.tar.gz.age"; done
	echo "backup_last_run_timestamp 1" >"$BACKUP_DIR/metrics/backup.prom"
	touch -d '2025-01-01' "$BACKUP_DIR/metrics/backup.prom"
	# A file without timestamp in its name: only its mtime tells its age.
	echo x >"$BACKUP_DIR/risk/old-copy.json.age"
	touch -d "${NOW_DAY} -60 days" "$BACKUP_DIR/risk/old-copy.json.age"
	echo x >"$BACKUP_DIR/risk/recent-copy.json.age"
	if $WITH_PITR; then
		local f
		while read -r f; do
			mkdir -p "$BACKUP_DIR/$(dirname "$f")"
			echo x >"$BACKUP_DIR/$f"
			touch -d "${NOW_DAY} -200 days" "$BACKUP_DIR/$f"
		done <<<"$ARCHIVES"
	fi
	# An orphan .partial of a killed run.
	echo x >"$BACKUP_DIR/mysql/financial_scraper_${NOW_DAY}_010000.sql.gz.age.partial"
	touch -d "${NOW_DAY} -2 days" "$BACKUP_DIR/mysql/financial_scraper_${NOW_DAY}_010000.sql.gz.age.partial"
}

# Expected surviving files for weekly `$1` weeks and monthly `$2` months.
expected() {
	local weeks="$1" months="$2" d c age keep
	local now_monday="${MONDAY[$NOW_DAY]}" now_month="${MONTH[$NOW_DAY]}"
	declare -A firstw=() firstm=() lastdone=() keptday=()
	for d in "${RUN_DAYS[@]}"; do
		no_manifest "$d" && continue
		for c in "${COMPONENTS[@]}"; do
			component_path "$d" "$c"
			[ -n "$P" ] || continue
			lastdone[$c]="$d"
			[ -n "${firstw[$c:${MONDAY[$d]}]:-}" ] || firstw[$c:${MONDAY[$d]}]="$d"
			[ -n "${firstm[$c:${MONTH[$d]}]:-}" ] || firstm[$c:${MONTH[$d]}]="$d"
		done
	done
	for d in "${RUN_DAYS[@]}"; do
		age=$((TODAY - EPOCH[$d]))
		for c in "${COMPONENTS[@]}"; do
			component_path "$d" "$c"
			[ -n "$P" ] || continue
			keep=false
			if [ "$age" -le 30 ] || [ "${lastdone[$c]}" = "$d" ]; then
				keep=true
			elif ! no_manifest "$d" && { [ "$c" = mysql ] || [ "$c" = mysql-core ]; }; then
				[ "${firstw[$c:${MONDAY[$d]}]}" = "$d" ] &&
					[ $(((now_monday - MONDAY[$d]) / 7)) -lt "$weeks" ] && keep=true
				[ "${firstm[$c:${MONTH[$d]}]}" = "$d" ] &&
					[ $((now_month - MONTH[$d])) -lt "$months" ] && keep=true
			fi
			if $keep; then
				echo "$P"
				keptday[$d]=1
				if $WITH_PITR; then
					pitr_path
					[ -z "$Q" ] || echo "$Q"
				fi
			fi
		done
		if ! no_manifest "$d" && { [ "$age" -le 30 ] || [ -n "${keptday[$d]:-}" ]; }; then
			echo "manifests/manifest_${d}_020000.json.age"
		fi
	done
	echo "risk/risk_${EXTRA_DAYS[1]}_023500.tar.gz.age"
	echo "metrics/backup.prom"
	echo "risk/recent-copy.json.age"
	! $WITH_PITR || echo "$ARCHIVES"
}

# prune_old with weekly `$1` / monthly `$2` (empty: variables unset), then
# compares the surviving files with expected().
check_prune() {
	local label="$1" weeks="$2" months="$3"
	build_tree
	TIMESTAMP="$NOW" RETENTION_DAYS=30
	if [ -n "$weeks" ]; then
		RETENTION_WEEKLY_WEEKS="$weeks" RETENTION_MONTHLY_MONTHS="$months" prune_old 2>/dev/null
	else
		(unset RETENTION_WEEKLY_WEEKS RETENTION_MONTHLY_MONTHS && prune_old 2>/dev/null)
	fi
	files "$BACKUP_DIR" >"$WORK/got"
	expected "${weeks:-0}" "${months:-0}" | sort >"$WORK/want"
	if diff -u "$WORK/want" "$WORK/got" >"$WORK/diff"; then
		pass "${label}: exactly the expected $(wc -l <"$WORK/want" | tr -d ' ') files kept"
	else
		failed "${label}: kept files differ from the policy"
		head -40 "$WORK/diff"
	fi
}

has() { grep -qx "$1" "$WORK/got"; }

echo "default policy (no new variable): 30 days + newest complete run"
check_prune "default" "" ""
check "the newest complete run of a component is kept beyond 30 days" \
	has "checkpoints/checkpoints_${CHECKPOINTS_STOP}_020000.tar.gz.age"
check "beyond 72 h one volume copy per day is kept" not has "risk/risk_${EXTRA_DAYS[0]}_023500.tar.gz.age"
check "within 72 h every volume copy is kept" has "risk/risk_${EXTRA_DAYS[1]}_023500.tar.gz.age"
check "metrics are never pruned" has "metrics/backup.prom"
mtime_fallback() { ! has "risk/old-copy.json.age" && has "risk/recent-copy.json.age"; }
check "files without timestamp fall back to their mtime" mtime_fallback
check "orphan .partial files are deleted" test -z "$(find "$BACKUP_DIR" -name '*.partial')"
old_mysql="$(grep -c '^mysql/' "$WORK/got" || true)"
check "no mysql dump older than 30 days (${old_mysql} kept)" test "$old_mysql" -le 31

echo "GFS: 12 weekly, 60 monthly for mysql-core and mysql"
check_prune "gfs 12w/60m" 12 60
check "a monthly run (first complete of 2025-11, 365 days old) survives" has "mysql/financial_scraper_2025-11-03_020000.sql.gz.age"
third_promoted() {
	! has "mysql/financial_scraper_2026-01-01_020000.sql.gz.age" &&
		! has "mysql/financial_scraper_2026-01-02_020000.sql.gz.age" &&
		has "mysql/financial_scraper_2026-01-03_020000.sql.gz.age"
}
check "a failed run is never promoted: January's monthly is the 3rd" third_promoted
check "long components are promoted (mysql-core kept)" has "mysql-core/financial_scraper_2026-01-01_020000.sql.gz.age"
for d in "${RUN_DAYS[@]}"; do
	if no_manifest "$d" && [ $((TODAY - EPOCH[$d])) -gt 30 ]; then
		if grep -q "_${d}_\|/${d}_" "$WORK/got"; then
			failed "run ${d} (no manifest, older than 30 days) was kept"
		else
			pass "a run without manifest is never promoted (${d})"
		fi
		break
	fi
done

echo "point-in-time files (.pitr, binlog archives) next to the dumps"
WITH_PITR=true
check_prune "default + pitr" "" ""
archives_kept() {
	has "mysql/binlog/uuid-1/binlog.000001_2025-04-17_013000.gz.age"
}
check "binlog archives are left to backup-incremental-k8s.sh, whatever their age" archives_kept
check "a .pitr file goes with its dump" not has "mysql/financial_scraper_${RUN_DAYS[0]}_020000.pitr.age"
check_prune "gfs 12w/60m + pitr" 12 60
pitr_follows() {
	has "mysql/financial_scraper_2025-11-03_020000.pitr.age"
}
check "a .pitr file stays as long as its promoted dump on the volume" pitr_follows
build_tree
TIMESTAMP="$NOW"
plan="$(backup_listing | gfs_plan "$NOW" 30 0 0 "$RETENTION_LONG_COMPONENTS")"
check "gfs_plan never sees the archives (backup_listing leaves them out)" not grep -q '/binlog/' <<<"$plan"
# The newest mysql file of the volume is a binlog archive: without the
# exclusion it would take the guard of a component without complete run.
# Planned in 2027, when every dump is past the daily tier.
rm -f "$BACKUP_DIR"/manifests/*
plan="$(backup_listing | gfs_plan 2027-06-01_020000 30 0 0 "$RETENTION_LONG_COMPONENTS")"
newest_mysql="$(cd "$BACKUP_DIR" && find mysql -maxdepth 1 -name '*.sql.gz.age' | sort | tail -1)"
check "without any manifest, the newest mysql dump (not a binlog) keeps the guard" not grep -qx "D ${newest_mysql}" <<<"$plan"
WITH_PITR=false

# tiers <description> <expected> <got>
tiers() {
	on_failure() { indent "got '$got'"; }
	got="$3"
	check "$1" test "$got" = "$2"
	on_failure() { :; }
}

echo "off-site tiers"
build_tree
TIMESTAMP="$NOW" RETENTION_DAYS=30
OUTPUTS=("mysql-core/financial_scraper_${NOW}.sql.gz.age" "checkpoints/checkpoints_${NOW}.tar.gz.age"
	"mysql/financial_scraper_${NOW}.sql.gz.age" "manifests/manifest_${NOW}.json.age")
# 2026-11-03 is a Tuesday: Monday 2026-11-02 already holds a complete run
# (unless it has no manifest), the 1st of the month too.
check "a short component is daily only" test "$(offsite_tiers "checkpoints/checkpoints_${NOW}.tar.gz.age")" = "daily"
want_audit="daily"
no_manifest 2026-11-02 && ! no_manifest 2026-11-03 && want_audit="daily weekly"
got="$(offsite_tiers "mysql-core/financial_scraper_${NOW}.sql.gz.age")"
check "mid-week, mid-month run of a long component: ${got}" test "$got" = "$want_audit"
# A run on the first day of a new month and week: 2026-12-01 is a Tuesday,
# so make it the first run of its ISO week by removing Monday 2026-11-30.
TIMESTAMP="2026-12-01_020000"
echo x >"$BACKUP_DIR/mysql/financial_scraper_${TIMESTAMP}.sql.gz.age"
echo x >"$BACKUP_DIR/risk/risk_${TIMESTAMP}.tar.gz.age"
echo '{}' >"$BACKUP_DIR/manifests/manifest_${TIMESTAMP}.json.age"
tiers "first complete run of a month and week: daily weekly monthly" "daily weekly monthly" \
	"$(offsite_tiers "mysql/financial_scraper_${TIMESTAMP}.sql.gz.age")"
mkdir -p "$BACKUP_DIR/mysql-core"
echo x >"$BACKUP_DIR/mysql-core/financial_scraper_${TIMESTAMP}.sql.gz.age"
default_tiers() {
	RETENTION_LONG_COMPONENTS="$DEFAULT_LONG_COMPONENTS" offsite_tiers "$1/financial_scraper_${TIMESTAMP}.sql.gz.age"
}
tiers "default policy: the full mysql dump is daily only, mysql-core is promoted" "daily / daily weekly monthly" \
	"$(default_tiers mysql) / $(default_tiers mysql-core)"
rm -r "$BACKUP_DIR/mysql-core"
for f in "mysql/financial_scraper_${TIMESTAMP}.pitr.age" "mysql/binlog/uuid-1/binlog.000009_${TIMESTAMP}.gz.age"; do
	got="$(offsite_tiers "$f")"
	[ "$got" = daily ] || failed "${f}: '${got}', expected daily only"
done
pass "PITR starting points and archives are daily only off-site (useless without the 72 h archives)"
OUTPUTS=("mysql/financial_scraper_${TIMESTAMP}.sql.gz.age" "mysql/financial_scraper_${TIMESTAMP}.pitr.age" "risk/risk_${TIMESTAMP}.tar.gz.age" "manifests/manifest_${TIMESTAMP}.json.age")
tiers "the manifest follows its dumps to every tier" "daily monthly weekly" \
	"$(offsite_tiers "manifests/manifest_${TIMESTAMP}.json.age")"
rm "$BACKUP_DIR/manifests/manifest_${TIMESTAMP}.json.age"
tiers "a run without manifest is daily only off-site" "daily" "$(offsite_tiers "mysql/financial_scraper_${TIMESTAMP}.sql.gz.age")"
echo '{}' >"$BACKUP_DIR/manifests/manifest_${TIMESTAMP}.json.age"

echo "upload_offsite, tiered layout (rclone stub)"
stub rclone <<'STUB'
#!/usr/bin/env bash
list="" dest="${@: -1}"
case " $* " in *" --ignore-existing "*) ;; *) echo "missing --ignore-existing" >>"$RCLONE_LOG" ;; esac
while [ $# -gt 0 ]; do
	[ "$1" = "--files-from" ] && list="$2"
	shift
done
while read -r f; do echo "${dest} ${f}"; done <"$list" >>"$RCLONE_LOG"
STUB
export RCLONE_LOG="$WORK/rclone.log"
# Only the December run on the volume: the catch-up of earlier promoted runs
# is tested on its own below.
find "$BACKUP_DIR" -type f -not -name "*${TIMESTAMP}*" -delete
: >"$RCLONE_LOG"
PATH="$WORK/bin:$PATH" AGE_SUFFIX=".age" BACKUP_S3_BUCKET="s3://bucket/prod" METRICS_FILE="" \
	upload_offsite 2>/dev/null
sort "$RCLONE_LOG" >"$WORK/copies"
cat >"$WORK/want-copies" <<EOF
:s3:bucket/prod/daily manifests/manifest_${TIMESTAMP}.json.age
:s3:bucket/prod/daily mysql/financial_scraper_${TIMESTAMP}.pitr.age
:s3:bucket/prod/daily mysql/financial_scraper_${TIMESTAMP}.sql.gz.age
:s3:bucket/prod/daily risk/risk_${TIMESTAMP}.tar.gz.age
:s3:bucket/prod/monthly manifests/manifest_${TIMESTAMP}.json.age
:s3:bucket/prod/monthly mysql/financial_scraper_${TIMESTAMP}.sql.gz.age
:s3:bucket/prod/weekly manifests/manifest_${TIMESTAMP}.json.age
:s3:bucket/prod/weekly mysql/financial_scraper_${TIMESTAMP}.sql.gz.age
EOF
diff -u "$WORK/want-copies" "$WORK/copies" && pass "default layout (tiered): each file is copied under daily/ and its promoted tiers" ||
	failed "tiered off-site copies differ"
: >"$RCLONE_LOG"
PATH="$WORK/bin:$PATH" AGE_SUFFIX=".age" BACKUP_S3_BUCKET="s3://bucket/prod" BACKUP_OFFSITE_LAYOUT=flat METRICS_FILE="" \
	upload_offsite 2>/dev/null
on_failure() { indent "$(cat "$RCLONE_LOG")"; }
destinations() { cut -d' ' -f1 "$RCLONE_LOG" | sort -u; }
flat_root() { [ "$(destinations)" = ":s3:bucket/prod" ] && [ "$(wc -l <"$RCLONE_LOG")" -eq 4 ]; }
check "flat layout: copy at the bucket root" flat_root

echo "off-site catch-up of a promoted copy that failed (rclone stub)"
# Writes the dumps and the manifest of a complete run `$1` and sets OUTPUTS.
mkrun() {
	mkdir -p "$BACKUP_DIR"/{mysql-core,mysql,manifests}
	echo x >"$BACKUP_DIR/mysql-core/financial_scraper_$1.sql.gz.age"
	echo x >"$BACKUP_DIR/mysql/financial_scraper_$1.sql.gz.age"
	echo '{}' >"$BACKUP_DIR/manifests/manifest_$1.json.age"
	OUTPUTS=("mysql-core/financial_scraper_$1.sql.gz.age"
		"mysql/financial_scraper_$1.sql.gz.age" "manifests/manifest_$1.json.age")
}
# upload_offsite of run `$1` in the tiered layout.
upload_run() {
	: >"$RCLONE_LOG"
	TIMESTAMP="$1" PATH="$WORK/bin:$PATH" AGE_SUFFIX=".age" BACKUP_S3_BUCKET="s3://bucket/prod" \
		BACKUP_OFFSITE_LAYOUT=tiered METRICS_FILE="" upload_offsite 2>/dev/null
}
# Same stub, but RCLONE_FAIL=1 makes every copy fail (S3 down).
sed -i '2i [ "${RCLONE_FAIL:-0}" = 1 ] \&\& exit 1' "$WORK/bin/rclone"
rm -rf "$BACKUP_DIR"
RETENTION_DAYS=30
# 2026-11-01 (Sunday) is the first complete run of November and of the ISO
# week of 2026-10-26; its copy fails. 2026-11-02 (Monday) opens a new week.
R1="2026-11-01_020000" R2="2026-11-02_020000"
mkrun "$R1"
RCLONE_FAIL=1 upload_run "$R1"
[ ! -s "$RCLONE_LOG" ] || failed "the failing stub recorded copies"
mkrun "$R2"
upload_run "$R2"
grep -E '/(weekly|monthly) ' "$RCLONE_LOG" | sort >"$WORK/copies"
cat >"$WORK/want-copies" <<EOF
:s3:bucket/prod/monthly manifests/manifest_${R1}.json.age
:s3:bucket/prod/monthly mysql-core/financial_scraper_${R1}.sql.gz.age
:s3:bucket/prod/monthly mysql/financial_scraper_${R1}.sql.gz.age
:s3:bucket/prod/weekly manifests/manifest_${R1}.json.age
:s3:bucket/prod/weekly manifests/manifest_${R2}.json.age
:s3:bucket/prod/weekly mysql-core/financial_scraper_${R1}.sql.gz.age
:s3:bucket/prod/weekly mysql-core/financial_scraper_${R2}.sql.gz.age
:s3:bucket/prod/weekly mysql/financial_scraper_${R1}.sql.gz.age
:s3:bucket/prod/weekly mysql/financial_scraper_${R2}.sql.gz.age
EOF
sort -o "$WORK/want-copies" "$WORK/want-copies"
diff -u "$WORK/want-copies" "$WORK/copies" &&
	pass "the next daily run sends the failed weekly and monthly copies of the 1st again (daily-only components left out)" ||
	failed "catch-up copies differ"
check "daily/ only gets the files of the run" test "$(grep -c '/daily ' "$RCLONE_LOG")" -eq 3
# Hourly incremental run (no manifest in OUTPUTS): no catch-up.
mkdir -p "$BACKUP_DIR/mysql/binlog/uuid-1"
echo x >"$BACKUP_DIR/mysql/binlog/uuid-1/binlog.000003_2026-11-02_030000.gz.age"
OUTPUTS=("mysql/binlog/uuid-1/binlog.000003_2026-11-02_030000.gz.age")
upload_run "2026-11-02_030000"
check "an incremental run (no manifest) catches nothing up" test "$(destinations)" = ":s3:bucket/prod/daily"
# Incremental passes remember what they sent: no rclone call (no listing) for it.
rm -rf "$BACKUP_DIR/.offsite-sent"
BACKUP_RUN=incremental upload_run "2026-11-02_030000"
check "incremental: first pass sends the archive" test "$(wc -l <"$RCLONE_LOG")" -eq 1
BACKUP_RUN=incremental upload_run "2026-11-02_040000"
check "incremental: a pass with nothing new makes no rclone call" test ! -s "$RCLONE_LOG"
echo x >"$BACKUP_DIR/mysql/binlog/uuid-1/binlog.000004_2026-11-02_050000.gz.age"
OUTPUTS+=("mysql/binlog/uuid-1/binlog.000004_2026-11-02_050000.gz.age")
RCLONE_FAIL=1 BACKUP_RUN=incremental upload_run "2026-11-02_050000"
BACKUP_RUN=incremental upload_run "2026-11-02_060000"
check "incremental: a failed send is retried, the sent one is not" test "$(wc -l <"$RCLONE_LOG")" -eq 1
check "incremental: rclone receives only the new name" grep -q 'binlog.000004' "$RCLONE_LOG"
check "incremental: the sent name is not given to rclone" not grep -q 'binlog.000003' "$RCLONE_LOG"
check "backup_listing leaves the sent lists out" not grep -q offsite-sent < <(backup_listing)
printf 'x\n' >"$BACKUP_DIR/.offsite-sent/old"
touch -d '2020-01-01' "$BACKUP_DIR/.offsite-sent/old"
TIMESTAMP="2026-11-02_060000" prune_old >/dev/null 2>&1
check "prune_old keeps the sent lists" test -f "$BACKUP_DIR/.offsite-sent/old"
rm -rf "$BACKUP_DIR/.offsite-sent"
BACKUP_RUN=incremental upload_run "2026-11-02_070000"
check "incremental: lost sent list, full catch-up" test "$(wc -l <"$RCLONE_LOG")" -eq 2
# A month that started more than RETENTION_DAYS ago may have lost its first
# run locally: its oldest run left is not promoted a second time.
rm -rf "$BACKUP_DIR"
R1="2026-11-10_020000" R2="2026-12-05_020000"
mkrun "$R1"
mkrun "$R2"
got="$(TIMESTAMP="$R2" offsite_catchup | grep -F "$R1" | cut -d' ' -f1 | sort -u | tr '\n' ' ')"
tiers "a month started before the daily window is not caught up (its week still is)" "weekly " "$got"

echo ""
finish "All retention tests passed"
