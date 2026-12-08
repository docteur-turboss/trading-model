# shellcheck shell=bash
# =============================================================================
#  Trading Model — backup helpers, sourced by backup.sh, backup-k8s.sh,
#  restore.sh and restore-k8s.sh (a caller may define log/ok/fail/warn
#  first; the defaults below only fill in the missing ones).
#
#  Encryption (age, https://age-encryption.org):
#    BACKUP_AGE_RECIPIENTS      age public keys (age1..., space or newline
#                               separated). Every dump is piped through age
#                               while it is written: no plaintext copy ever
#                               reaches the disk. Files get the `.age` suffix
#    BACKUP_REQUIRE_ENCRYPTION  true: refuse to back up without recipients
#    BACKUP_MIN_RECIPIENTS      minimum number of distinct valid recipients
#                               (default 1; 2 in production: operator key +
#                               escrow key, docs/deployment/ENCRYPTION_AT_REST.md
#                               "Key custody"). Fewer: no backup written
#    BACKUP_AGE_IDENTITY        private key file, read by the restore scripts
#                               to decrypt `*.age` files
#  Off-site copy (only encrypted files ever leave):
#    BACKUP_S3_BUCKET           s3://bucket/prefix; rclone reads the AWS_*
#                               credentials, RCLONE_S3_ENDPOINT/PROVIDER for a
#                               non-AWS store (MinIO, B2, Scaleway, OVH...)
#    BACKUP_S3_SECONDARY_BUCKET optional second bucket at another provider: the
#                               same files, metric component="offsite-secondary";
#                               its own _ACCESS_KEY_ID, _SECRET_ACCESS_KEY,
#                               _REGION, _ENDPOINT, _PROVIDER (ADR-0033)
#    BACKUP_REQUIRE_OFFSITE     true: a run without off-site copy fails
#                               (backup_last_status{component="offsite"} 0)
#  Metrics: METRICS_FILE, rewritten atomically at the end of each run.
#    BACKUP_RUN                 label `run` added to every metric (the
#                               incremental job sets `incremental`), so two
#                               jobs' files can be served side by side
#  Point-in-time recovery (ADR-0031): binlog and oplog archives written by
#  backup-incremental-k8s.sh, replayed by restore-k8s.sh --until.
#
#  Run manifest (docs/deployment/BACKUP_DR.md, "Run manifest"): every dump is
#  written to `<file>.partial` and renamed only once the whole pipeline
#  succeeded, so a failed or killed dump never leaves a final file. Each run
#  then writes `manifests/manifest_<TIMESTAMP>.json[.age]` listing the dumps
#  that succeeded (path, size on disk, sha256 of the plaintext); the restore
#  scripts pick the newest run whose manifest lists the component and check
#  the file against it before applying it.
# =============================================================================

declare -F log >/dev/null || log() { echo "[$(date +%H:%M:%S)] $*"; }
declare -F ok >/dev/null || ok() { log "✓ $*"; }
declare -F fail >/dev/null || fail() { log "✗ $*"; }
declare -F warn >/dev/null || warn() { log "⚠ $*"; }

AGE_SUFFIX=""
AGE_ARGS=()
OUTPUTS=()
MANIFEST_ENTRIES=()
BACKUP_FAILURES=0
_METRICS_TMP=""
# sha256 of an empty input: a dump with no plaintext is never a backup.
EMPTY_SHA256="e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855"

# Distinct entries of BACKUP_AGE_RECIPIENTS (space or newline separated), in
# order of first appearance: the same key listed twice is one recipient.
distinct_recipients() {
	local recipient seen=" "
	for recipient in ${BACKUP_AGE_RECIPIENTS:-}; do
		case "$seen" in
		*" ${recipient} "*) continue ;;
		esac
		seen="${seen}${recipient} "
		echo "$recipient"
	done
}

# True when `$1` is a valid BACKUP_MIN_RECIPIENTS (positive integer).
valid_min_recipients() {
	[[ "$1" =~ ^[1-9][0-9]*$ ]]
}

init_encryption() {
	local recipient count=0 min="${BACKUP_MIN_RECIPIENTS:-1}"
	if ! valid_min_recipients "$min"; then
		fail "BACKUP_MIN_RECIPIENTS=${min} is not a positive integer: no backup written"
		return 1
	fi
	while read -r recipient; do
		[ -n "$recipient" ] || continue
		AGE_ARGS+=(-r "$recipient")
		count=$((count + 1))
	done < <(distinct_recipients)
	if [ "$count" -eq 0 ] && [ "$min" -eq 1 ]; then
		if [ "${BACKUP_REQUIRE_ENCRYPTION:-false}" = true ]; then
			fail "BACKUP_REQUIRE_ENCRYPTION=true but BACKUP_AGE_RECIPIENTS is empty: no backup written"
			return 1
		fi
		warn "BACKUP_AGE_RECIPIENTS is not set: backups are written UNENCRYPTED"
		return 0
	fi
	# A lost key must not make every backup unreadable: with a minimum of 2,
	# the escrow key still decrypts them (ENCRYPTION_AT_REST.md, "Key custody").
	if [ "$count" -lt "$min" ]; then
		fail "BACKUP_AGE_RECIPIENTS holds ${count} distinct recipient(s), BACKUP_MIN_RECIPIENTS=${min}: no backup written"
		return 1
	fi
	if ! command -v age >/dev/null; then
		fail "age is not installed"
		return 1
	fi
	# Rejects a malformed key now rather than after the first dump, naming it.
	while read -r recipient; do
		[ -n "$recipient" ] || continue
		if ! echo | age -r "$recipient" >/dev/null; then
			fail "BACKUP_AGE_RECIPIENTS holds an invalid age public key: ${recipient}"
			return 1
		fi
	done < <(distinct_recipients)
	AGE_SUFFIX=".age"
	ok "Backups encrypted with age for ${count} recipient(s)"
}

# stdin → stdout, encrypted for the recipients when encryption is on.
seal() {
	if [ -n "$AGE_SUFFIX" ]; then
		age "${AGE_ARGS[@]}"
	else
		cat
	fi
}

# Writes a backup file's plaintext to stdout (decrypting `*.age`). Its own
# error goes to stderr: callers capture or pipe its stdout, and a message
# written there would be swallowed (callers report the failure again).
open_backup() {
	local file="$1"
	case "$file" in
	*.age)
		if [ -z "${BACKUP_AGE_IDENTITY:-}" ]; then
			fail "${file} is encrypted: set BACKUP_AGE_IDENTITY to the age private key file" >&2
			return 1
		fi
		age -d -i "$BACKUP_AGE_IDENTITY" "$file"
		;;
	*) cat "$file" ;;
	esac
}

# The backup at `$1` (path without the `.age` suffix), encrypted or not.
backup_file() {
	if [ -f "$1.age" ]; then
		echo "$1.age"
	elif [ -f "$1" ]; then
		echo "$1"
	fi
}

# Registers a written backup file for the off-site copy.
record_output() {
	OUTPUTS+=("${1#"${BACKUP_DIR}"/}")
}

# Size in bytes of file `$1`.
file_size() {
	wc -c <"$1" | tr -d ' '
}

# write_dump <key> <file> <command...>
# Runs the command and writes its stdout, sealed, to `<file>.partial`; the
# sha256 of the plaintext is computed on the fly (no plaintext on disk). Only
# when every stage succeeded and the output is not empty is the partial file
# renamed to `<file>`, registered for the off-site copy and listed in the run
# manifest under `<key>`. Otherwise nothing is left behind and it returns 1.
write_dump() {
	local key="$1" file="$2"
	shift 2
	local partial="${file}.partial" work sum size written=true
	rm -f "$partial"
	if ! work="$(mktemp -d)" || ! mkfifo "$work/plain"; then
		[ -z "${work:-}" ] || rm -rf "$work"
		fail "${key}: cannot create the checksum FIFO in ${TMPDIR:-/tmp}: ${file} not written"
		return 1
	fi
	# tee feeds the hasher through the FIFO while the dump is sealed.
	sha256sum <"$work/plain" >"$work/sum" &
	local hasher=$!
	if ! "$@" | tee "$work/plain" | seal >"$partial"; then
		written=false
	fi
	if ! wait "$hasher"; then
		written=false
	fi
	sum="$(cut -d' ' -f1 "$work/sum" 2>/dev/null || true)"
	rm -rf "$work"
	if $written && [ "${#sum}" -ne 64 ]; then
		fail "No checksum computed for ${file}"
		written=false
	fi
	if $written && [ "$sum" = "$EMPTY_SHA256" ]; then
		fail "Empty dump for ${key}: ${file} not kept"
		written=false
	fi
	if ! $written; then
		rm -f "$partial"
		return 1
	fi
	# Called from an `if`: set -e is off, so a failed rename must be caught here.
	if ! mv "$partial" "$file"; then
		rm -f "$partial"
		fail "Cannot rename ${partial} to ${file}"
		return 1
	fi
	size="$(file_size "$file")"
	record_output "$file"
	# DUMP_ROWS (optional, set by the caller): JSON object of row counts at dump time.
	MANIFEST_ENTRIES+=("$(printf '{"component":"%s","path":"%s","size":%s,"sha256":"%s"%s}' \
		"$key" "${file#"${BACKUP_DIR}"/}" "$size" "$sum" "${DUMP_ROWS:+,\"rows\":$DUMP_ROWS}")")
	DUMP_ROWS=""
}

# Writes this run's manifest (`manifests/manifest_<TIMESTAMP>.json`, sealed
# like the dumps) atomically and registers it for the off-site copy. One
# entry per line: the restore scripts read it without jq. Nothing is written
# when no dump succeeded. Returns 1 (metric component "manifest" 0) when the
# manifest cannot be written: the dumps of the run are then not restorable
# without --timestamp.
write_manifest() {
	[ "${#MANIFEST_ENTRIES[@]}" -gt 0 ] || return 0
	local dir="${BACKUP_DIR}/manifests"
	local file="${dir}/manifest_${TIMESTAMP}.json${AGE_SUFFIX}"
	local i last=$((${#MANIFEST_ENTRIES[@]} - 1))
	mkdir -p "$dir"
	if ! {
		printf '{"version":1,"timestamp":"%s","entries":[\n' "$TIMESTAMP"
		for i in "${!MANIFEST_ENTRIES[@]}"; do
			if [ "$i" -lt "$last" ]; then
				printf '%s,\n' "${MANIFEST_ENTRIES[$i]}"
			else
				printf '%s\n' "${MANIFEST_ENTRIES[$i]}"
			fi
		done
		printf ']}\n'
	} | seal >"${file}.partial"; then
		rm -f "${file}.partial"
		fail "Run manifest not written: ${file}"
		write_metric "manifest" 0
		return 1
	fi
	if ! mv "${file}.partial" "$file"; then
		rm -f "${file}.partial"
		fail "Run manifest not renamed: ${file}"
		write_metric "manifest" 0
		return 1
	fi
	record_output "$file"
	ok "Run manifest written: ${file} (${#MANIFEST_ENTRIES[@]} dump(s))"
	write_metric "manifest" 1
}

# --- Restore side: run manifests ---------------------------------------------

# Manifest of run `$1` (path, encrypted or not), empty when that run has none.
manifest_of() {
	backup_file "${BACKUP_DIR}/manifests/manifest_$1.json"
}

# Manifests, newest run first.
manifests_newest_first() {
	find "${BACKUP_DIR}/manifests" -maxdepth 1 -type f \
		\( -name 'manifest_*.json' -o -name 'manifest_*.json.age' \) 2>/dev/null | sort -r
}

# One manifest entry line, as written by write_dump (trailing comma optional).
MANIFEST_ENTRY_RE='^\{"component":"[^"]+","path":"[^"]+","size":[0-9]+,"sha256":"[0-9a-f]{64}"(,"rows":\{[^{}]*\})?\},?$'

# Prints `<path> <size> <sha256>` of entry `$2` in manifest file `$1`
# (nothing when the run has no such entry). Returns 1 when the manifest
# cannot be read (decryption failed), 2 when its content is not a version 1
# manifest as write_manifest writes it (header `{"version":1,`, one entry per
# line, footer `]}`) or an entry path leaves BACKUP_DIR: a corrupt or
# truncated plaintext manifest must be refused, not read as "no such entry".
# Always called in a command substitution: it never calls `fail` itself (its
# message and the RESTORE_FAILURES increment would stay in the subshell), its
# caller does (read_manifest_entry).
manifest_entry() {
	local manifest="$1" key="$2" content body line
	content="$(open_backup "$manifest" </dev/null)" || return 1
	# Drop empty lines; $(…) already removed the trailing newline.
	content="$(printf '%s\n' "$content" | awk 'NF')"
	[[ "$(printf '%s\n' "$content" | head -1)" =~ ^\{\"version\":1,\"timestamp\":\"[0-9_-]+\",\"entries\":\[$ ]] || return 2
	[ "$(printf '%s\n' "$content" | tail -1)" = ']}' ] || return 2
	body="$(printf '%s\n' "$content" | sed '1d;$d')"
	[ -n "$body" ] || return 2
	while IFS= read -r line; do
		[[ "$line" =~ $MANIFEST_ENTRY_RE ]] || return 2
		case "$line" in
		*'"path":"/'* | *'"path":"..'* | *'/../'* | *'/.."'*) return 2 ;;
		esac
	done <<<"$body"
	printf '%s\n' "$body" | sed -n \
		's/^{"component":"'"$key"'","path":"\([^"]*\)","size":\([0-9]*\),"sha256":"\([0-9a-f]*\)"[,}].*$/\1 \2 \3/p' | head -1
}

# read_manifest_entry <key> <manifest>
# Sets MANIFEST_ENTRY to entry `<key>` of `<manifest>` (empty when the run has
# no such entry). Returns 1 after `fail`, in the caller's shell, when the
# manifest cannot be read (no or wrong BACKUP_AGE_IDENTITY, corrupt file):
# the restore then exits 1 instead of skipping the component silently.
read_manifest_entry() {
	local key="$1" manifest="$2"
	MANIFEST_ENTRY=""
	case "$manifest" in
	*.age)
		if [ -z "${BACKUP_AGE_IDENTITY:-}" ]; then
			fail "${key}: the run manifest ${manifest} is encrypted: set BACKUP_AGE_IDENTITY to the age private key file"
			return 1
		fi
		if [ ! -r "$BACKUP_AGE_IDENTITY" ]; then
			fail "${key}: BACKUP_AGE_IDENTITY=${BACKUP_AGE_IDENTITY} is not a readable file"
			return 1
		fi
		;;
	esac
	local rc=0
	MANIFEST_ENTRY="$(manifest_entry "$manifest" "$key")" || rc=$?
	if [ "$rc" -eq 2 ]; then
		MANIFEST_ENTRY=""
		fail "${key}: the run manifest ${manifest} is corrupt or truncated (not a version 1 manifest): refused; restore an older run with --timestamp"
		return 1
	fi
	if [ "$rc" -ne 0 ]; then
		MANIFEST_ENTRY=""
		fail "${key}: cannot read the run manifest ${manifest} (wrong BACKUP_AGE_IDENTITY or corrupt file): refused; restore an older run with --timestamp"
		return 1
	fi
}

# select_common_run <key>...
# Without an explicit run (RESTORE_TIMESTAMP=latest) and without
# ALLOW_MIXED_RUNS=true, picks ONE run for every manifest key given: the
# newest run (not after RESTORE_NOT_AFTER, when set) whose manifest lists all
# of them with their files present, and sets RESTORE_TIMESTAMP to it, so each
# component then comes from the same run (issue #330: a MySQL dump of day J-1
# next to the SPIRE keys of day J gives a CA out of step with its journal).
# Returns 1 (after `fail`) when no run holds them all. No-op with an explicit
# timestamp, or when mixing is allowed (resolve_backup then warns per component).
select_common_run() {
	[ "$RESTORE_TIMESTAMP" = "latest" ] || return 0
	[ "${ALLOW_MIXED_RUNS:-false}" != "true" ] || return 0
	[ "$#" -gt 0 ] || return 0
	local manifest stamp key entry path found=false complete
	while read -r manifest; do
		[ -n "$manifest" ] || continue
		stamp="${manifest##*/manifest_}"
		stamp="${stamp%%.json*}"
		if [ -n "${RESTORE_NOT_AFTER:-}" ] && [[ "$stamp" > "$RESTORE_NOT_AFTER" ]]; then
			continue
		fi
		found=true
		complete=true
		for key in "$@"; do
			read_manifest_entry "$key" "$manifest" || return 1
			entry="$MANIFEST_ENTRY"
			if [ -z "$entry" ]; then
				log "run ${stamp} skipped: ${key} is not in its manifest (that dump failed)"
				complete=false
				break
			fi
			read -r path _ _ <<<"$entry"
			if [ ! -f "${BACKUP_DIR}/${path}" ]; then
				warn "run ${stamp} skipped: ${path} listed in its manifest is missing"
				complete=false
				break
			fi
		done
		if $complete; then
			RESTORE_TIMESTAMP="$stamp"
			log "Restoring run ${stamp}: it holds every requested component ($*)"
			return 0
		fi
	done < <(manifests_newest_first)
	if ! $found; then
		fail "no run manifest in ${BACKUP_DIR}/manifests${RESTORE_NOT_AFTER:+ taken at or before ${RESTORE_NOT_AFTER}}; runs without a manifest are no longer restorable"
	else
		fail "no single run holds every requested component ($*): restore an older run with --timestamp, or --allow-mixed-runs to take each component from its own newest run (components may then be out of step)"
	fi
	return 1
}

# resolve_backup <key>
# Sets RESOLVED_FILE, RESOLVED_SIZE, RESOLVED_SHA256 for manifest entry `<key>`:
#   RESTORE_TIMESTAMP=latest  the newest run whose manifest lists `<key>` (a
#                             run whose file is gone is skipped with a warning);
#                             runs without manifest are never picked. With
#                             RESTORE_NOT_AFTER=<ts> (restore-k8s.sh --until),
#                             runs taken after <ts> are skipped
#   RESTORE_TIMESTAMP=<ts>    that run: refused when its manifest does not
#                             list `<key>`, or that has no manifest
# Returns 1 (after `fail`) when no backup can be restored, including when a
# manifest it has to read is unreadable: `latest` never skips such a run.
resolve_backup() {
	local key="$1"
	RESOLVED_FILE="" RESOLVED_SIZE="" RESOLVED_SHA256=""
	local manifest entry path
	if [ "$RESTORE_TIMESTAMP" = "latest" ]; then
		local found=false
		local stamp
		while read -r manifest; do
			[ -n "$manifest" ] || continue
			if [ -n "${RESTORE_NOT_AFTER:-}" ]; then
				stamp="${manifest##*/manifest_}"
				stamp="${stamp%%.json*}"
				[[ "$stamp" > "$RESTORE_NOT_AFTER" ]] && continue
			fi
			found=true
			read_manifest_entry "$key" "$manifest" || return 1
			entry="$MANIFEST_ENTRY"
			[ -n "$entry" ] || continue
			read -r path RESOLVED_SIZE RESOLVED_SHA256 <<<"$entry"
			if [ ! -f "${BACKUP_DIR}/${path}" ]; then
				warn "${key}: ${path} listed in $(basename "$manifest") is missing, trying an older run"
				continue
			fi
			RESOLVED_FILE="${BACKUP_DIR}/${path}"
			if [ "${ALLOW_MIXED_RUNS:-false}" = "true" ]; then
				stamp="${manifest##*/manifest_}"
				warn "${key}: taken from run ${stamp%%.json*} on its own (--allow-mixed-runs): it may not match the other components"
			fi
			return 0
		done < <(manifests_newest_first)
		if ! $found; then
			fail "${key}: no run manifest in ${BACKUP_DIR}/manifests${RESTORE_NOT_AFTER:+ taken at or before ${RESTORE_NOT_AFTER}}; runs without a manifest are no longer restorable"
		else
			fail "${key}: no complete backup in any run manifest of ${BACKUP_DIR}/manifests"
		fi
		return 1
	fi
	manifest="$(manifest_of "$RESTORE_TIMESTAMP")"
	if [ -n "$manifest" ]; then
		read_manifest_entry "$key" "$manifest" || return 1
		entry="$MANIFEST_ENTRY"
		if [ -z "$entry" ]; then
			fail "${key}: run ${RESTORE_TIMESTAMP} did not back it up successfully (absent from $(basename "$manifest"))"
			return 1
		fi
		read -r path RESOLVED_SIZE RESOLVED_SHA256 <<<"$entry"
		if [ ! -f "${BACKUP_DIR}/${path}" ]; then
			fail "${key}: ${BACKUP_DIR}/${path} listed in $(basename "$manifest") is missing"
			return 1
		fi
		RESOLVED_FILE="${BACKUP_DIR}/${path}"
		return 0
	fi
	fail "${key}: run ${RESTORE_TIMESTAMP} has no run manifest in ${BACKUP_DIR}/manifests: runs without a manifest are no longer restorable"
	return 1
}

# verify_backup <file> <size> <sha256>
# Refuses (`fail`, returns 1) a file whose size or plaintext sha256 differs
# from its manifest entry.
# A file already verified against the same entry by this process is not read
# again (restore-k8s.sh checks every component before restoring them).
_VERIFIED_BACKUPS=""
verify_backup() {
	local file="$1" size="$2" sha="$3" actual
	if [ -z "$sha" ]; then
		fail "${file}: no sha256 in the run manifest: refused"
		return 1
	fi
	case "$_VERIFIED_BACKUPS" in
	*"|${file} ${size} ${sha}|"*) return 0 ;;
	esac
	actual="$(file_size "$file")"
	if [ "$actual" != "$size" ]; then
		fail "${file}: ${actual} bytes, the run manifest says ${size}: refused"
		return 1
	fi
	if ! actual="$(open_backup "$file" | sha256sum | cut -d' ' -f1)"; then
		fail "${file}: cannot be read: refused"
		return 1
	fi
	if [ "$actual" != "$sha" ]; then
		fail "${file}: sha256 ${actual} differs from the run manifest (${sha}): refused"
		return 1
	fi
	_VERIFIED_BACKUPS="${_VERIFIED_BACKUPS}|${file} ${size} ${sha}|"
	ok "Checksum verified: ${file}"
}

# resolve_and_verify <key>
# resolve_backup, then refuses an empty file and checks it against its
# manifest entry (verify_backup). Sets RESOLVED_FILE; returns 1 (after
# `fail`) when there is nothing safe to restore.
resolve_and_verify() {
	resolve_backup "$@" || return 1
	log "Restoring ${1} from: ${RESOLVED_FILE}"
	if [ -f "$RESOLVED_FILE" ] && [ ! -s "$RESOLVED_FILE" ]; then
		fail "${1} backup is empty: ${RESOLVED_FILE}"
		return 1
	fi
	verify_backup "$RESOLVED_FILE" "$RESOLVED_SIZE" "$RESOLVED_SHA256"
}

# Refuses (`fail`, returns 1) a gzipped mysqldump `$1` whose last non-empty
# line is not mysqldump's closing `-- Dump completed` comment: the dump was
# cut short and would drop tables it cannot recreate.
verify_mysql_dump_complete() {
	local file="$1" last
	if ! last="$(open_backup "$file" | gunzip | awk 'NF { l = $0 } END { print l }')"; then
		fail "${file}: cannot be decompressed: refused"
		return 1
	fi
	case "$last" in
	"-- Dump completed"*) return 0 ;;
	esac
	fail "${file}: the dump does not end with '-- Dump completed' (truncated): refused"
	return 1
}

write_metric() {
	local component="$1" status="$2" last_success labels
	[ "$status" -eq 1 ] || BACKUP_FAILURES=$((BACKUP_FAILURES + 1))
	[ -n "${METRICS_FILE:-}" ] || return 0
	if [ -z "$_METRICS_TMP" ]; then
		mkdir -p "$(dirname "$METRICS_FILE")"
		_METRICS_TMP="${METRICS_FILE}.tmp"
		: >"$_METRICS_TMP"
	fi
	labels="component=\"${component}\"${BACKUP_RUN:+,run=\"${BACKUP_RUN}\"}"
	if [ "$status" -eq 1 ]; then
		last_success="$(date +%s)"
	else
		# A failure keeps the previous success time, so the staleness alert fires.
		# No metrics file yet (first run on a new volume): grep fails, and under
		# `set -e -o pipefail` that would end the run before the metric is written.
		last_success="$(grep -F "backup_last_success_timestamp{${labels}}" "$METRICS_FILE" 2>/dev/null | awk '{print $2}' | tail -1 || true)"
		last_success="${last_success:-0}"
	fi
	{
		echo "backup_last_success_timestamp{${labels}} ${last_success}"
		echo "backup_last_status{${labels}} ${status}"
	} >>"$_METRICS_TMP"
}

# write_pitr_gap <component> <0|1>: whether the archive chain of the
# component is broken after the newest daily dump (backup-incremental-k8s.sh,
# alert BackupPitrGap). Counted as neither a success nor a failure.
write_pitr_gap() {
	[ -n "${METRICS_FILE:-}" ] || return 0
	if [ -z "$_METRICS_TMP" ]; then
		mkdir -p "$(dirname "$METRICS_FILE")"
		_METRICS_TMP="${METRICS_FILE}.tmp"
		: >"$_METRICS_TMP"
	fi
	echo "backup_pitr_gap{component=\"$1\"${BACKUP_RUN:+,run=\"${BACKUP_RUN}\"}} $2" >>"$_METRICS_TMP"
}

# write_sealed_key_timestamp: epoch of the newest off-site
# `sealed-secrets-key/sealed-secrets-key_<TS>.yaml.age` (0 when none, or when
# the listing fails: rclone exits 3 on an absent prefix, other errors are an
# unreadable bucket; both must alert, so a failure publishes 0). Dated by the name, never the mtime. Alert
# SealedSecretsKeyBackupStale. Opt-in: BACKUP_SEALED_KEY_CHECK=true (the key
# backup runs from GitHub Actions, outside this job).
write_sealed_key_timestamp() {
	[ "${BACKUP_SEALED_KEY_CHECK:-false}" = true ] || return 0
	[ -n "${METRICS_FILE:-}" ] && [ -n "${BACKUP_S3_BUCKET:-}" ] && [ -n "$_METRICS_TMP" ] || return 0
	local names="" stamp ts=0
	if ! names="$(RCLONE_S3_ENV_AUTH=true rclone lsf --files-only "$(offsite_remote "${BACKUP_S3_BUCKET%/}/sealed-secrets-key")")"; then
		warn "Cannot list sealed-secrets-key/ (absent prefix or no access): publishing 0"
		names=""
	fi
	stamp="$(grep -E '^sealed-secrets-key_[0-9]{4}-[0-9]{2}-[0-9]{2}_[0-9]{6}\.yaml\.age$' <<<"$names" | sort | tail -1 | sed -E 's/^sealed-secrets-key_([0-9-]+)_([0-9]{2})([0-9]{2})([0-9]{2})\..*/\1 \2:\3:\4/' || true)"
	[ -z "$stamp" ] || ts="$(date -u -d "$stamp" +%s)"
	echo "backup_sealed_secrets_key_timestamp ${ts}" >>"$_METRICS_TMP"
}

# write_volume_usage: used / capacity of the filesystem holding BACKUP_DIR as
# backup_volume_used_ratio (alert BackupVolumeFilling). Measured by the job
# itself: no dependency on kubelet_volume_stats_* being scraped. A failing df
# publishes nothing, so the alert's absent() guard does not hide it silently.
write_volume_usage() {
	local dir="${BACKUP_DIR:-/backups}" used total ratio
	read -r total used < <(df -Pk "$dir" 2>/dev/null | awk 'NR==2 {print $2, $3}') || return 0
	[ -n "${total:-}" ] && [ "$total" -gt 0 ] 2>/dev/null || {
		warn "df ${dir} failed: backup_volume_used_ratio not published"
		return 0
	}
	ratio="$(awk -v u="$used" -v t="$total" 'BEGIN {printf "%.4f", u / t}')"
	if [ -n "${BACKUP_RUN:-}" ]; then
		echo "backup_volume_used_ratio{run=\"${BACKUP_RUN}\"} ${ratio}" >>"$_METRICS_TMP"
	else
		echo "backup_volume_used_ratio ${ratio}" >>"$_METRICS_TMP"
	fi
}

# Publishes this run's metrics (replacing the previous run's).
finalize_metrics() {
	[ -n "$_METRICS_TMP" ] || return 0
	local encrypted=0
	write_volume_usage
	[ -n "$AGE_SUFFIX" ] && encrypted=1
	if [ -n "${BACKUP_RUN:-}" ]; then
		echo "backup_encrypted{run=\"${BACKUP_RUN}\"} ${encrypted}" >>"$_METRICS_TMP"
		echo "backup_last_run_timestamp{run=\"${BACKUP_RUN}\"} $(date +%s)" >>"$_METRICS_TMP"
	else
		echo "backup_encrypted ${encrypted}" >>"$_METRICS_TMP"
		echo "backup_last_run_timestamp $(date +%s)" >>"$_METRICS_TMP"
	fi
	mv "$_METRICS_TMP" "$METRICS_FILE"
	ok "Metrics written to ${METRICS_FILE}"
}

# Runs `$2...` and writes its output, sealed, to `$1` through `$1.partial`:
# a failed or interrupted write never leaves a final file behind (the
# `.partial` is deleted, or left by a killed job for the next run to sweep).
sealed_write() {
	local file="$1"
	shift
	if "$@" | seal >"${file}.partial" && [ -s "${file}.partial" ]; then
		mv -f "${file}.partial" "$file"
	else
		rm -f "${file}.partial"
		return 1
	fi
}

# rclone remote of the off-site bucket `$1` (s3://bucket/prefix), shared by
# upload_offsite and fetch-offsite.sh. `:s3:` is an on-the-fly remote:
# credentials from AWS_* (with RCLONE_S3_ENV_AUTH=true), endpoint and provider
# from RCLONE_S3_*. rclone ignores AWS_REGION and signs for us-east-1, which a
# store in another region rejects: the region goes in the remote itself.
offsite_remote() {
	echo ":s3${AWS_REGION:+,region=${AWS_REGION}}:${1#s3://}"
}

# Copies this run's files to bucket `$1`; its metric is component `$2`.
_upload_offsite_to() {
	local bucket="$1" component="$2"
	if [ -z "$AGE_SUFFIX" ]; then
		fail "Refusing to copy unencrypted backups off-site: set BACKUP_AGE_RECIPIENTS"
		write_metric "$component" 0
		return 0
	fi
	if [ "${#OUTPUTS[@]}" -eq 0 ]; then
		warn "No backup file written: nothing to copy off-site"
		return 0
	fi
	if ! command -v rclone >/dev/null && ! command -v aws >/dev/null; then
		fail "Neither rclone nor aws is installed: off-site copy skipped"
		write_metric "$component" 0
		return 0
	fi
	local layout="${BACKUP_OFFSITE_LAYOUT:-tiered}" work file tier copied=true
	work="$(mktemp -d)"
	case "$layout" in
	# flat.list: copied to the bucket root (SealedSecrets keys).
	flat) printf '%s\n' "${OUTPUTS[@]}" >"$work/flat.list" ;;
	tiered)
		for file in "${OUTPUTS[@]}"; do
			for tier in $(offsite_tiers "$file"); do
				echo "$file" >>"$work/${tier}.list"
			done
		done
		# Daily run (it writes a manifest): promoted runs of earlier days whose
		# weekly / monthly copy failed are sent again (offsite_catchup).
		if printf '%s\n' "${OUTPUTS[@]}" | grep -q '^manifests/'; then
			while read -r tier file; do
				[ -n "$file" ] && echo "$file" >>"$work/${tier}.list"
			done < <(offsite_catchup)
		fi
		for list in "$work"/*.list; do
			[ -f "$list" ] && sort -u -o "$list" "$list"
		done
		;;
	*)
		fail "BACKUP_OFFSITE_LAYOUT must be flat or tiered, not '${layout}': off-site copy skipped"
		write_metric "$component" 0
		rm -rf "$work"
		return 0
		;;
	esac
	local list dest
	for list in "$work"/*.list; do
		[ -f "$list" ] || continue
		tier="$(basename "$list" .list)"
		dest="${bucket%/}"
		[ "$tier" = flat ] || dest="${dest}/${tier}"
		log "Copying $(wc -l <"$list" | tr -d ' ') encrypted file(s) to ${dest}"
		if command -v rclone >/dev/null; then
			# Paths keep their timestamped names (fetch-offsite.sh relies on it).
			RCLONE_S3_ENV_AUTH=true rclone copy --s3-no-check-bucket \
				--files-from "$list" "$BACKUP_DIR" "$(offsite_remote "$dest")" || copied=false
		else
			while read -r file; do
				# Already in the bucket (an archive or a promoted run sent again
				# for catch-up): not uploaded twice.
				aws s3 ls "${dest}/${file}" >/dev/null 2>&1 && continue
				aws s3 cp --quiet "${BACKUP_DIR}/${file}" "${dest}/${file}" || copied=false
			done <"$list"
		fi
	done
	rm -rf "$work"
	if $copied; then
		ok "Off-site copy complete"
		write_metric "$component" 1
	else
		fail "Off-site copy failed"
		write_metric "$component" 0
	fi
}

# write_offsite_size: total bytes of the primary off-site bucket as
# backup_offsite_bytes (alert BackupOffsiteBucketLarge). Listing only: works with
# the no-delete credentials (ADR-0033). A failed listing publishes nothing, so
# the alert stays silent instead of firing on a wrong value.
write_offsite_size() {
	[ -n "$_METRICS_TMP" ] && command -v rclone >/dev/null || return 0
	local json bytes
	if ! json="$(RCLONE_S3_ENV_AUTH=true rclone size --json "$(offsite_remote "${BACKUP_S3_BUCKET%/}")")"; then
		warn "Cannot size the off-site bucket: backup_offsite_bytes not published"
		return 0
	fi
	bytes="$(sed -nE 's/.*"bytes":([0-9]+).*/\1/p' <<<"$json")"
	[ -n "$bytes" ] || return 0
	if [ -n "${BACKUP_RUN:-}" ]; then
		echo "backup_offsite_bytes{run=\"${BACKUP_RUN}\"} ${bytes}" >>"$_METRICS_TMP"
	else
		echo "backup_offsite_bytes ${bytes}" >>"$_METRICS_TMP"
	fi
}

upload_offsite() {
	if [ -z "${BACKUP_S3_BUCKET:-}" ]; then
		if [ "${BACKUP_REQUIRE_OFFSITE:-false}" = true ]; then
			fail "BACKUP_REQUIRE_OFFSITE=true but BACKUP_S3_BUCKET is empty: the backups stay on a single volume"
			write_metric "offsite" 0
		fi
		return 0
	fi
	_upload_offsite_to "$BACKUP_S3_BUCKET" offsite
	write_offsite_size
	[ -n "${BACKUP_S3_SECONDARY_BUCKET:-}" ] || return 0
	# Optional second bucket at another provider (ADR-0033): its own credentials
	# and endpoint, swapped in a subshell; a failure there is counted here.
	(
		export AWS_ACCESS_KEY_ID="${BACKUP_S3_SECONDARY_ACCESS_KEY_ID:-}" AWS_SECRET_ACCESS_KEY="${BACKUP_S3_SECONDARY_SECRET_ACCESS_KEY:-}"
		export AWS_REGION="${BACKUP_S3_SECONDARY_REGION:-}" AWS_DEFAULT_REGION="${BACKUP_S3_SECONDARY_REGION:-}"
		export RCLONE_S3_PROVIDER="${BACKUP_S3_SECONDARY_PROVIDER:-Other}"
		if [ -n "${BACKUP_S3_SECONDARY_ENDPOINT:-}" ]; then
			export RCLONE_S3_ENDPOINT="$BACKUP_S3_SECONDARY_ENDPOINT"
		else
			unset RCLONE_S3_ENDPOINT
		fi
		BACKUP_FAILURES=0
		_upload_offsite_to "$BACKUP_S3_SECONDARY_BUCKET" offsite-secondary
		exit "$BACKUP_FAILURES"
	) || BACKUP_FAILURES=$((BACKUP_FAILURES + 1))
}

# Registers for the off-site copy every binlog and oplog archive still on the
# volume (backup-incremental-k8s.sh, after pruning), not only this run's: an
# archive whose copy failed once is sent again by the next run, so the chain
# off-site has no hole left by a transient S3 failure. rclone skips the files
# already in the bucket (same size and modification time).
record_incremental_archives() {
	local dir path
	for dir in "${BACKUP_DIR}/mysql/binlog" "${BACKUP_DIR}/mongodb/oplog"; do
		[ -d "$dir" ] || continue
		while read -r path; do
			[ -n "$path" ] || continue
			case " ${OUTPUTS[*]} " in
			*" ${path#"${BACKUP_DIR}"/} "*) continue ;;
			esac
			record_output "$path"
		done < <(find "$dir" -type f \( -name '*.gz' -o -name '*.gz.age' \) | sort)
	done
}

# --- Retention: grandfather-father-son (ADR-0032) ----------------------------
#
#  RETENTION_DAYS             daily tier: every run is kept this many days
#                             (default 30)
#  RETENTION_WEEKLY_WEEKS     weekly tier on the local volume: the first
#                             complete run of each ISO week (Monday-Sunday) is
#                             kept this many weeks (default 0: none)
#  RETENTION_MONTHLY_MONTHS   monthly tier on the local volume: the first
#                             complete run of each calendar month is kept this
#                             many months (default 0: none)
#  RETENTION_LONG_COMPONENTS  components promoted to the weekly and monthly
#                             tiers, locally and off-site (manifest keys,
#                             default "mongodb-audit mysql-core": the full
#                             `mysql` dump stays daily, ADR-0032)
#  BACKUP_OFFSITE_LAYOUT      flat: `<bucket>/<path>` (SealedSecrets key
#                             backup); tiered (default):
#                             `<bucket>/daily/<path>` for every file, plus
#                             `weekly/` and `monthly/` copies of the promoted
#                             dumps and their manifest, so that one lifecycle
#                             rule per prefix applies the policy in the bucket
#
#  A run is complete for a component when its manifest exists and its final
#  dump file exists (write_dump only renames a dump that succeeded; the
#  manifest is written at the end of the run). Only complete runs are
#  promoted. The newest complete run of each component is never deleted,
#  whatever its age. Ages come from the timestamp in the file name, never
#  from the mtime (a copy or a fetch from the bucket changes the mtime).

RETENTION_LONG_COMPONENTS="${RETENTION_LONG_COMPONENTS:-mongodb-audit mysql-core}"

# awk program shared by gfs_plan and offsite_tiers. Input: paths relative to
# BACKUP_DIR, one per line. Fills files[path] = TS, comp[path] = manifest key
# (`mongodb/<TS>/<label>.*` → label, else the
# directory), manifest[TS] for each run manifest, mpath[path] = TS, and
# untimed[path] for a name without `%Y-%m-%d_%H%M%S` timestamp. A PITR
# starting point (`*.pitr[.age]`, ADR-0031) goes to pitr[path] = TS and
# pcomp[path]: it is no dump, it only follows the dump of its run.
_GFS_AWK='
	# Days since 1970-01-01 of TS (proleptic Gregorian, no date(1) needed).
	function civil(t,   y, m, d, era, yoe, mp, doy, doe) {
		y = substr(t, 1, 4) + 0; m = substr(t, 6, 2) + 0; d = substr(t, 9, 2) + 0
		y -= (m <= 2)
		era = int((y >= 0 ? y : y - 399) / 400)
		yoe = y - era * 400
		mp = (m + 9) % 12
		doy = int((153 * mp + 2) / 5) + d - 1
		doe = yoe * 365 + int(yoe / 4) - int(yoe / 100) + doy
		return era * 146097 + doe - 719468
	}
	# 1970-01-01 is a Thursday: +3 puts the week boundaries on Mondays.
	function week(t) { return int((civil(t) + 3) / 7) }
	function month(t) { return (substr(t, 1, 4) + 0) * 12 + substr(t, 6, 2) - 1 }
	function stamp(s) {
		if (match(s, /[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]_[0-9][0-9][0-9][0-9][0-9][0-9]/))
			return substr(s, RSTART, RLENGTH)
		return ""
	}
	function component(p,   part, c) {
		split(p, part, "/")
		if (part[1] == "mongodb") { c = part[3]; sub(/\..*$/, "", c); return c }
		return part[1]
	}
	BEGIN { n = split(long, l, " "); for (i = 1; i <= n; i++) islong[l[i]] = 1 }
	NF {
		t = stamp($0)
		if (t == "") untimed[$0] = 1
		else if ($0 ~ /^manifests\//) { manifest[t] = 1; mpath[$0] = t }
		else if ($0 ~ /\.pitr(\.age)?$/) { pitr[$0] = t; pcomp[$0] = component($0) }
		else { files[$0] = t; comp[$0] = component($0) }
	}
'

# gfs_plan <now TS> <daily days> <weekly weeks> <monthly months> <long components>
# Reads on stdin the paths (relative to BACKUP_DIR) of the backup files and
# run manifests and prints what the retention policy drops: `D <path>` for a
# timestamped file to delete, `U <path>` for a file without timestamp in its
# name (left to the caller, which falls back to its mtime). A dump is kept
# when it is at most <daily days> old, when it is the newest complete run of
# its component (or, for a component without any complete run, its newest
# file), or when it is a complete run of a long component that is the first
# of its ISO week (month) and that week (month) is one of the last <weekly
# weeks> (<monthly months>), the current one included. A manifest is kept
# while one of its dumps is, and at least as long as the daily tier; a PITR
# starting point (`.pitr`) while the dump of its component and run is.
gfs_plan() {
	awk -v now="$1" -v daily="$2" -v weeks="$3" -v months="$4" -v long="$5" "$_GFS_AWK"'
		END {
			today = civil(now); thisweek = week(now); thismonth = month(now)
			for (f in files) {
				t = files[f]; c = comp[f]
				if (!(c in newest) || t > newest[c]) newest[c] = t
				if (!(t in manifest)) continue
				if (!(c in done) || t > done[c]) done[c] = t
				if (!(c in islong)) continue
				k = c SUBSEP week(t); if (!(k in firstw) || t < firstw[k]) firstw[k] = t
				k = c SUBSEP month(t); if (!(k in firstm) || t < firstm[k]) firstm[k] = t
			}
			for (f in files) {
				t = files[f]; c = comp[f]; keep = 0
				if (today - civil(t) <= daily) keep = 1
				else if (t == ((c in done) ? done[c] : newest[c])) keep = 1
				else if ((t in manifest) && (c in islong)) {
					if (t == firstw[c SUBSEP week(t)] && thisweek - week(t) < weeks) keep = 1
					if (t == firstm[c SUBSEP month(t)] && thismonth - month(t) < months) keep = 1
				}
				if (keep) { kept[t] = 1; keptc[c SUBSEP t] = 1 }
				else print "D " f
			}
			for (f in mpath) {
				t = mpath[f]
				if (!(t in kept) && today - civil(t) > daily) print "D " f
			}
			for (f in pitr) {
				t = pitr[f]
				if (!((pcomp[f] SUBSEP t) in keptc) && today - civil(t) > daily) print "D " f
			}
			for (f in untimed) print "U " f
		}
	'
}

# Backup files and manifests on the volume, relative to BACKUP_DIR (no
# metrics, no `.partial`). The binlog and oplog archives (`mysql/binlog/`,
# `mongodb/oplog/`) are left out: backup-incremental-k8s.sh keeps them 72 h
# (prune_incremental, ADR-0031), they are never promoted and never count as
# the newest file of a component.
backup_listing() {
	find "${BACKUP_DIR}" -mindepth 2 -type f -not -path "${BACKUP_DIR}/metrics/*" \
		-not -path "${BACKUP_DIR}/mysql/binlog/*" -not -path "${BACKUP_DIR}/mongodb/oplog/*" \
		-not -path "${BACKUP_DIR}/staging/*" -not -name '*.partial' |
		sed "s|^${BACKUP_DIR}/||"
}

# Deletes the backups the retention policy (gfs_plan) drops, and the
# `*.partial` files a killed run (OOM, activeDeadlineSeconds) left behind:
# this run renamed or deleted its own, so any older than an hour is an orphan.
# A MongoDB run directory goes once all its archives are gone. `metrics/` is
# never touched. Off-site copies follow the bucket's lifecycle rules.
prune_old() {
	local weeks="${RETENTION_WEEKLY_WEEKS:-0}" months="${RETENTION_MONTHLY_MONTHS:-0}"
	log "Pruning backups: daily ${RETENTION_DAYS} days, weekly ${weeks} weeks, monthly ${months} months (${RETENTION_LONG_COMPONENTS}); the newest complete run of each component is kept"
	find "${BACKUP_DIR}" -mindepth 2 -type f -name '*.partial' -mmin +60 -delete 2>/dev/null || true
	local plan kind path deleted=0
	if ! plan="$(backup_listing | gfs_plan "$TIMESTAMP" "$RETENTION_DAYS" "$weeks" "$months" "$RETENTION_LONG_COMPONENTS")"; then
		fail "Retention plan failed: nothing pruned"
		return 0
	fi
	while read -r kind path; do
		[ -n "$path" ] || continue
		case "$kind" in
		D) rm -f "${BACKUP_DIR}/${path}" && deleted=$((deleted + 1)) ;;
		# No timestamp in the name: only the mtime tells its age.
		U)
			if [ -n "$(find "${BACKUP_DIR}/${path}" -mtime "+${RETENTION_DAYS}")" ]; then
				rm -f "${BACKUP_DIR}/${path}" && deleted=$((deleted + 1))
			fi
			;;
		esac
	done <<<"$plan"
	find "${BACKUP_DIR}" -mindepth 2 -type d -empty -delete 2>/dev/null || true
	ok "Old backups pruned: ${deleted} file(s) deleted"
}

# offsite_tiers <path>
# Off-site tiers (`daily`, `weekly`, `monthly`, space separated) of file
# <path> (relative to BACKUP_DIR) of this run (TIMESTAMP) in the tiered
# layout. Every file is daily. A dump of a RETENTION_LONG_COMPONENTS component
# of a run with a manifest is also weekly (monthly) when no earlier complete
# run of that component in the same ISO week (month) is on the volume: the
# daily tier keeps those earlier runs, which needs RETENTION_DAYS >= 30 for
# the monthly tier (a shorter one only adds monthly copies). The manifest
# goes to every tier one of the run's dumps goes to. Binlog and oplog
# archives and PITR starting points (`.pitr`) are daily only: a starting
# point is useless without the archives, which live 72 h (ADR-0031).
offsite_tiers() {
	local rel="$1" other tiers="daily"
	case "$rel" in
	mysql/binlog/* | mongodb/oplog/* | *.pitr | *.pitr.age)
		echo daily
		return 0
		;;
	manifests/*)
		for other in "${OUTPUTS[@]}"; do
			case "$other" in manifests/*) continue ;; esac
			tiers="${tiers} $(offsite_tiers "$other")"
		done
		tr ' ' '\n' <<<"$tiers" | awk 'NF && !seen[$0]++' | sort | tr '\n' ' ' | sed 's/ $//'
		echo
		return 0
		;;
	esac
	backup_listing | awk -v now="$TIMESTAMP" -v target="$rel" -v long="$RETENTION_LONG_COMPONENTS" "$_GFS_AWK"'
		END {
			c = component(target); tiers = "daily"
			if ((c in islong) && (now in manifest)) {
				for (f in files) {
					t = files[f]
					if (comp[f] != c || t >= now || !(t in manifest)) continue
					if (week(t) == week(now)) w = 1
					if (month(t) == month(now)) m = 1
				}
				if (!w) tiers = tiers " weekly"
				if (!m) tiers = tiers " monthly"
			}
			print tiers
		}
	'
}

# offsite_catchup
# Prints `<tier> <path>` (tier weekly or monthly, path relative to BACKUP_DIR)
# for every dump of a RETENTION_LONG_COMPONENTS component that is the first
# complete run of its ISO week (month) on the volume, and for its run
# manifest, when that week (month) started at most RETENTION_DAYS days before
# this run (TIMESTAMP): the daily tier still holds every run of it, so the
# first one on the volume is the one offsite_tiers promoted. upload_offsite
# copies them again (rclone skips what the bucket already has): a promoted
# copy that failed (S3 down, expired credentials) is caught up by the next
# daily run instead of leaving a month without monthly copy once the local
# dump is pruned. A week (month) that started earlier is left alone, since its
# first run may already be pruned and a later one would be promoted twice.
offsite_catchup() {
	backup_listing | awk -v now="$TIMESTAMP" -v daily="${RETENTION_DAYS:-30}" -v long="$RETENTION_LONG_COMPONENTS" "$_GFS_AWK"'
		END {
			oldest = civil(now) - daily
			for (f in files) {
				t = files[f]; c = comp[f]
				if (!(c in islong) || !(t in manifest)) continue
				k = c SUBSEP week(t); if (!(k in firstw) || t < firstw[k]) firstw[k] = t
				k = c SUBSEP month(t); if (!(k in firstm) || t < firstm[k]) firstm[k] = t
			}
			for (f in files) {
				t = files[f]; c = comp[f]
				if (!(c in islong) || !(t in manifest)) continue
				# Monday of the ISO week of t (week() counts from Thursday + 3).
				if (t == firstw[c SUBSEP week(t)] && week(t) * 7 - 3 >= oldest) { print "weekly " f; w[t] = 1 }
				if (t == firstm[c SUBSEP month(t)] && civil(substr(t, 1, 8) "01") >= oldest) { print "monthly " f; m[t] = 1 }
			}
			for (f in mpath) {
				if (mpath[f] in w) print "weekly " f
				if (mpath[f] in m) print "monthly " f
			}
		}
	'
}

# --- Kubernetes (backup-k8s.sh, restore-k8s.sh) -----------------------------

# stderr is kept: the tool's own error reaches the job log (issue #332).
kubectl_exec() {
	kubectl exec -n "${K8S_NAMESPACE}" "$@"
}

# Same, for probes where a failure is a normal answer (is this pod the primary?).
kubectl_exec_probe() {
	kubectl exec -n "${K8S_NAMESPACE}" "$@" 2>/dev/null
}

# Names of the pods carrying `app.kubernetes.io/component=$1`.
component_pods() {
	kubectl get pods -n "${K8S_NAMESPACE}" -l "app.kubernetes.io/component=$1" \
		-o jsonpath='{.items[*].metadata.name}' 2>/dev/null || true
}

# The audit replica set is the only MongoDB store: component `mongodb` stays an
# alias of `mongodb-audit` (older CronJobs and runbooks name it). Prints the
# comma list `$1` with the alias replaced and duplicates dropped.
normalize_components() {
	printf '%s' "$1" | tr ',' '
' | sed 's/^mongodb$/mongodb-audit/' | awk '!seen[$0]++' | paste -sd, -
}

# The writable primary of the MongoDB replica set labelled `$1`: dumps read
# a consistent oplog from it and restores can only write there.
mongo_primary() {
	local pod
	for pod in $(component_pods "$1"); do
		if [ "$(kubectl_exec_probe "${pod}" -- mongosh --quiet --tls --tlsCAFile /keyfile/ca.crt --eval 'db.hello().isWritablePrimary')" = "true" ]; then
			echo "${pod}"
			return 0
		fi
	done
	return 1
}

# Shell snippet for `sh -c` in the DB container: writes the password of env var
# $PWD_VAR to a mode-700 temp dir as `$d/c.yml` for `--config` (never argv),
# removed on exit.
MONGO_PWD_CFG=$(cat <<'EOF'
d=$(mktemp -d); trap 'rm -rf "$d"' EXIT
printf "password: '%s'\n" "$(printenv "$PWD_VAR" | sed "s/'/''/g")" > "$d/c.yml"
EOF
)

# Runs MongoDB tool `$3...` (mongodump, mongorestore, mongosh) in pod `$2` as
# MongoDB user `$1` (ADR-0067): `backup` (dumps, oplog reads) or `root`
# (restores need every action). The password comes from the pod's own env
# (MONGO_BACKUP_PASSWORD / MONGO_ROOT_PASSWORD), never from the caller. With
# MONGO_TOOL_STDIN=true stdin reaches the tool (restores).
mongo_tool() {
	local user="$1" pod="$2" var
	shift 2
	if [ "$user" = root ]; then var=MONGO_ROOT_PASSWORD; else var=MONGO_BACKUP_PASSWORD; fi
	local flags=()
	[ "${MONGO_TOOL_STDIN:-false}" = true ] && flags+=(-i)
	# mongosh: the password is read from the pod env inside --eval ($4), never in argv
	if [ "$1" = mongosh ]; then
		kubectl_exec ${flags[@]+"${flags[@]}"} "${pod}" -c mongodb -- mongosh --quiet \
			--tls --tlsCAFile /keyfile/ca.crt --eval "db.getSiblingDB('admin').auth('$user', process.env.$var); $4"
		return
	fi
	kubectl_exec ${flags[@]+"${flags[@]}"} "${pod}" -c mongodb -- sh -c \
		"PWD_VAR=\$2; $MONGO_PWD_CFG"'
u=$1; shift 2
"$@" --ssl --sslCAFile /keyfile/ca.crt --config "$d/c.yml" --username "$u" --authenticationDatabase admin' sh "$user" "$var" "$@"
}

# Oplog point (`seconds.increment`) of the newest (`-1`) or oldest (`1`)
# entry of the oplog of MongoDB pod `$1`.
oplog_edge() {
	mongo_tool backup "$1" mongosh --quiet --eval \
	  "const e = db.getSiblingDB('local').oplog.rs.find({}, {ts: 1}).sort({\$natural: $2}).limit(1).next(); const t = EJSON.serialize({ts: e.ts}).ts.\$timestamp; print(t.t + '.' + t.i)"
}

# Extended JSON of oplog point `$1`.
oplog_json() {
	echo "{\"\$timestamp\":{\"t\":${1%.*},\"i\":${1#*.}}}"
}

# The MySQL pod the `mysql-primary` Service writes to (replicas do not).
mysql_primary_pod() {
	local pod
	pod=$(kubectl get service -n "${K8S_NAMESPACE}" mysql-primary \
		-o jsonpath='{.spec.selector.statefulset\.kubernetes\.io/pod-name}' 2>/dev/null || true)
	if [ -z "$pod" ]; then
		pod=$(component_pods mysql | awk '{print $1}')
	fi
	[ -n "$pod" ] && echo "${pod}"
}

# Runs `$2` with sh in the mysql container of pod `$1`, logged in as root
# with the container's own password (never on a command line).
mysql_root_sh() {
	kubectl exec -i -n "${K8S_NAMESPACE}" "$1" -c mysql -- \
		sh -c "export MYSQL_PWD=\"\$MYSQL_ROOT_PASSWORD\"; $2"
}

# Shell command (run in the MySQL container, MYSQL_PWD set) dumping every
# non-system database: financial_scraper, spire (SPIRE datastore)... The
# `mysql` schema is left out: it cannot be restored over a running server.
# No GTID statement: the restore must go through the binlog to the replicas.
MYSQL_DUMP_SH="dbs=\$(mysql --user=root -N -e \"SELECT schema_name FROM information_schema.schemata WHERE schema_name NOT IN ('mysql', 'sys', 'information_schema', 'performance_schema')\") && exec mysqldump --user=root --databases \$dbs --single-transaction --quick --routines --events --set-gtid-purged=OFF"

# Tables left out of the `mysql-core` dump, the only MySQL dump promoted to
# the weekly and monthly tiers (ADR-0032): re-downloadable from Binance
# (candles) or purged from the database after 180 days (order books,
# ADR-0053) or 90 days (signal documents, ADR-0084). Only the full daily `mysql` dump holds their rows; the core dump
# ends with their structure (no rows, no DROP), so that a restore into an
# empty instance matches `_migrations` and never touches live rows.
# `signals` is kept without the rows of Twelve Data, whose terms require
# deleting them after termination, which the long tiers cannot (ADR-0080).
MYSQL_CORE_EXCLUDED_SIGNAL_SOURCE="twelvedata-daily-prices"
MYSQL_CORE_EXCLUDED_TABLES="financial_scraper.market_candles financial_scraper.market_order_books financial_scraper.signal_documents"
# market_trades (unused, awaiting its DROP) is only ignored: naming it in the
# --no-data dump would fail once it is gone.
# shellcheck disable=SC2086 # one --ignore-table per table
# shellcheck disable=SC2034 # expanded by the scripts that source this library
MYSQL_CORE_DUMP_SH="${MYSQL_DUMP_SH/exec /}$(printf ' --ignore-table=%s' $MYSQL_CORE_EXCLUDED_TABLES financial_scraper.market_trades financial_scraper.signals) && echo 'USE \`financial_scraper\`;' && mysqldump --user=root --single-transaction --quick --set-gtid-purged=OFF --where=\"source_id <> '${MYSQL_CORE_EXCLUDED_SIGNAL_SOURCE}'\" financial_scraper signals && exec mysqldump --user=root --no-data --skip-add-drop-table --set-gtid-purged=OFF financial_scraper ${MYSQL_CORE_EXCLUDED_TABLES//financial_scraper./}"

# Filter of the core dump: CREATE TABLE IF NOT EXISTS, so the structure of an
# excluded table never fails on a live one (kept tables are dropped first).
mysql_core_if_not_exists() {
	sed 's/^CREATE TABLE `/CREATE TABLE IF NOT EXISTS `/'
}

# backup_mysql_core <command...>
# Writes `mysql-core/financial_scraper_<TS>.sql.gz` from the gzipped dump
# <command> prints (MYSQL_CORE_DUMP_SH through mysql_core_if_not_exists) and
# records its metric.
backup_mysql_core() {
	local file="${BACKUP_DIR}/mysql-core/financial_scraper_${TIMESTAMP}.sql.gz${AGE_SUFFIX}"
	mkdir -p "${BACKUP_DIR}/mysql-core"
	if write_dump mysql-core "$file" "$@"; then
		ok "MySQL core backup complete (without ${MYSQL_CORE_EXCLUDED_TABLES} and the signals of ${MYSQL_CORE_EXCLUDED_SIGNAL_SOURCE}): ${file}"
		write_metric "mysql-core" 1
	else
		fail "MySQL core backup failed"
		write_metric "mysql-core" 0
	fi
}

# --- Point-in-time recovery (ADR-0031) --------------------------------------
#
# Layout under BACKUP_DIR (all names UTC; `.age` when encrypted):
#   mysql/financial_scraper_<stamp>.pitr        binlog coordinates of the dump
#   mysql/binlog/<server_uuid>/<binlog>_<stamp>.gz
#                                               closed binlog, archived at <stamp>
#   mongodb/<stamp>/<label>.pitr                oplog point read before the dump
#   mongodb/oplog/<label>/<from>_<end>.bson.gz  oplog entries from..end inclusive
# A stamp is `YYYY-MM-DD_HHMMSS`, an oplog point `<seconds>.<increment>`.
# The next oplog archive starts at the previous one's end (one entry shared:
# replaying an oplog entry twice is harmless), so a chain is unbroken exactly
# when every `from` equals the previous `end`.

# Unix time of stamp `$1`.
stamp_epoch() {
	local s="$1"
	date -u -d "${s:0:10} ${s:11:2}:${s:13:2}:${s:15:2}" +%s
}

# 0 when oplog point `$1` <= `$2`.
oplog_le() {
	local at="${1%.*}" ai="${1#*.}" bt="${2%.*}" bi="${2#*.}"
	[ "$at" -lt "$bt" ] || { [ "$at" -eq "$bt" ] && [ "$ai" -le "$bi" ]; }
}

# stdout: PITR metadata of a MySQL dump of server `$1`, whose binlog
# coordinates line (`-- CHANGE REPLICATION SOURCE TO ...`, mysqldump
# --source-data=2) is in file `$2`. Fails when the line holds no well-formed
# coordinates. Bash matches, no sed backreference: the first CI run of #291
# stored a control character in place of a mangled `\1`.
mysql_pitr() {
	local line binlog="" pos=""
	line=$(cat "$2")
	local file_re="_LOG_FILE='([A-Za-z0-9_.-]+[.][0-9]+)'" pos_re="_LOG_POS=([0-9]+)"
	[[ "$line" =~ $file_re ]] && binlog="${BASH_REMATCH[1]}"
	[[ "$line" =~ $pos_re ]] && pos="${BASH_REMATCH[1]}"
	if [ -z "$binlog" ] || [ -z "$pos" ]; then
		fail "The MySQL dump carries no binlog coordinates: no point-in-time restore from it" >&2
		return 1
	fi
	echo "server_uuid=$1"
	echo "binlog_file=${binlog}"
	echo "binlog_pos=${pos}"
}

# Value of `key=value` line `$1` read on stdin (PITR metadata files).
pitr_field() {
	sed -n "s/^$1=//p" | head -1
}

# Binlog archives of directory `$1` (one MySQL server), oldest first, as
# `<index> <stamp> <path>` lines. `.partial` files are never listed.
binlog_archives() {
	local path name binlog stamp
	find "$1" -maxdepth 1 -type f \( -name '*.gz' -o -name '*.gz.age' \) 2>/dev/null |
		while read -r path; do
			name="${path##*/}"
			name="${name%.age}"
			name="${name%.gz}"
			# <binlog basename>.<index>_<stamp>, the stamp holding one `_`
			binlog="${name%_*_*}"
			stamp="${name#"${binlog}"_}"
			echo "$((10#${binlog##*.})) ${stamp} ${path}"
		done | sort -n -k1,1
}

# Archives to replay, in order, from binlog `$2` (the dump's) of directory
# `$1` up to stamp `$3`: every archive from the dump's binlog on, up to the
# first run archived at or after `$3` (that run flushed the binary log after
# `$3`, so every earlier event is in a closed, archived file). Fails, with the
# reason on stderr, on a missing binlog or when no archive reaches `$3`.
binlog_chain() {
	local dir="$1" start="$2" until="$3" expected index stamp path cover=""
	expected=$((10#${start##*.}))
	while read -r index stamp path; do
		[ -n "$index" ] || continue
		[ "$index" -lt "$expected" ] && continue
		if [ -n "$cover" ] && [[ "$stamp" > "$cover" ]]; then
			break
		fi
		if [ "$index" -ne "$expected" ]; then
			echo "binlog ${start%.*}.$(printf '%06d' "$expected") is missing from ${dir}: the archives have a gap" >&2
			return 1
		fi
		echo "$path"
		if [ -z "$cover" ] && ! [[ "$stamp" < "$until" ]]; then
			cover="$stamp"
		fi
		expected=$((expected + 1))
	done < <(binlog_archives "$dir")
	if [ -z "$cover" ]; then
		echo "no binlog archived at or after ${until} in ${dir} (from ${start}): the archives do not reach the requested instant" >&2
		return 1
	fi
}

# Oplog archives of directory `$1`, oldest first, as `<from> <end> <path>`.
oplog_archives() {
	local path name
	find "$1" -maxdepth 1 -type f \( -name '*.bson.gz' -o -name '*.bson.gz.age' \) 2>/dev/null |
		while read -r path; do
			name="${path##*/}"
			name="${name%.age}"
			name="${name%.bson.gz}"
			echo "${name%_*} ${name#*_} ${path}"
		done | sort -t. -k1,1n -k2,2n
}

# Archives to replay, in order, from oplog point `$2` (read before the dump)
# up to Unix time `$3`, in directory `$1`: from the archive holding `$2`
# through the first one ending at or after `$3`. Fails, with the reason on
# stderr, when an archive is missing between the two.
oplog_chain() {
	local dir="$1" start="$2" until="$3" from end path prev="" covered=false
	while read -r from end path; do
		[ -n "$from" ] || continue
		if [ -z "$prev" ]; then
			oplog_le "$end" "$start" && [ "$end" != "$start" ] && continue
			if ! oplog_le "$from" "$start"; then
				echo "no oplog archive in ${dir} holds ${start} (first one starts at ${from}): the archives have a gap" >&2
				return 1
			fi
		elif [ "$from" != "$prev" ]; then
			echo "oplog archives of ${dir} have a gap between ${prev} and ${from}" >&2
			return 1
		fi
		echo "$path"
		prev="$end"
		if [ "${end%.*}" -ge "$until" ]; then
			covered=true
			break
		fi
	done < <(oplog_archives "$dir")
	if [ -z "$prev" ]; then
		echo "no oplog archive in ${dir} holds ${start}" >&2
		return 1
	fi
	if ! $covered; then
		echo "the oplog archives of ${dir} end at ${prev}, before the requested instant" >&2
		return 1
	fi
}

# --- Chain breaks (backup-incremental-k8s.sh, alert BackupPitrGap) -----------
#
# A binlog purged or an oplog entry overwritten before being archived breaks
# the chain for good: from the dumps taken before the break, no point-in-time
# restore can cross it. The archiving run that finds it fails once, the next
# ones succeed again from after the break; these helpers tell, from the names
# only, whether the break still matters, that is whether the newest daily dump
# was taken before it.

# Stamp of the newest binlog archive of directory `$1` that follows a missing
# binlog (the chain resumed there), empty when the chain is unbroken.
binlog_break() {
	local prev="" index stamp path at=""
	while read -r index stamp path; do
		[ -n "$index" ] || continue
		if [ -n "$prev" ] && [ "$index" -ne $((prev + 1)) ]; then
			at="$stamp"
		fi
		prev="$index"
	done < <(binlog_archives "$1")
	echo "$at"
}

# Unix time (seconds of its `from` point) of the newest oplog archive of
# directory `$1` that does not start at the previous one's end, empty when
# the chain is unbroken.
oplog_break() {
	local prev="" from end path at=""
	while read -r from end path; do
		[ -n "$from" ] || continue
		if [ -n "$prev" ] && [ "$from" != "$prev" ]; then
			at="${from%.*}"
		fi
		prev="$end"
	done < <(oplog_archives "$1")
	echo "$at"
}

# Stamp of the newest daily dump of store `$1` (mysql, mongodb-audit)
# that carries a PITR starting point, read from the file names.
newest_pitr_dump() {
	local path
	case "$1" in
	mysql)
		path=$(find "${BACKUP_DIR}/mysql" -maxdepth 1 -type f \( -name 'financial_scraper_*.pitr' -o -name 'financial_scraper_*.pitr.age' \) 2>/dev/null | sort | tail -1)
		path="${path##*/financial_scraper_}"
		echo "${path%%.*}"
		;;
	*)
		path=$(find "${BACKUP_DIR}/mongodb" -mindepth 2 -maxdepth 2 -type f \( -name "$1.pitr" -o -name "$1.pitr.age" \) 2>/dev/null | sort | tail -1)
		[ -n "$path" ] && basename "$(dirname "$path")"
		;;
	esac
	return 0
}

# 0 when the chain of store `$1` (archives in `$2`) is broken after the newest
# daily dump's start: point-in-time restore to an instant after the break is
# impossible until the next daily dump.
pitr_broken() {
	local dump at
	dump=$(newest_pitr_dump "$1")
	case "$1" in
	mysql)
		at=$(binlog_break "$2")
		[ -n "$at" ] || return 1
		[ -z "$dump" ] || [[ "$dump" < "$at" ]]
		;;
	*)
		at=$(oplog_break "$2")
		[ -n "$at" ] || return 1
		[ -z "$dump" ] || [ "$(stamp_epoch "$dump")" -le "$at" ]
		;;
	esac
}
