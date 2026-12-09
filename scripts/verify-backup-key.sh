#!/usr/bin/env bash
# =============================================================================
#  Trading Model — Prove that an age private key decrypts the real backups
#  Usage:  bash scripts/verify-backup-key.sh --identity KEY_FILE [--dir DIR | --offsite]
#            [--timestamp TS] [--tier T] [--components mongodb-audit,mysql,mysql-core,checkpoints,spire,risk]
#          --offsite: BACKUP_S3_BUCKET + AWS_* (+ RCLONE_S3_*), as scripts/fetch-offsite.sh
#
#  Only decrypting proves that a key still opens the backups (issue #327,
#  ADR-0034, docs/deployment/ENCRYPTION_AT_REST.md, "Key custody"). Every
#  requested component is decrypted into sha256sum (no plaintext on disk) and
#  compared with the run manifest. Exit 0 only when all of them pass.
#  KEY_FILE is a path, never the key itself (it would show in `ps`).
#  Needs age (and rclone for --offsite).
# =============================================================================

set -euo pipefail

IDENTITY=""
DIR=""
OFFSITE=false
TIMESTAMP=""
TIER=""
COMPONENTS="mongodb-audit,mysql,checkpoints,spire,risk"

usage() {
	sed -n 4,6p "$0" | sed 's/^#  //'
}

while [[ $# -gt 0 ]]; do
	case "$1" in
	--identity) IDENTITY="${2:-}"; shift 2 ;;
	--dir) DIR="${2:-}"; shift 2 ;;
	--offsite) OFFSITE=true; shift ;;
	--timestamp) TIMESTAMP="${2:-}"; shift 2 ;;
	--tier) TIER="${2:-}"; shift 2 ;;
	--components) COMPONENTS="${2:-}"; shift 2 ;;
	-h | --help) usage; exit 0 ;;
	*) echo "Unknown option: $1"; usage; exit 1 ;;
	esac
done

# shellcheck source=backup-lib.sh
source "$(dirname "$0")/backup-lib.sh"
COMPONENTS="$(normalize_components "$COMPONENTS")"
die() { fail "$*"; exit 1; }

if [ -z "$IDENTITY" ]; then
	die "--identity is required: the age private key file to verify"
fi
if [ ! -f "$IDENTITY" ] || [ ! -r "$IDENTITY" ]; then
	die "--identity ${IDENTITY} is not a readable file"
fi
if [ -n "$DIR" ] && $OFFSITE; then
	die "--dir and --offsite are exclusive"
fi
[ -n "$DIR" ] || OFFSITE=true
if ! command -v age >/dev/null || ! command -v age-keygen >/dev/null; then
	die "age is not installed"
fi
if [ -n "$TIMESTAMP" ] && ! [[ "$TIMESTAMP" =~ ^[0-9]{4}-[0-9]{2}-[0-9]{2}_[0-9]{6}$ ]]; then
	die "--timestamp ${TIMESTAMP} is not a backup timestamp (YYYY-MM-DD_HHMMSS)"
fi
PARTS=()
IFS=',' read -ra REQUESTED <<<"$COMPONENTS"
for part in "${REQUESTED[@]}"; do
	case "$part" in
	mongodb-audit | mysql | mysql-core | checkpoints | spire | risk) PARTS+=("$part") ;;
	*) die "Unknown component: ${part}" ;;
	esac
done
if [ "${#PARTS[@]}" -eq 0 ]; then
	die "No component to verify"
fi

# Group or others able to read the private key: the check still runs.
mode="$(stat -c %a "$IDENTITY" 2>/dev/null || true)"
if [[ "$mode" =~ ^[0-7]+$ ]] && [ "${mode: -2}" != 00 ]; then
	warn "${IDENTITY} is readable by group or others (mode ${mode}): chmod 600 it"
fi
if ! PUBLIC_KEY="$(age-keygen -y "$IDENTITY" 2>/dev/null)"; then
	die "${IDENTITY} is not an age identity file (age-keygen -y cannot read it)"
fi
export BACKUP_AGE_IDENTITY="$IDENTITY"

if $OFFSITE; then
	DIR="$(mktemp -d)"
	trap 'rm -rf "$DIR"' EXIT
	fetch_args=(--dest "$DIR" --components "$(IFS=,; echo "${PARTS[*]}")")
	[ -z "$TIMESTAMP" ] || fetch_args+=(--timestamp "$TIMESTAMP")
	[ -z "$TIER" ] || fetch_args+=(--tier "$TIER")
	if ! bash "$(dirname "$0")/fetch-offsite.sh" "${fetch_args[@]}"; then
		die "Cannot fetch a run from the off-site bucket: nothing verified"
	fi
fi
if [ ! -d "$DIR" ]; then
	die "${DIR} is not a directory"
fi
# shellcheck disable=SC2034 # read by backup-lib.sh functions
BACKUP_DIR="$DIR"

# The run: --timestamp, or else the newest run manifest of DIR.
if [ -n "$TIMESTAMP" ]; then
	MANIFEST="$(manifest_of "$TIMESTAMP")"
else
	MANIFEST="$(manifests_newest_first | head -1)"
fi
if [ -z "$MANIFEST" ]; then
	die "No run manifest${TIMESTAMP:+ for run ${TIMESTAMP}} in ${DIR}/manifests: nothing to verify"
fi
RUN="${MANIFEST##*/manifest_}"
RUN="${RUN%%.json*}"
RUN_DATE="$(date -u -d "@$(stamp_epoch "$RUN")" '+%Y-%m-%d %H:%M:%S UTC' 2>/dev/null || echo "$RUN")"

banner "Trading Model — Backup Key Verification" "Key: ${PUBLIC_KEY}" \
	"Run: ${RUN} (${RUN_DATE})" "Components: ${PARTS[*]}"

FAILURES=0
RESULTS=()
# bad <log message> <result>: one failed component.
bad() {
	fail "$1"
	RESULTS+=("FAIL $2")
	FAILURES=$((FAILURES + 1))
}

# The manifest is sealed for the same recipients as the dumps: a key that
# cannot open it cannot open them either.
case "$MANIFEST" in
*.age) ;;
*)
	die "Run ${RUN} is not encrypted (${MANIFEST}): there is no key to verify"
	;;
esac
if ! open_backup "$MANIFEST" </dev/null >/dev/null 2>&1; then
	die "The run manifest $(basename "$MANIFEST") does not decrypt with ${PUBLIC_KEY}"
fi
ok "Run manifest decrypted"

for part in "${PARTS[@]}"; do
	if ! read_manifest_entry "$part" "$MANIFEST"; then
		RESULTS+=("FAIL ${part}: run manifest unreadable")
		FAILURES=$((FAILURES + 1))
		continue
	fi
	if [ -z "$MANIFEST_ENTRY" ]; then
		bad "${part}: absent from run ${RUN} (its dump failed)" "${part}: absent from the run manifest"
		continue
	fi
	read -r path size sha <<<"$MANIFEST_ENTRY"
	file="${DIR}/${path}"
	if [ ! -f "$file" ]; then
		bad "${part}: ${path} is missing" "${part}: ${path} missing"
		continue
	fi
	case "$file" in
	*.age) ;;
	*)
		bad "${part}: ${path} is not encrypted" "${part}: ${path} not encrypted"
		continue
		;;
	esac
	# Whole file into sha256sum (pipefail: age's own status counts).
	if ! actual="$(age -d -i "$IDENTITY" "$file" | sha256sum | cut -d' ' -f1)"; then
		bad "${part}: ${path} does not decrypt with ${PUBLIC_KEY}" "${part}: ${path} does not decrypt with this key"
		continue
	fi
	actual_size="$(file_size "$file")"
	if [ "$actual_size" != "$size" ] || [ "$actual" != "$sha" ]; then
		bad "${part}: ${path} decrypts but differs from the run manifest (${actual_size} bytes, sha256 ${actual})" "${part}: ${path} differs from the run manifest"
		continue
	fi
	ok "${part}: ${path} decrypted, sha256 verified"
	RESULTS+=("OK   ${part}: ${path} (${size} bytes)")
done

VERDICT="PASS (${#PARTS[@]} component(s) decrypted)"
[ "$FAILURES" -eq 0 ] || VERDICT="FAIL (${FAILURES} of ${#PARTS[@]} component(s))"
banner "Verified at: $(date -u '+%Y-%m-%d %H:%M:%S UTC')" "Key: ${PUBLIC_KEY}" \
	"Run: ${RUN} (${RUN_DATE})" "${RESULTS[@]}" "Result: ${VERDICT}"
[ "$FAILURES" -eq 0 ]
