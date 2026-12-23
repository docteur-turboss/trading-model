#!/usr/bin/env bash
# scripts/risk-admin.sh: JSON escaping, scope, usage errors (DRY_RUN), HTTP error exit code. Needs jq.
set -euo pipefail
S="$(dirname "$0")/../../scripts/risk-admin.sh"
export DRY_RUN=true

reason="it's \"bad\" \$HOME"
out=$(bash "$S" engage --reason "$reason")
[ "$(sed -n 1p <<<"$out")" = "POST /v1/risk-execution/admin/kill-switch" ] || { echo "FAIL route"; exit 1; }
[ "$(sed -n '2,$p' <<<"$out" | jq -r .reason)" = "$reason" ] || { echo "FAIL escaping"; exit 1; }
[ "$(bash "$S" rearm --reason r | sed 1d | jq -r .scope)" = global ] || { echo "FAIL global"; exit 1; }
[ "$(bash "$S" rearm --reason r --symbol BTCUSDT | sed 1d | jq -r .symbol)" = BTCUSDT ] || { echo "FAIL symbol"; exit 1; }
[ "$(bash "$S" reduce --symbol BTCUSDT --quantity 0.5 | sed 1d | jq -c .)" = '{"symbol":"BTCUSDT","quantity":0.5}' ] || { echo "FAIL reduce"; exit 1; }
[ "$(bash "$S" engage --local --reason r --symbol BTCUSDT | sed -n 1p)" = "POST /v1/admin/kill-switch" ] || { echo "FAIL local"; exit 1; }
for bad in "rearm --local --reason r" "engage" "engage --reason" "bogus" "" "reduce --symbol BTCUSDT" "reduce --symbol BTCUSDT --quantity 1e9x"; do
  # shellcheck disable=SC2086
  if bash "$S" $bad >/dev/null 2>&1; then echo "FAIL usage: $bad"; exit 1; fi
done
# curl stub: wants the key on stdin (Git Bash's curl cannot read <(...)) and the body as an argument; then, like an
# HTTP 403, it fails only when asked to with --fail-with-body.
stub=$(mktemp -d)
trap 'rm -rf "$stub"' EXIT
cat >"$stub/curl" <<'STUB'
#!/usr/bin/env bash
[[ "$(cat)" = "x-api-key: k" && " $* " == *" -H @- "* && " $* " == *' --data-binary {'* ]] || exit 26
printf '{"error":"forbidden"}'
[[ " $* " != *" --fail-with-body "* ]] || exit 22
STUB
chmod +x "$stub/curl"
for args in "engage --reason r" "rearm --reason r" "reduce --symbol BTCUSDT --quantity 1"; do
  # shellcheck disable=SC2086
  if out=$(PATH="$stub:$PATH" DRY_RUN=false RISK_ADMIN_URL=https://x RISK_ADMIN_KEY=k bash "$S" $args); then echo "FAIL http error: $args"; exit 1; fi
  [ "$out" = '{"error":"forbidden"}' ] || { echo "FAIL error body: $args"; exit 1; }
done
echo "risk-admin tests passed"
