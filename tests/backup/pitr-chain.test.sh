#!/usr/bin/env bash
# Point-in-time recovery chains (scripts/backup-lib.sh, ADR-0031): which
# archived binlogs restore-k8s.sh --until replays, and the gaps that
# make it refuse. Needs bash and GNU date.
#   bash tests/backup/pitr-chain.test.sh
set -euo pipefail

# shellcheck source=test-lib.sh
source "$(dirname "$0")/test-lib.sh"

# shellcheck source=../../scripts/backup-lib.sh
source "$ROOT/scripts/backup-lib.sh"

# Names only, the directory stripped, space separated.
names() { sed 's|.*/||' | paste -sd' ' -; }

# expect <description> <expected names> <command...>: the command succeeds
# and prints exactly these archives.
expect() {
	local what="$1" want="$2" got
	shift 2
	if got="$("$@" 2>"$WORK/err" | names)"; then
		if [ "$got" = "$want" ]; then pass "$what"; else failed "$what: got '$got', want '$want'"; fi
	else
		failed "$what: refused ($(cat "$WORK/err"))"
	fi
}

# refuse <description> <command...>: the command fails and says why.
refuse() {
	local what="$1"
	shift
	if "$@" >/dev/null 2>"$WORK/err"; then
		failed "$what: accepted"
	elif [ -s "$WORK/err" ]; then
		pass "$what ($(head -1 "$WORK/err"))"
	else
		failed "$what: refused without a reason"
	fi
}

echo "dump binlog coordinates"
C="$WORK/coords"
# coordinates <description> <dump line> <binlog file> <position>
coordinates() {
	local want="server_uuid=u-1 binlog_file=$3 binlog_pos=$4" got
	echo "$2" >"$C"
	got="$(mysql_pitr u-1 "$C" | paste -sd' ' -)"
	check "$1" test "$got" = "$want"
}
coordinates "MySQL 8.4 coordinates line" \
	"-- CHANGE REPLICATION SOURCE TO SOURCE_LOG_FILE='mysql-bin.000003', SOURCE_LOG_POS=197;" mysql-bin.000003 197
coordinates "older CHANGE MASTER line" \
	"-- CHANGE MASTER TO MASTER_LOG_FILE='binlog.000012', MASTER_LOG_POS=4;" binlog.000012 4
: >"$C"
refuse "dump without coordinates" mysql_pitr u-1 "$C"
echo "-- CHANGE REPLICATION SOURCE TO SOURCE_LOG_FILE='', SOURCE_LOG_POS=197;" >"$C"
refuse "empty binlog name" mysql_pitr u-1 "$C"

echo "binlog chain"
B="$WORK/binlog"
mkdir -p "$B"
# Runs at 01:30 (first run: 3 closed binlogs), 02:30 and 03:30.
for f in mysql-bin.000001_2026-11-01_013000 mysql-bin.000002_2026-11-01_013000 mysql-bin.000003_2026-11-01_013000 \
	mysql-bin.000004_2026-11-01_023000 mysql-bin.000005_2026-11-01_033000; do
	: >"$B/$f.gz.age"
done
: >"$B/mysql-bin.000006_2026-11-01_043000.gz.age.partial"
expect "from the dump's binlog up to the first run after the instant" \
	"mysql-bin.000003_2026-11-01_013000.gz.age mysql-bin.000004_2026-11-01_023000.gz.age" \
	binlog_chain "$B" mysql-bin.000003 2026-11-01_020000
expect "an instant equal to a run stamp is covered by that run" \
	"mysql-bin.000003_2026-11-01_013000.gz.age mysql-bin.000004_2026-11-01_023000.gz.age" \
	binlog_chain "$B" mysql-bin.000003 2026-11-01_023000
expect "every binlog of the covering run is replayed" \
	"mysql-bin.000001_2026-11-01_013000.gz.age mysql-bin.000002_2026-11-01_013000.gz.age mysql-bin.000003_2026-11-01_013000.gz.age" \
	binlog_chain "$B" mysql-bin.000001 2026-11-01_010000
refuse "an instant after the last run is refused (.partial ignored)" binlog_chain "$B" mysql-bin.000003 2026-11-01_040000
refuse "a dump binlog never archived is refused" binlog_chain "$B" mysql-bin.000007 2026-11-01_020000
rm "$B/mysql-bin.000004_2026-11-01_023000.gz.age"
refuse "a missing binlog between the dump and the instant is refused" binlog_chain "$B" mysql-bin.000003 2026-11-01_030000
expect "a gap after the covering run does not matter" \
	"mysql-bin.000003_2026-11-01_013000.gz.age" \
	binlog_chain "$B" mysql-bin.000003 2026-11-01_012000
refuse "no archive at all is refused" binlog_chain "$WORK/none" mysql-bin.000001 2026-11-01_012000
mkdir -p "$WORK/big"
: >"$WORK/big/mysql-bin.000999_2026-11-01_013000.gz"
: >"$WORK/big/mysql-bin.001000_2026-11-01_023000.gz"
expect "binlog indexes are compared as numbers, unencrypted names too" \
	"mysql-bin.000999_2026-11-01_013000.gz mysql-bin.001000_2026-11-01_023000.gz" \
	binlog_chain "$WORK/big" mysql-bin.000999 2026-11-01_020000

echo "chain breaks (backup_pitr_gap)"
# check <description> <0|1 expected from pitr_broken> <dir>
check_broken() {
	local what="$1" want="$2" got=0
	pitr_broken "$3" && got=1
	if [ "$got" = "$want" ]; then pass "$what"; else failed "$what: pitr_broken=$got, want $want"; fi
}
BACKUP_DIR="$WORK/gaps"
G="$BACKUP_DIR/mysql/binlog/uuid-1"
mkdir -p "$G"
for f in mysql-bin.000001_2026-11-01_013000 mysql-bin.000002_2026-11-01_023000 mysql-bin.000003_2026-11-01_033000; do
	: >"$G/$f.gz.age"
done
check "an unbroken binlog chain has no break" test -z "$(binlog_break "$G")"
check_broken "no break, no daily dump: not broken" 0 "$G"
# 000004 and 000005 purged before the 04:30 run: it resumed at 000006.
: >"$G/mysql-bin.000006_2026-11-01_043000.gz.age"
: >"$G/mysql-bin.000007_2026-11-01_053000.gz.age"
check "the binlog break is at the run that resumed the chain" test "$(binlog_break "$G")" = 2026-11-01_043000
check_broken "a break and no daily dump at all: broken" 1 "$G"
: >"$BACKUP_DIR/mysql/financial_scraper_2026-11-01_020000.pitr.age"
check_broken "a break after the newest dump: broken, even though the next run (05:30) succeeded" 1 "$G"
: >"$BACKUP_DIR/mysql/financial_scraper_2026-11-01_050000.pitr.age"
check_broken "a daily dump taken after the break: repaired" 0 "$G"
echo "off-site catch-up (record_incremental_archives)"
OUTPUTS=("mysql/binlog/uuid-1/mysql-bin.000007_2026-11-01_053000.gz.age")
: >"$G/mysql-bin.000008_2026-11-01_063000.gz.age.partial"
record_incremental_archives
want="$(cd "$BACKUP_DIR" && find mysql/binlog -type f -name '*.gz.age' | sort)"
got="$(printf '%s\n' "${OUTPUTS[@]}" | sort)"
check "every archive on the volume is queued for the off-site copy, once each, no .partial" \
	test "${#OUTPUTS[@]}:$got" = "$(echo "$want" | wc -l):$want"
METRICS_FILE="$WORK/metrics/gap.prom"
BACKUP_RUN=incremental
_METRICS_TMP=""
BACKUP_FAILURES=0
write_pitr_gap mysql-binlog 1
finalize_metrics >/dev/null 2>&1
on_failure() { indent "$(cat "$METRICS_FILE")"; }
gap_metric() {
	grep -qx 'backup_pitr_gap{component="mysql-binlog",run="incremental"} 1' "$METRICS_FILE" &&
		[ "$BACKUP_FAILURES" -eq 0 ]
}
check "backup_pitr_gap carries run=\"incremental\" and is not counted as a failure" gap_metric
METRICS_FILE=""
BACKUP_RUN=""
_METRICS_TMP=""
OUTPUTS=()

echo "pruning while archiving fails (backup-incremental-k8s.sh)"
P="$WORK/prune/mysql/binlog"
mkdir -p "$P/old-uuid" "$P/u-1"
: >"$P/old-uuid/mysql-bin.000009_2019-01-01_013000.gz"
: >"$P/u-1/mysql-bin.000001_2020-01-01_013000.gz"
: >"$P/u-1/mysql-bin.000002_2020-01-01_013000.gz"
find "$P" -type f -exec touch -d 2020-01-01 {} +
stub kubectl <<'STUB_EOF'
#!/bin/sh
[ -z "${MYSQL_DOWN:-}" ] || exit 1
case "$*" in
*"get service"*) echo mysql-0 ;;
*server_uuid*) echo u-1 ;;
*log_bin_basename*) echo /var/lib/mysql/mysql-bin ;;
*"SHOW BINARY LOGS"*) printf 'mysql-bin.000009 1\nmysql-bin.000010 1\n' ;;
*" cat "*) echo binlog ;;
esac
STUB_EOF
incremental() {
	PATH="$WORK/bin:$PATH" BACKUP_DIR="$WORK/prune" bash "$ROOT/scripts/backup-incremental-k8s.sh" --components mysql
}
on_failure() { indent "$OUT"; }
MYSQL_DOWN=1 capture incremental
check "only the newest archive survives, older server directories emptied" \
	test "$(files "$P")" = u-1/mysql-bin.000002_2020-01-01_013000.gz
capture incremental
check "the next run reports the gap" out_has "Binlogs 3 to 8 of u-1 were purged"
rm "$WORK/bin/kubectl"

echo "helpers"
on_failure() { :; }
check "stamp_epoch reads a backup stamp as UTC" \
	test "$(stamp_epoch 2026-11-01_020304)" = "$(date -u -d '2026-11-01 02:03:04' +%s)"
check "pitr_field reads a metadata value" \
	test "$(printf 'server_uuid=u\nbinlog_file=mysql-bin.000003\nbinlog_pos=864\n' | pitr_field binlog_pos)" = "864"
published() {
	sealed_write "$WORK/ok.txt" printf 'data' &&
		[ "$(cat "$WORK/ok.txt")" = "data" ] &&
		[ ! -e "$WORK/ok.txt.partial" ]
}
check "sealed_write publishes a complete file" published
producer_fails() {
	printf 'half'
	return 1
}
if sealed_write "$WORK/ko.txt" producer_fails; then
	failed "sealed_write accepted a failed producer"
elif [ -e "$WORK/ko.txt" ] || [ -e "$WORK/ko.txt.partial" ]; then
	failed "sealed_write left a file behind a failed producer"
else
	pass "a failed producer leaves neither a final nor a partial file"
fi

echo "metrics of the incremental job"
METRICS_FILE="$WORK/metrics/incremental.prom"
BACKUP_RUN=incremental
write_metric "mysql-binlog" 1
finalize_metrics >/dev/null 2>&1
on_failure() { indent "$(cat "$METRICS_FILE")"; }
labelled() {
	grep -qx 'backup_last_status{component="mysql-binlog",run="incremental"} 1' "$METRICS_FILE" &&
		grep -q '^backup_last_run_timestamp{run="incremental"} ' "$METRICS_FILE" &&
		! grep -q '^backup_encrypted ' "$METRICS_FILE"
}
check "every series carries run=\"incremental\": no clash with the daily job's file" labelled
_METRICS_TMP=""
write_metric "mysql-binlog" 0
finalize_metrics >/dev/null 2>&1
last="$(sed -n 's/^backup_last_success_timestamp{component="mysql-binlog",run="incremental"} //p' "$METRICS_FILE")"
kept_success() { [ -n "$last" ] && [ "$last" != "0" ]; }
check "a failed run keeps the previous success time" kept_success
METRICS_FILE=""
BACKUP_RUN=""

echo "daily run before the instant (restore-k8s.sh --until, RESTORE_NOT_AFTER)"
BACKUP_DIR="$WORK/runs"
for ts in 2026-11-01_020000 2026-11-02_020000; do
	mkdir -p "$BACKUP_DIR/mysql"
	new_run "$ts"
	write_dump mysql "$BACKUP_DIR/mysql/financial_scraper_${TIMESTAMP}.sql.gz" printf 'dump %s\n' "$TIMESTAMP" 2>/dev/null
	write_manifest >/dev/null 2>&1
done
RESTORE_TIMESTAMP=latest
on_failure() { indent "picked '${RESOLVED_FILE:-}'"; }
# picks <RESTORE_NOT_AFTER> <expected dump stamp>
picks() {
	RESTORE_NOT_AFTER="$1"
	resolve_backup mysql 2>/dev/null &&
		[ "${RESOLVED_FILE##*/}" = "financial_scraper_$2.sql.gz" ]
}
check "the newest run taken before the instant is picked, not a later one" picks 2026-11-02_013000 2026-11-01_020000
check "a run taken at the instant itself is picked" picks 2026-11-02_020000 2026-11-02_020000
RESTORE_NOT_AFTER=2026-10-31_235959
refuse "no run taken before the instant" resolve_backup mysql
RESTORE_NOT_AFTER=""

echo "restore-k8s.sh --until checks every component before writing any"
# MySQL has no binlog archive at all: the restore must refuse before any
# write. kubectl is a stub that records the commands it gets.
R="$WORK/restore"
BACKUP_DIR="$R/backups"
STUB="$WORK/bin"
mkdir -p "$BACKUP_DIR"
kubectl_recorder
stub mysqlbinlog <<'STUB_EOF'
#!/bin/sh
cat >/dev/null
STUB_EOF
new_run 2026-11-01_020000
mkdir -p "$BACKUP_DIR/mysql"
gz_of() { printf '%s\n' "$1" | gzip; }
write_dump mysql "$BACKUP_DIR/mysql/financial_scraper_$TIMESTAMP.sql.gz" gz_of "-- Dump completed" 2>/dev/null
mkdir -p "$BACKUP_DIR/mysql-core"
write_dump mysql-core "$BACKUP_DIR/mysql-core/financial_scraper_$TIMESTAMP.sql.gz" gz_of "-- Dump completed" 2>/dev/null
printf 'server_uuid=u-1\nbinlog_file=mysql-bin.000001\nbinlog_pos=4\n' >"$BACKUP_DIR/mysql/financial_scraper_$TIMESTAMP.pitr"
write_manifest >/dev/null 2>&1
export KUBECTL_LOG="$R/kubectl.log"
on_failure() { indent "$(tail -8 "$R/out")"; }
# restore <restore-k8s.sh args...>: against the stubs, output in $R/out.
restore() {
	: >"$KUBECTL_LOG"
	PATH="$STUB:$PATH" BACKUP_DIR="$BACKUP_DIR" bash "$ROOT/scripts/restore-k8s.sh" "$@" >"$R/out" 2>&1
}
UNTIL=(--until "2026-11-01 03:00:00")
if restore --components mysql "${UNTIL[@]}"; then
	failed "restore-k8s.sh accepted a MySQL chain with no archive: $(tail -5 "$R/out")"
elif grep -q -- "exec -i" "$KUBECTL_LOG"; then
	failed "data was written before the MySQL refusal: $(grep -- "exec -i" "$KUBECTL_LOG" | head -1)"
elif grep -q "nothing was touched" "$R/out" && grep -q "MySQL: cannot restore up to" "$R/out"; then
	pass "exit 1 before any write: MySQL refused, nothing written"
else
	failed "unexpected restore output: $(tail -8 "$R/out")"
fi
mkdir -p "$BACKUP_DIR/mysql/binlog/u-1"
gz_of binlog >"$BACKUP_DIR/mysql/binlog/u-1/mysql-bin.000001_2026-11-01_033000.gz"
mysql_restored() {
	restore --components mysql "${UNTIL[@]}" &&
		grep -q "MySQL restore complete (mysql-0), up to" "$R/out" &&
		[ "$(grep -c 'Checksum verified' "$R/out")" -eq 1 ]
}
check "once the chain reaches the instant, MySQL is restored, the dump checksummed once" mysql_restored
# The weekly / monthly MySQL dump (ADR-0032): restored, says which tables it
# lacks, and never serves a point-in-time restore.
core_restored() {
	restore --components mysql-core --timestamp "$TIMESTAMP" &&
		grep -q "mysql-core does not hold the rows of financial_scraper.market_candles" "$R/out"
}
check "mysql-core restores and names the tables whose rows it does not hold" core_restored
core_until_refused() {
	! restore --components mysql-core "${UNTIL[@]}" &&
		grep -q "mysql-core has no binlog coordinates" "$R/out"
}
check "mysql-core is refused for --until (no binlog coordinates)" core_until_refused
# The core dump command, run against stub clients that print their arguments:
# rows of the excluded tables ignored, their structure added without DROP,
# signals dumped apart without the Twelve Data rows (ADR-0080).
stub mysql <<'STUB_EOF'
#!/bin/sh
echo financial_scraper
STUB_EOF
stub mysqldump <<'STUB_EOF'
#!/bin/sh
echo "mysqldump $*"
[ "$2" = --no-data ] && echo "CREATE TABLE \`market_candles\` ("
exit 0
STUB_EOF
got="$(PATH="$STUB:$PATH" sh -c "$MYSQL_CORE_DUMP_SH" | mysql_core_if_not_exists)"
on_failure() { indent "$got"; }
core_dump() {
	local table
	for table in market_order_books signal_documents 'signals$'; do
		grep -q -- "--ignore-table=financial_scraper.${table}" <<<"$got" || return 1
	done
	grep -qx -- 'USE `financial_scraper`;' <<<"$got" &&
		grep -qx -- "mysqldump --user=root --single-transaction --quick --set-gtid-purged=OFF --where=source_id <> 'twelvedata-daily-prices' financial_scraper signals" <<<"$got" &&
		grep -q '"id": "twelvedata-daily-prices"' "$ROOT/services/financial-scraper/src/config/signal-registry.json" &&
		grep -qx -- "mysqldump --user=root --no-data --skip-add-drop-table --set-gtid-purged=OFF financial_scraper market_candles market_order_books signal_documents" <<<"$got" &&
		grep -qx -- 'CREATE TABLE IF NOT EXISTS `market_candles` (' <<<"$got"
}
check "mysql-core dump adds the structure of the excluded tables, CREATE TABLE IF NOT EXISTS, no DROP" core_dump
rm "$STUB/mysql" "$STUB/mysqldump"
unset KUBECTL_LOG
TIMESTAMP=""

echo "backup scripts carry no literal \\n where a line continuation belongs"
# A merge resolution once left `-- \n      <tool> …` in restore-k8s.sh:
# bash -n accepts it, kubectl exec then runs a command named "n".
if stray="$(grep -nE '\\n[[:space:]]{2,}[[:alnum:]-]' "$ROOT"/scripts/*.sh)"; then
	failed "literal \\n before an indented word: $stray"
else
	pass "no literal \\n before an indented word"
fi

echo ""
finish "All PITR chain tests passed" "PITR chain tests FAILED"
