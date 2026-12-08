#!/usr/bin/env bash
# Helper-pod image of scripts/restore-k8s.sh (issue #323): the image of the
# db-backup CronJob without override, a refusal (exit 1) when the
# CronJob is absent, RESTORE_HELPER_IMAGE first. Fake kubectl in the PATH.
set -uo pipefail

# shellcheck source=test-lib.sh
source "$(dirname "$0")/test-lib.sh"
DIGEST="ghcr.io/trading-model/backup-tools@sha256:0123456789abcdef"

mkdir -p "$WORK/backups"
stub kubectl <<'K'
#!/usr/bin/env bash
if [ "$1" = get ] && [ "$2" = cronjob ] && [ -n "${FAKE_CRONJOB_IMAGE:-}" ]; then
  echo -n "$FAKE_CRONJOB_IMAGE"
  exit 0
fi
exit 1
K

# run <env assignments...>: dry run of the spire component, output in $OUT.
run() {
	OUT="$(env PATH="$WORK/bin:$PATH" BACKUP_DIR="$WORK/backups" "$@" \
		bash "$ROOT/scripts/restore-k8s.sh" --dry-run --components spire --timestamp 2026-01-01_000000 2>&1)"
}

run FAKE_CRONJOB_IMAGE="$DIGEST"
check "CronJob present: header shows its digest" out_has "Helper image: ${DIGEST}"
check "CronJob present: no fallback warning" not out_has "falls back"

run FAKE_CRONJOB_IMAGE=
check "CronJob absent: refuses, names the variable" out_has "Restore REFUSED: CronJob db-backup not readable"
check "CronJob absent: no helper image" not out_has "Helper image:"

run FAKE_CRONJOB_IMAGE="$DIGEST" RESTORE_HELPER_IMAGE=registry.example/custom:1
check "override wins" out_has "Helper image: registry.example/custom:1"
check "override: CronJob not used" not out_has "$DIGEST"

finish "restore helper image: all checks passed"
