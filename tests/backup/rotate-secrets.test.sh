#!/usr/bin/env bash
# scripts/rotate-secrets.sh against stub kubectl, sops and openssl.
#   bash tests/backup/rotate-secrets.test.sh
set -euo pipefail

# shellcheck source=test-lib.sh
source "$(dirname "$0")/test-lib.sh"
SCRIPT="$ROOT/scripts/rotate-secrets.sh"

mkdir -p "$WORK/state"
# The SOPS file is plain "  KEY: VALUE" lines here: decrypt prints it, set replaces one line;
# apply copies the Secret on stdin to the live Secret (state/live_<KEY>).
stub kubectl <<'STUB'
#!/usr/bin/env bash
echo "kubectl $*" >>"$STUB_STATE/calls"
case " $* " in
*" apply "*)
	while IFS=': ' read -r k v; do
		case "$k" in [A-Z]*) printf '%s' "$v" >"$STUB_STATE/live_$k" ;; esac
	done
	;;
*" get service "*) echo mysql-0 ;;
*" exec -i "*) cat >/dev/null ;;
*" exec "*) echo "${STUB_SECONDARY-0}" ;;
*" get deployment,statefulset "*) echo statefulset/mysql deployment/audit-logger ;;
*" rollout status "*) [ -z "${STUB_ROLLOUT_FAIL:-}" ] || ! grep -qE "$STUB_ROLLOUT_FAIL" <<<"$*" ;; # STUB_ROLLOUT_FAIL: regex of the failing call
esac
STUB
stub sops <<'STUB'
#!/usr/bin/env bash
echo "sops $*" >>"$STUB_STATE/calls"
file="${*: -1}"
case "$1 $2" in
"decrypt --extract") sed -n "s/^  $(sed -E 's/.*\["([A-Z_]+)"\]$/\1/' <<<"$3"): //p" "$file" ;;
"decrypt "*) [ "${STUB_UNDECRYPTABLE:-0}" = 0 ] && cat "$file" ;;
"set --value-stdin")
	[ "${STUB_SOPS_FAIL:-0}" = 0 ] || exit 1
	file="$3"; k=$(sed -E 's/.*\["([A-Z_]+)"\]$/\1/' <<<"$4"); v=$(cat); v=${v#\"}; v=${v%\"}
	{ grep -v "^  $k: " "$file" || true; echo "  $k: $v"; } >"$file.new" && mv "$file.new" "$file"
	;;
esac
STUB
stub openssl <<'STUB'
#!/usr/bin/env bash
echo "SECRETVALUE$3"
STUB
export PATH="$WORK/bin:$PATH" STUB_STATE="$WORK/state"

run() { # <args...>: fresh state and secrets file; sets OUT and RC
	rm -rf "$WORK/state" && mkdir "$WORK/state"
	printf 'stringData:\n  MYSQL_ROOT_PASSWORD: old\n  AUTH_TOKENS: %s\n' "${SEED_TOKENS:-old}" >"$WORK/secrets.yaml"
	again "$@"
}
# Same state and secrets file as they are.
again() {
	SECRETS_FILE="${FILE:-$WORK/secrets.yaml}" capture bash "$SCRIPT" "$@"
	! calls | grep "^kubectl rollout restart" | grep -qv -- "--as=trading-model-deployer" || failed "rollout restart without --as: $(calls | grep restart)"
}
calls() { cat "$WORK/state/calls" 2>/dev/null || true; }
restarts() { calls | sed -n 's|.*rollout restart deployment/\([a-z-]*\).*|\1|p' | sort | paste -sd ' ' -; }

run --component hmac
[ "$RC" = 1 ] && grep -q Usage <<<"$OUT" && pass "unknown component refused" || failed "unknown component: rc=$RC"
run hmac
[ "$RC" = 1 ] && pass "positional form refused" || failed "positional: rc=$RC"
run --component MYSQL_MIGRATE_PASSWORD
[ "$RC" = 1 ] && grep -q secrets.md <<<"$OUT" && [ -z "$(calls)" ] && pass "database password refused with doc pointer" || failed "database component: rc=$RC"

DRY_RUN=true run --component all
[ "$RC" = 0 ] && [ -z "$(calls)" ] && pass "DRY_RUN calls nothing" || failed "DRY_RUN: rc=$RC calls=$(calls)"

run --component tokens
grep -q "MYSQL_ROOT_PASSWORD: old" "$WORK/secrets.yaml" && ! grep -q "AUTH_TOKENS: old$" "$WORK/secrets.yaml" && [ -f "$WORK/state/live_MYSQL_ROOT_PASSWORD" ] && pass "set keeps other keys, replaces the rotated one, applies" || failed "set result: $(cat "$WORK/secrets.yaml")"
! grep -q SECRETVALUE <<<"$OUT" && pass "no value printed" || failed "value printed"

SEED_TOKENS='op-01:read:old1,svc-team:read:keep2' run --component tokens
tok=$(sed -n 's/^  AUTH_TOKENS: //p' "$WORK/secrets.yaml")
[ "$(restarts)" = "api-gateway" ] && [ "$tok" = "svc-team:read:keep2,op-01:read:SECRETVALUE24" ] && pass "tokens: other key kept, op-01 replaced, api-gateway restarted" || failed "tokens: restarts=$(restarts) value=$tok"
vf=$(sed -n 's/.*written to \(.*\) (0600).*/\1/p' <<<"$OUT")
[ -f "$vf" ] && grep -q '^op-01:read:SECRETVALUE24$' "$vf" && pass "new API key delivered in a 0600 file" || failed "key file: '$vf'"
rm -f "$vf"
SEED_TOKENS='op-01:read+risk:admin:old1' run --component tokens
tok=$(sed -n 's/^  AUTH_TOKENS: //p' "$WORK/secrets.yaml")
[ "$tok" = "op-01:read+risk:admin:SECRETVALUE24" ] && pass "rotation keeps the scopes of an existing key" || failed "scopes kept: $tok"
rm -f "$(sed -n 's/.*written to \(.*\) (0600).*/\1/p' <<<"$OUT")"
API_KEY_NAME=op-owner run --component tokens
[ "$RC" = 1 ] && [ -z "$(calls)" ] && pass "invalid key name refused before any sops/kubectl call" || failed "owner name: rc=$RC calls=$(calls)"
! grep -rq SECRETVALUE "$WORK/state/calls" && pass "no value in kubectl/sops argv" || failed "value in argv"

run
[ "$(restarts)" = "api-gateway" ] && pass "default rotates all" || failed "all: restarts=$(restarts)"

# Database passwords: add new (old stays valid) -> apply Secret -> restart -> drop old.
steps() { calls | sed -n -e 's/.*\(RETAIN CURRENT\|DISCARD OLD\|resetpass\|ACL SETUSER\).*/\1/p' -e 's/^kubectl apply.*/apply/p' -e 's/^kubectl rollout restart.*/restart/p' | paste -sd ' ' -; }
run --component mysql
[ "$RC" = 0 ] && [ "$(steps)" = "RETAIN CURRENT apply restart DISCARD OLD" ] && pass "mysql: RETAIN -> apply -> restart -> DISCARD" || failed "mysql order: rc=$RC steps=$(steps)"
STUB_ROLLOUT_FAIL=. run --component mysql
[ "$RC" != 0 ] && ! calls | grep -q "DISCARD OLD" && pass "mysql: failed rollout keeps the old password" || failed "mysql rollout failure: rc=$RC"
STUB_SECONDARY=1 run --component mysql
[ "$RC" != 0 ] && ! calls | grep -q "RETAIN CURRENT" && [ -z "$(restarts)" ] && pass "mysql: existing secondary password refused before RETAIN" || failed "mysql guard: rc=$RC"
for c in migrator retention audit; do
	run --component "$c"
	user=$c dep= want="RETAIN CURRENT apply DISCARD OLD"
	[ "$c" != audit ] || user=audit-logger dep=audit-logger want="RETAIN CURRENT apply restart DISCARD OLD"
	[ "$RC" = 0 ] && [ "$(steps)" = "$want" ] && [ "$(restarts)" = "$dep" ] && calls | grep -q "ALTER USER '$user'" && pass "$c: $want" || failed "$c order: rc=$RC steps=$(steps)"
	DRY_RUN=true run --component "$c"
	[ "$RC" = 0 ] && [ -z "$(calls)" ] && pass "$c: DRY_RUN calls nothing" || failed "$c DRY_RUN: rc=$RC"
done
run --component exporter
[ "$RC" = 1 ] && [ -z "$(calls)" ] && pass "exporter refused (restarts the single MySQL pod)" || failed "exporter: rc=$RC"
STUB_SECONDARY= run --component migrator
[ "$RC" != 0 ] && ! calls | grep -q "RETAIN CURRENT" && pass "absent MySQL user refused before RETAIN" || failed "absent user: rc=$RC"
run --component REDIS_AUDIT_LOGGER_PASSWORD
[ "$RC" = 1 ] && [ -z "$(calls)" ] && pass "REDIS_* key refused" || failed "redis key: rc=$RC"
run --component redis
[ "$RC" = 1 ] && [ -z "$(calls)" ] && pass "redis without REDIS_USER refused" || failed "redis no user: rc=$RC"
REDIS_USER=risk-execution run --component redis
[ "$RC" = 0 ] && grep -q "REDIS_RISK_EXECUTION_PASSWORD: SECRETVALUE24" "$WORK/secrets.yaml" && [ "$(calls | sed -n 's|^kubectl rollout restart \([a-z/-]*\).*|\1|p' | paste -sd ' ' -)" = "statefulset/redis statefulset/risk-execution" ] && pass "redis: key set, pod then service restarted" || failed "redis: rc=$RC restarts=$(calls | grep restart)"
REDIS_USER=admin-interface run --component redis
[ "$RC" = 0 ] && [ "$(restarts)" = "admin-interface" ] && pass "redis admin-interface: service restarted" || failed "redis admin-interface: rc=$RC"
REDIS_USER=exporter run --component redis
[ "$RC" = 0 ] && [ "$(restarts)" = "" ] && calls | grep -q "restart statefulset/redis" && pass "redis exporter: pod only" || failed "redis exporter: rc=$RC"
REDIS_USER=risk-execution DRY_RUN=true run --component redis
[ "$RC" = 0 ] && [ -z "$(calls)" ] && pass "redis: DRY_RUN calls nothing" || failed "redis DRY_RUN: rc=$RC"

run --component auto
[ "$RC" = 0 ] && [ "$(calls | grep -c 'rollout restart statefulset/redis')" = 7 ] && ! calls | grep -q AUTH_TOKENS && pass "auto: mysql users then every redis user, no tokens" || failed "auto: rc=$RC"
DRY_RUN=true run --component auto
[ "$RC" = 0 ] && [ -z "$(calls)" ] && pass "auto: DRY_RUN lists, calls nothing" || failed "auto DRY_RUN: rc=$RC"
# Unhealthy staging: nothing is touched.
STUB_ROLLOUT_FAIL='statefulset/mysql.*timeout=60s' run --component auto
[ "$RC" != 0 ] && ! calls | grep -qE "rollout restart|kubectl apply" && pass "auto: unhealthy staging, nothing rotated" || failed "auto unhealthy: rc=$RC"
# Failure in the middle: audit's restart rollout fails after mysql, migrator, retention are done.
STUB_ROLLOUT_FAIL='audit-logger.*timeout=120s' run --component auto
[ "$RC" != 0 ] && [ "$(calls | grep -c 'kubectl apply')" = 4 ] && ! calls | grep -q "statefulset/redis" && pass "auto: stops at the first failure, later components untouched" || failed "auto midway: rc=$RC"
run --component tokens
rm -f "$WORK/state/calls"
printf 'stringData:\n  A: CHANGE_ME\n' >"$WORK/secrets.yaml"
again --component tokens
[ "$RC" = 1 ] && grep -q CHANGE_ME <<<"$OUT" && ! calls | grep -q "sops set\|kubectl" && pass "placeholder file refused before set/apply" || failed "placeholders: rc=$RC calls=$(calls)"

STUB_UNDECRYPTABLE=1 run --component tokens
[ "$RC" = 1 ] && ! calls | grep -q "sops set\|kubectl" && pass "undecryptable file refused before set/apply" || failed "undecryptable: rc=$RC"

STUB_SOPS_FAIL=1 run --component tokens
[ "$RC" = 1 ] && ! calls | grep -q "kubectl apply" && pass "sops set failure stops before apply" || failed "sops failure: rc=$RC"

run --component tokens
FILE="$WORK/missing.yaml" again --component tokens
[ "$RC" = 1 ] && pass "missing secrets file refused" || failed "missing file: rc=$RC"

exit "$FAILED"
