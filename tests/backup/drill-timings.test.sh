#!/usr/bin/env bash
# Tests of tests/backup/drill-timings.sh: JSON content, GitHub summary, budget
# (fail / warn / disabled), invalid settings, component timings read from the
# output of scripts/restore-k8s.sh (issue #329).
set -euo pipefail

# shellcheck source=test-lib.sh
source "$(dirname "$0")/test-lib.sh"

# shellcheck source=drill-timings.sh
source "$ROOT/tests/backup/drill-timings.sh"


json_field() { node -e 'const v = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8")); console.log(String(process.argv[2].split(".").reduce((o, k) => o[k], v)))' "$1" "$2"; }

# Runs a drill of `$1` seconds of recovery in a subshell with the given env;
# prints nothing, returns drill_finish's status.
run_drill() {
	local recovery="$1" default_budget="$2"
	(
		trap - EXIT # the subshell inherits the cleanup trap of this script
		export DRILL_TIMINGS_FILE="$WORK/timings.json" GITHUB_STEP_SUMMARY="$WORK/summary.md"
		drill_begin test
		drill_record backup 3
		drill_disaster
		SECONDS=$((SECONDS + recovery))
		drill_record fetch_offsite 5
		drill_finish "$default_budget"
	) >"$WORK/out.txt" 2>&1
}

rm -f "$WORK/summary.md"
check "within budget: exit 0" run_drill 10 100
check "JSON: drill name" test "$(json_field "$WORK/timings.json" drill)" = test
check "JSON: step seconds" test "$(json_field "$WORK/timings.json" steps_seconds.fetch_offsite)" = 5
check "JSON: recovery measured from the disaster" test "$(json_field "$WORK/timings.json" recovery_seconds)" -ge 10
check "JSON: budget not exceeded" test "$(json_field "$WORK/timings.json" budget_exceeded)" = false
check "summary: table row" grep -q '^| fetch_offsite | 5 |$' "$WORK/summary.md"
check "summary: budget respected" grep -q 'respected' "$WORK/summary.md"

check "over budget: exit 1 by default" not run_drill 10 5
check "over budget: ::error:: annotation" grep -q '^::error::test restore drill' "$WORK/out.txt"
check "JSON: budget exceeded" test "$(json_field "$WORK/timings.json" budget_exceeded)" = true

RESTORE_DRILL_BUDGET_MODE=warn check "warn mode: exit 0" run_drill 10 5
check "warn mode: ::warning:: annotation" grep -q '^::warning::test restore drill' "$WORK/out.txt"
RESTORE_DRILL_BUDGET_SECONDS=0 check "budget 0: no check" run_drill 10 5
RESTORE_DRILL_BUDGET_SECONDS=1000 check "RESTORE_DRILL_BUDGET_SECONDS overrides the default" run_drill 10 5
RESTORE_DRILL_BUDGET_MODE=ignore check "unknown mode refused" not run_drill 1 100
RESTORE_DRILL_BUDGET_SECONDS=soon check "non-numeric budget refused" not run_drill 1 100

cat >"$WORK/restore.log" <<'LOG'
[10:00:00] ✓ Every component checked: restoring
[10:00:05] ✓ MongoDB restore complete
[10:00:05] restore-timing component=mongodb seconds=5
[10:01:05] restore-timing component=mysql seconds=60
[10:01:06] restore-timing component=spire seconds=1
[10:01:06] restore-timing component=total seconds=66
LOG
components() {
	(
		trap - EXIT
		export DRILL_TIMINGS_FILE="$WORK/components.json"
		drill_begin test
		drill_record_components "$WORK/restore.log"
		[ "${DRILL_STEP_NAMES[*]}" = "restore_mongodb restore_mysql restore_spire restore_total" ] &&
			[ "${DRILL_STEP_SECONDS[*]}" = "5 60 1 66" ]
	)
}
check "restore-k8s.sh timing lines recorded per component" components

# A drill that dies half way (set -e, die) still leaves a valid JSON and a
# summary with the steps done, status failed, and keeps its exit status; an
# EXIT trap set before drill_begin still runs.
rm -f "$WORK/summary.md" "$WORK/timings.json" "$WORK/prior-trap"
dying_drill() {
	(
		export DRILL_TIMINGS_FILE="$WORK/timings.json" GITHUB_STEP_SUMMARY="$WORK/summary.md"
		trap - EXIT
		trap 'touch "$WORK/prior-trap"' EXIT
		drill_begin test
		drill_record backup 3
		drill_disaster
		exit 7
	) >"$WORK/out.txt" 2>&1
}
dying_status() { dying_drill && return 1 || [ "$?" -eq 7 ]; }
check "dying drill keeps its exit status" dying_status
check "dying drill: JSON status failed" test "$(json_field "$WORK/timings.json" status)" = failed
check "dying drill: steps done are listed" test "$(json_field "$WORK/timings.json" steps_seconds.backup)" = 3
check "dying drill: summary written" grep -q '^| backup | 3 |$' "$WORK/summary.md"
check "dying drill: summary says it stopped" grep -q 'stopped before its end' "$WORK/summary.md"
check "dying drill: earlier EXIT trap still runs" test -f "$WORK/prior-trap"
check "passing drill: JSON status passed" run_drill 1 100
check "passing drill: status passed" test "$(json_field "$WORK/timings.json" status)" = passed

finish "OK: restore drill timings"
