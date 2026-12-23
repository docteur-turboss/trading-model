#!/usr/bin/env bash
# probe_availability (issue #703) against a stub kubectl whose port-forward
# serves HTTP from a node process: 200 -> 0 failures, 503 -> failures > 0,
# every route of PROBE_ROUTES is requested, and the key never
# reaches the output.
#   bash tests/k8s/probe-availability.test.sh
# shellcheck source=tests/k8s/test-lib.sh
. "$(dirname "$0")/test-lib.sh"
trap 'kill $(jobs -p) 2>/dev/null || true; rm -rf "$WORK"' EXIT

stub kubectl <<'STUB'
#!/usr/bin/env bash
# `port-forward svc/x PORT:8080`: serve the status code in $STUB_STATUS_FILE.
port="${@: -1}"; port="${port%%:*}"
exec node -e '
const fs = require("fs");
require("http").createServer((q, r) => {
  fs.appendFileSync(process.env.STUB_PATHS_FILE, `${q.url}\n`);
  r.statusCode = Number(fs.readFileSync(process.env.STUB_STATUS_FILE, "utf8"));
  r.end("stub-body");
}).listen(Number(process.argv[1]));' "$port"
STUB
export STUB_STATUS_FILE="$WORK/status" STUB_PATHS_FILE="$WORK/paths" PROBE_PORT=18459
K="$WORK/bin/kubectl" NS=test API_KEY="secret-key-value"
PROBE_ROUTES="/v1/audit-logger/events?limit=1 /v2/financial-scraper/candles/symbols/BTCUSDT?limit=1"
# shellcheck source=tests/k8s/probe-availability.sh
. "$ROOT/tests/k8s/probe-availability.sh"

run() { # $1 = status code, $2 = seconds
	echo "$1" >"$STUB_STATUS_FILE"
	rm -f "$WORK/stop" "$WORK/count"
	probe_availability "$WORK/stop" "$WORK/count" >"$WORK/log" 2>&1 &
	local pid=$!
	sleep "$2"
	touch "$WORK/stop"
	wait "$pid" || true
	read -r requests failures <"$WORK/count"
}

echo 200 >"$STUB_STATUS_FILE"
probe_wait_ready 2>/dev/null || true # the stub (a node process) must listen before the first counted request
run 200 5
[ "$requests" -ge 1 ] && [ "$failures" = 0 ] && ok "200: $requests requests, 0 failed" || ko "200: $requests requests, $failures failed"

for route in "/v1/audit-logger/events?limit=1" "/v2/financial-scraper/candles/symbols/BTCUSDT?limit=1"; do
	grep -qxF "$route" "$WORK/paths" && ok "requested $route" || ko "never requested $route"
done

run 503 3
[ "$failures" -ge 1 ] && ok "503: $failures of $requests failed" || ko "503 not detected: $requests requests, $failures failed"

grep -q "answered 503: stub-body" "$WORK/log" && ok "failure keeps the body" || ko "body missing from the failure line"

# probe_wait_ready: 503 never turns 2xx -> fails with the body; 200 -> passes.
if (
	trap 'kill $(jobs -p) 2>/dev/null || true' EXIT
	PROBE_READY_TIMEOUT=3 probe_wait_ready 2>"$WORK/wait.log"
); then ko "wait_ready passed on 503"
elif grep -q "not ready before the upgrade, answered 503: stub-body" "$WORK/wait.log"; then ok "wait_ready fails on 503 with the body"
else ko "wait_ready 503 not reported"; fi
echo 200 >"$STUB_STATUS_FILE"
( trap 'kill $(jobs -p) 2>/dev/null || true' EXIT; probe_wait_ready ) && ok "wait_ready passes on 200" || ko "wait_ready failed on 200"

! grep -q "secret-key-value" "$WORK/log" && ok "key not logged" || ko "key leaked in the log"

exit "$FAILED"
