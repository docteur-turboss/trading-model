#!/usr/bin/env bash
# Canary gate of deploy-k8s.sh (issue #421), off any cluster: a stub `kubectl`
# serves a primary Deployment, ready endpoints and per-service /metrics, and logs
# every call. Checks `canary-all` (parallel canaries, one observation window):
# a readiness-only service without traffic passes, a service without traffic or
# with errors fails, and a failure removes every canary. Needs jq.
#   bash tests/k8s/canary-gate.test.sh
# shellcheck source=tests/k8s/test-lib.sh
. "$(dirname "$0")/test-lib.sh"

DEPLOY="$ROOT/deploy/k8s/scripts/deploy-k8s.sh"


mkdir "$WORK/metrics"
stub kubectl <<'STUB'
#!/usr/bin/env bash
# Stub kubectl: logs "<verb> <resource>" lines; /metrics come from $STUB_DIR/metrics/<service>.
echo "$*" >>"$STUB_DIR/kubectl.log"
svc_of() { sed -E 's/.*(api-gateway|model-evaluator|audit-logger).*/\1/' <<<"$*"; }
case "$*" in
*"cluster-info"*) ;;
*"get deployment"*"-o jsonpath"*) echo 2 ;;
*"get deployment"*"-o json"*)
	s="$(svc_of "$*")"
	echo "{\"metadata\":{\"name\":\"$s\"},\"spec\":{\"replicas\":2,\"selector\":{\"matchLabels\":{}},\"template\":{\"metadata\":{\"labels\":{}},\"spec\":{\"containers\":[{\"name\":\"$s\",\"image\":\"old\"}]}}}}"
	;;
*"get endpointslices"*)
	s="$(sed -E 's/.*service-name=([a-z-]+).*/\1/' <<<"$*")"
	echo "{\"items\":[{\"endpoints\":[{\"targetRef\":{\"name\":\"$s-canary-abc\"}},{\"targetRef\":{\"name\":\"$s-old\"}}]}]}"
	;;
*"get pods"*) s="$(sed -E 's/.*component=([a-z-]+),.*/\1/' <<<"$*")"; echo "pod/$s-canary-abc" ;;
*"exec -n"*)
	s="$(sed -E 's/.*-c ([a-z-]+) .*/\1/' <<<"$*")"
	[ -f "$STUB_DIR/metrics/$s" ] && cat "$STUB_DIR/metrics/$s" || exit 1
	;;
*"apply"*) cat >/dev/null ;;
esac
STUB
# jq.exe (Git Bash on Windows) ends lines with CRLF: strip it so the script's `read` works.
JQ="$(command -v jq)"
stub jq <<WRAP
#!/usr/bin/env bash
"$JQ" "\$@" | sed "s/[[:cntrl:]]\$//"
WRAP
printf '#!/usr/bin/env bash
echo "$*" >>"$STUB_DIR/sleep.log"
' | stub sleep
export STUB_DIR="$WORK" CANARY_GATE_SECONDS=0 CANARY_MIN_REQUESTS=20 CANARY_READINESS_ONLY=model-evaluator

metrics() { # <service> <ok requests> <5xx requests>
	printf 'http_requests_total{path="/v1/x",status="200"} %s\nhttp_requests_total{path="/v1/x",status="500"} %s\nhttp_requests_total{path="/health/ready",status="200"} 999\n' "$2" "$3" >"$WORK/metrics/$1"
}
run() { : >"$WORK/kubectl.log"; : >"$WORK/sleep.log"; bash "$DEPLOY" canary-all "" 10 api-gateway model-evaluator audit-logger >"$WORK/out" 2>&1; }
# The pre-start clean-up in canary_start uses --wait=true: only the abort / cleanup deletes (without it) prove removal.
deleted_all() { for s in api-gateway model-evaluator audit-logger; do grep "delete deployment.* $s-canary" "$WORK/kubectl.log" | grep -qv -- "--wait=true" || return 1; done; }

echo "healthy services + readiness-only model-evaluator without traffic"
metrics api-gateway 100 1; metrics audit-logger 50 0; rm -f "$WORK/metrics/model-evaluator"
if run; then ok "gate passes"; else ko "gate should pass"; cat "$WORK/out"; fi
grep -q "readiness-only" "$WORK/out" && ok "model-evaluator logged as readiness-only" || ko "no readiness-only log"
[ "$(grep -cx 0 "$WORK/sleep.log")" -eq 1 ] && ok "one observation window for all canaries" || ko "not a single window"
[ "$(grep -c "scale deployment" "$WORK/kubectl.log")" -eq 3 ] && ok "3 canaries scaled to 0" || ko "canaries not scaled down"

echo "service without traffic"
metrics api-gateway 100 0; metrics audit-logger 3 0
if run; then ko "no-signal service should fail"; else ok "gate fails"; fi
grep -q "audit-logger-canary saw 3 requests" "$WORK/out" && ok "names the starved service" || ko "wrong message"
# the failed canary is deleted by the abort and every other one by the cleanup
deleted_all && ok "every canary removed" || ko "canary left behind"

echo "service in error"
metrics audit-logger 50 0; metrics api-gateway 10 90
if run; then ko "error-rate service should fail"; else ok "gate fails"; fi
grep -q "api-gateway-canary error rate 90%" "$WORK/out" && ok "reports the error rate" || ko "wrong message"
deleted_all && ok "every canary removed" || ko "canary left behind"

echo "verified digests file"
metrics api-gateway 100 0; metrics audit-logger 50 0; rm -f "$WORK/metrics/model-evaluator"
printf 'api-gateway sha256:aaa
model-evaluator sha256:bbb
' >"$WORK/digests"
export CANARY_DIGESTS_FILE="$WORK/digests"
if run; then ko "service missing from the digests file should fail"; else ok "gate fails"; fi
grep -q "No verified digest for audit-logger" "$WORK/out" && ok "names the missing digest" || ko "wrong message"
printf 'audit-logger sha256:ccc
' >>"$WORK/digests"
run && grep -q "image .*/api-gateway@sha256:aaa" "$WORK/out" && ok "canary runs the verified digest" || { ko "digest not used"; cat "$WORK/out"; }

exit "$FAILED"
