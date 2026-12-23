#!/usr/bin/env bash
# Kill switch of risk-execution, from the operator's machine (runbook-risk-execution.md).
# Usage: bash scripts/risk-admin.sh status
#        bash scripts/risk-admin.sh engage|rearm --reason "<text>" [--symbol BTCUSDT]
#        bash scripts/risk-admin.sh engage --local --reason "<text>" [--symbol S]   (gateway down: kubectl exec, actor break-glass)
#        bash scripts/risk-admin.sh reduce --symbol BTCUSDT --quantity 0.5   (sell, allowed under the switch: policy §4.1)
# Scope is global without --symbol, symbol with it. `status` accepts only the service's own SVID, so it runs
# from the pod (kubectl exec). `engage`/`rearm`/`reduce` go through the gateway (scope risk:admin, risk:rearm for rearm, ADR-0059): the
# API key name is the actor. Env: RISK_ADMIN_URL (edge-proxy base URL), RISK_ADMIN_KEY (API key),
# NAMESPACE, DRY_RUN=true (prints the request, calls nothing). Needs jq, curl >= 7.76; kubectl for status.
# Exits non-zero on an HTTP error answer, after printing its body, or after 30 s without one (the order may
# still have been applied: check with `status`).

set -euo pipefail

NAMESPACE=${NAMESPACE:-trading-model-staging}
DRY_RUN=${DRY_RUN:-false}

die() { echo "[risk-admin] ERROR: $*" >&2; exit 1; }
usage() { die "usage: risk-admin.sh status | engage|rearm --reason <text> [--symbol <SYMBOL>] | engage --local ... | reduce --symbol <SYMBOL> --quantity <N>"; }

cmd=${1:-}
[ $# -gt 0 ] && shift
reason="" symbol="" quantity="" local=false
while [ $# -gt 0 ]; do
  case "$1" in
    --local) local=true; shift ;;
    --reason) [ $# -ge 2 ] || usage; reason=$2; shift 2 ;;
    --symbol) [ $# -ge 2 ] || usage; symbol=$2; shift 2 ;;
    --quantity) [ $# -ge 2 ] || usage; quantity=$2; shift 2 ;;
    *) usage ;;
  esac
done

case "$cmd" in
  status) method=GET; path=/admin/status ;;
  engage) method=POST; path=/v1/risk-execution/admin/kill-switch ;;
  rearm) method=POST; path=/v1/risk-execution/admin/kill-switch/rearm ;;
  reduce) method=POST; path=/v1/risk-execution/admin/reduce ;;
  *) usage ;;
esac
[ "$local" = false ] || [ "$cmd" = engage ] || usage
[ "$local" = false ] || path=/v1/admin/kill-switch
if [ "$cmd" = reduce ]; then
  [ -n "$symbol" ] && [[ $quantity =~ ^[0-9]*\.?[0-9]+$ ]] || usage
elif [ "$cmd" != status ] && [ -z "$reason" ]; then usage; fi

body=""
if [ "$cmd" = reduce ]; then
  body=$(jq -na --arg s "$symbol" --argjson q "$quantity" '{symbol:$s,quantity:$q}')
elif [ "$method" = POST ]; then
  body=$(jq -na --arg r "$reason" --arg s "$symbol" \
    'if $s == "" then {scope:"global"} else {scope:"symbol",symbol:$s} end + {reason:$r}')
fi

if [ "$DRY_RUN" = true ]; then
  echo "$method $path"
  [ -z "$body" ] || echo "$body"
  exit 0
fi

if [ "$method" = POST ] && [ "$local" = false ]; then
  : "${RISK_ADMIN_URL:?set RISK_ADMIN_URL}" "${RISK_ADMIN_KEY:?set RISK_ADMIN_KEY}"
  # Key on stdin: not in argv (#2680), and Git Bash's curl cannot read <(...). Body is ASCII (jq -a) to survive argv on Windows.
  printf 'x-api-key: %s' "$RISK_ADMIN_KEY" | curl --max-time 30 --fail-with-body -sS -H @- -H content-type:application/json --data-binary "$body" "$RISK_ADMIN_URL$path"
  echo
  exit 0
fi

pod=$(kubectl get pods -n "$NAMESPACE" -l app.kubernetes.io/component=risk-execution -o jsonpath='{.items[0].metadata.name}')
[ -n "$pod" ] || die "no risk-execution pod in $NAMESPACE"
kubectl exec -n "$NAMESPACE" "$pod" -c risk-execution -- node /app/probe.js "https://localhost:3000$path" ${body:+"$body"}
echo
