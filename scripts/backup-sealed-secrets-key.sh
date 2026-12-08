#!/usr/bin/env bash
# =============================================================================
#  Trading Model — Back up the SealedSecrets controller keys off-site
#  Usage:  bash scripts/backup-sealed-secrets-key.sh [--dest DIR]
#          BACKUP_AGE_RECIPIENTS="age1... age1..." BACKUP_S3_BUCKET=s3://bucket/prefix
#          AWS_* (+ RCLONE_S3_ENDPOINT / RCLONE_S3_PROVIDER), SEALED_SECRETS_NAMESPACE
#
#  Exports EVERY controller key Secret, encrypts it with age while it is written
#  (no plaintext on disk) and copies it off-site (ADR-0035, issue #328,
#  docs/deployment/sealed-secrets.md). Run it after every key renewal and every
#  reinstall of the controller. --dest DIR also keeps the encrypted file, once
#  the off-site copy succeeded.
#  Exit 1, and no file left behind, when no key is found, kubectl or age
#  fails, or the off-site copy fails. Needs kubectl, age and rclone (or aws).
# =============================================================================

set -euo pipefail

DEST=""
NAMESPACE="${SEALED_SECRETS_NAMESPACE:-sealed-secrets}"
KEY_LABEL="sealedsecrets.bitnami.com/sealed-secrets-key"
# UTC, like the database backups.
TIMESTAMP="$(date -u +%Y-%m-%d_%H%M%S)"

usage() {
	sed -n 4,6p "$0" | sed 's/^#  //'
}

while [[ $# -gt 0 ]]; do
	case "$1" in
	--dest) DEST="${2:-}"; shift 2 ;;
	-h | --help) usage; exit 0 ;;
	*) echo "Unknown option: $1"; usage; exit 1 ;;
	esac
done

# shellcheck source=backup-lib.sh
source "$(dirname "$0")/backup-lib.sh"

# Key Secrets of the controller as a v1 List, reduced to what the controller
# reads. Data values are base64 (YAML-safe), label values quoted.
# shellcheck disable=SC2016
KEY_TEMPLATE='apiVersion: v1
kind: List
items:
{{- range .items}}
- apiVersion: v1
  kind: Secret
  type: {{.type}}
  metadata:
    name: {{.metadata.name}}
    labels:
{{- range $k, $v := .metadata.labels}}
      {{$k}}: {{printf "%q" $v}}
{{- end}}
  data:
{{- range $k, $v := .data}}
    {{$k}}: {{$v}}
{{- end}}
{{- end}}
'

# Unencrypted keys never leave the cluster.
export BACKUP_REQUIRE_ENCRYPTION=true BACKUP_REQUIRE_OFFSITE=true BACKUP_OFFSITE_LAYOUT=flat
if ! init_encryption; then
	exit 1
fi
if [ -z "${BACKUP_S3_BUCKET:-}" ]; then
	fail "BACKUP_S3_BUCKET is not set: the keys must leave the cluster (s3://bucket/prefix)"
	exit 1
fi
if ! command -v kubectl >/dev/null; then
	fail "kubectl is not installed"
	exit 1
fi

echo ""
echo "══════════════════════════════════════════════════"
echo "  Trading Model — SealedSecrets Key Backup"
echo "  Controller namespace: ${NAMESPACE}"
echo "  Bucket: ${BACKUP_S3_BUCKET:-(none)}"
echo "  Timestamp: ${TIMESTAMP}"
echo "══════════════════════════════════════════════════"
echo ""

# One read: the count, the names logged and the export all come from the same
# answer, so a key renewed meanwhile cannot make the log disagree with the
# file. The export stays in memory and only reaches age through pipes (no
# here-string or heredoc: bash may back them with a temporary file).
if ! EXPORT="$(kubectl -n "$NAMESPACE" get secret -l "$KEY_LABEL" -o go-template="$KEY_TEMPLATE")"; then
	fail "Cannot list the Secrets of ${NAMESPACE}: wrong context or no read access"
	exit 1
fi
KEY_COUNT="$(printf '%s\n' "$EXPORT" | grep -c '^  kind: Secret$' || true)"
if [ "$KEY_COUNT" -eq 0 ]; then
	fail "No Secret labelled ${KEY_LABEL} in ${NAMESPACE}: wrong namespace (SEALED_SECRETS_NAMESPACE) or controller never started"
	exit 1
fi
log "${KEY_COUNT} key(s): $(printf '%s\n' "$EXPORT" | sed -n 's/^    name: //p' | tr '\n' ' ')"

BACKUP_DIR="$(mktemp -d)"
trap 'rm -rf "$BACKUP_DIR"' EXIT
FILE="sealed-secrets-key/sealed-secrets-key_${TIMESTAMP}.yaml${AGE_SUFFIX}"
mkdir -p "$BACKUP_DIR/sealed-secrets-key"
export_keys() {
	printf '%s\n' "$EXPORT"
}
if ! sealed_write "$BACKUP_DIR/$FILE" export_keys; then
	fail "Encryption of the keys failed: nothing written"
	exit 1
fi
ok "Keys exported and encrypted: ${FILE} ($(file_size "$BACKUP_DIR/$FILE") bytes)"

record_output "$BACKUP_DIR/$FILE"
upload_offsite
if [ "$BACKUP_FAILURES" -gt 0 ]; then
	fail "The keys are not off-site: run the script again once the bucket is reachable"
	exit 1
fi
if [ -n "$DEST" ]; then
	if ! mkdir -p "$DEST" || ! cp "$BACKUP_DIR/$FILE" "$DEST/"; then
		fail "The keys are off-site, but the copy to ${DEST} failed"
		exit 1
	fi
	ok "Encrypted copy kept in ${DEST}/$(basename "$FILE")"
fi
ok "SealedSecrets keys backed up to ${BACKUP_S3_BUCKET%/}/${FILE}"
