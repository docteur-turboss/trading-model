#!/usr/bin/env bash
# `deploy-k8s.sh verify-release` (issue #425), off any cluster: a stub `kubectl`
# answers the Secret, the edge-proxy call and Prometheus. Checks the pass, each
# failing check, the key never on a command line, and the repeated window. Needs jq.
#   bash tests/k8s/verify-release.test.sh
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
DEPLOY="$ROOT/deploy/k8s/scripts/deploy-k8s.sh"
WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT
FAILED=0
pass() { echo "  ✓ $*"; }
failed() { echo "  ✗ $*"; FAILED=1; }

mkdir -p "$WORK/bin"
cat >"$WORK/bin/kubectl" <<'STUB'
#!/usr/bin/env bash
DEFAULT_FRESH='{"data":{"result":[{"value":[0,"42"]}]}}'
DEFAULT_ALERTS='{"data":{"result":[]}}'
echo "$*" >>"$STUB_DIR/kubectl.log"
case "$*" in
*cluster-info* | "auth can-i"*) ;;
*"get secret"*gateway-canary-key*) printf 'secret-key' | base64 ;;
*"exec -i"*api-gateway*) cat >"$STUB_DIR/stdin"; printf '%s' "${STUB_CODE:-200}" ;;
*prometheus-0*"fs_candles_persisted_total"*) echo "${STUB_FRESH:-$DEFAULT_FRESH}" ;;
*prometheus-0*ALERTS*) echo "${STUB_ALERTS:-$DEFAULT_ALERTS}" ;;
*risk-execution*admin/status*) echo "{\"killSwitch\":{\"global\":\"${STUB_RISK_REASON:-operator}\"}}" ;;
*) echo "unexpected kubectl call: $*" >&2; exit 9 ;;
esac
STUB
# The window loop counts real SECONDS: an instant sleep made it spin until the
# deadline. One real second per call keeps the test short and bounded.
printf '#!/usr/bin/env bash\necho "$*" >>"$STUB_DIR/sleep.log"\nexec /usr/bin/sleep 1\n' >"$WORK/bin/sleep"
chmod +x "$WORK/bin/"*
export PATH="$WORK/bin:$PATH" STUB_DIR="$WORK" VERIFY_WINDOW_SECONDS=0
run() { : >"$WORK/kubectl.log"; : >"$WORK/sleep.log"; bash "$DEPLOY" verify-release >"$WORK/out" 2>&1; }

echo "healthy release"
if run; then pass "passes"; else failed "should pass"; cat "$WORK/out"; fi
grep -qx "secret-key" "$WORK/stdin" && pass "canary key sent on stdin" || failed "key not sent"
grep -q "secret-key" "$WORK/kubectl.log" && failed "key on a command line" || pass "key not on a command line"

echo "-n reaches the prerequisite check (issue #3299)"
: >"$WORK/kubectl.log"; bash "$DEPLOY" -n other firing-critical >/dev/null 2>&1 || true
grep -qx "auth can-i get deployments -n other" "$WORK/kubectl.log" && pass "checks the -n namespace" || failed "prerequisite check ignored -n"

echo "API call fails"
if STUB_CODE=401 run; then failed "401 should fail"; else pass "fails"; fi
grep -q "answered 401" "$WORK/out" && pass "names the status" || failed "no status in message"

echo "no fresh data"
if STUB_FRESH='{"data":{"result":[]}}' run; then failed "no data should fail"; else pass "fails"; fi

echo "staging: VERIFY_REQUIRE_FRESH_DATA=false"
if STUB_FRESH='{"data":{"result":[]}}' VERIFY_REQUIRE_FRESH_DATA=false run; then pass "no data passes"; else failed "no data should pass"; cat "$WORK/out"; fi
grep -q "fs_candles_persisted_total" "$WORK/kubectl.log" && failed "data still queried" || pass "data not queried"
grep -q "MarketDataStale" "$WORK/kubectl.log" && pass "MarketDataStale excluded from the alert query" || failed "MarketDataStale not excluded"

echo "critical alert firing"
if STUB_ALERTS='{"data":{"result":[{"metric":{"alertname":"MarketDataStale"}}]}}' run; then failed "critical alert should fail"; else pass "fails"; fi
grep -q "MarketDataStale" "$WORK/out" && pass "names the alert" || failed "alert not named"

echo "critical alert already firing before the deploy"
alerts() { printf '{"data":{"result":[%s]}}' "$(IFS=,; echo "$*")"; }
STALE='{"metric":{"alertname":"BackupIncrementalStale","job":"backup-metrics","instance":"x:9118","severity":"critical"}}'
REDIS='{"metric":{"alertname":"RedisDown","severity":"critical"}}'
HB_A='{"metric":{"alertname":"HeartbeatStopped","job":"audit-logger","severity":"critical"}}'
HB_B='{"metric":{"alertname":"HeartbeatStopped","job":"api-gateway","severity":"critical"}}'
# The baseline is what firing-critical wrote before the deploy.
baseline() { : >"$WORK/kubectl.log"; STUB_ALERTS="$(alerts "$@")" bash "$DEPLOY" firing-critical >"$WORK/baseline"; }
baseline "$STALE"
grep -q 'alertname!%3D%22Watchdog%22' "$WORK/kubectl.log" && pass "firing-critical excludes Watchdog" || failed "Watchdog not excluded from firing-critical"
if STUB_ALERTS="$(alerts "$STALE")" VERIFY_BASELINE_FILE="$WORK/baseline" run; then pass "baseline alert alone passes"; else failed "baseline alert should pass"; cat "$WORK/out"; fi
grep -q "firing before the deploy, not blocking: BackupIncrementalStale{instance=x:9118, job=backup-metrics}" "$WORK/out" && pass "reports the baseline alert" || { failed "baseline alert not reported"; cat "$WORK/out"; }
if STUB_ALERTS="$(alerts "$STALE" "$REDIS")" VERIFY_BASELINE_FILE="$WORK/baseline" run; then failed "new alert should fail"; else pass "new alert fails"; fi
grep -q "critical alert(s) firing: RedisDown$" "$WORK/out" && pass "names only the new alert" || { failed "new alert not named alone"; cat "$WORK/out"; }
if STUB_ALERTS="$(alerts "${STALE/x:9118/y:9118}")" VERIFY_BASELINE_FILE="$WORK/baseline" run; then pass "same alertname + job on a new instance passes"; else failed "same alertname + job should pass"; cat "$WORK/out"; fi
if STUB_ALERTS="$(alerts "${STALE/backup-metrics/other}")" VERIFY_BASELINE_FILE="$WORK/baseline" run; then failed "same alertname, other job should fail"; else pass "same alertname, other job fails"; fi
# Run 45097230002: the baseline had run=incremental, the alert came back without it.
STALE_RUN="${STALE/\"job\"/\"run\":\"incremental\",\"job\"}"
baseline "$STALE_RUN"
if STUB_ALERTS="$(alerts "$STALE")" VERIFY_BASELINE_FILE="$WORK/baseline" run; then pass "baseline alert without run passes"; else failed "run removed should not block"; cat "$WORK/out"; fi
baseline "$STALE"
if STUB_ALERTS="$(alerts "$STALE_RUN")" VERIFY_BASELINE_FILE="$WORK/baseline" run; then pass "baseline alert with run passes"; else failed "run added should not block"; cat "$WORK/out"; fi
grep -q "firing before the deploy, not blocking: BackupIncrementalStale{instance=x:9118, job=backup-metrics}" "$WORK/out" && pass "reports it" || { failed "not reported"; cat "$WORK/out"; }
baseline "$HB_A"
if STUB_ALERTS="$(alerts "$HB_A" "$HB_B")" VERIFY_BASELINE_FILE="$WORK/baseline" run; then failed "same name, other job should fail"; else pass "same name, other job fails"; fi
grep -q "critical alert(s) firing: HeartbeatStopped{job=api-gateway}$" "$WORK/out" && pass "names the other-job alert" || { failed "other-job alert not named"; cat "$WORK/out"; }

echo "global kill switch of a new environment (state_missing)"
KS='{"metric":{"alertname":"KillSwitchEngaged","job":"risk-execution","mode":"paper","scope":"global","severity":"critical"}}'
if STUB_ALERTS="$(alerts "$KS")" STUB_RISK_REASON=state_missing run; then pass "state_missing passes"; else failed "state_missing should pass"; cat "$WORK/out"; fi
grep -q "KillSwitchEngaged (global, state_missing): not blocking" "$WORK/out" && pass "reports it" || failed "state_missing not reported"
if STUB_ALERTS="$(alerts "$KS")" STUB_RISK_REASON=daily_loss run; then failed "another reason should fail"; else pass "another reason fails"; fi

echo "window: checks repeat"
VERIFY_WINDOW_SECONDS=10 VERIFY_INTERVAL_SECONDS=1 run && pass "passes" || { failed "window should pass"; cat "$WORK/out"; }
[ "$(wc -l <"$WORK/sleep.log")" -ge 2 ] && pass "slept between passes" || failed "no repetition"

exit "$FAILED"
