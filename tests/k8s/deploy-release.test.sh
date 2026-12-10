#!/usr/bin/env bash
# deploy/k8s/scripts/deploy-release.sh (issue #413): `render` pins every
# first-party image of the real overlays by digest (real kubectl kustomize);
# `record` and `rollback` against a stub kubectl. The cluster path (upgrade,
# failure, rollback on kind) is `tests/k8s/run-kind.sh upgrade`.
#   bash tests/k8s/deploy-release.test.sh
# shellcheck source=tests/k8s/test-lib.sh
. "$(dirname "$0")/test-lib.sh"
SCRIPT="$ROOT/deploy/k8s/scripts/deploy-release.sh"
trap 'rm -rf "$WORK" "$ROOT"/deploy/k8s/overlays/.deploy-staging "$ROOT"/deploy/k8s/overlays/.deploy-production' EXIT

IMAGES="financial-scraper trader-trainer api-gateway audit-logger model-evaluator risk-execution decision-consumer spire-tools backup-tools"
for img in $IMAGES; do
	echo "$img sha256:$(printf '%s' "$img" | sha256sum | cut -d' ' -f1)"
done >"$WORK/digests"

for env in staging production; do
	rendered="$(bash "$SCRIPT" render "$ROOT/deploy/k8s/overlays/$env" registry.example/acme "$WORK/digests")"
	unpinned="$(grep -oE 'image: *"?[^ "]*trading-model/[^ "]*' <<<"$rendered" | grep -v '@sha256:' || true)"
	[ -z "$unpinned" ] && ok "$env: every first-party image pinned by digest" || ko "$env: not pinned: $unpinned"
	left="$(grep -cE 'image: *"?ghcr.io/trading-model/' <<<"$rendered" || true)"
	[ "$left" = 0 ] && ok "$env: images moved to the registry" || ko "$env: $left image(s) still on ghcr.io/trading-model"
	grep -q "registry.example/acme/api-gateway@$(awk '$1 == "api-gateway" {print $2}' "$WORK/digests")" <<<"$rendered" &&
		ok "$env: api-gateway at its digest" || ko "$env: api-gateway not at its digest"
done
ruled="$(bash "$SCRIPT" render "$ROOT/deploy/k8s/overlays/staging" r "$WORK/digests" 1.2.3)"
grep -q 'runbook_url: .*/blob/v1.2.3/' <<<"$ruled" && ! grep -q 'runbook_url: .*/blob/main/' <<<"$ruled" &&
	ok "tag 1.2.3: runbook_url on blob/v1.2.3/" || ko "runbook_url not rewritten to the tag"
grep -q 'runbook_url: .*/blob/main/' <<<"$(bash "$SCRIPT" render "$ROOT/deploy/k8s/overlays/staging" r "$WORK/digests" latest)" &&
	ok "tag latest: runbook_url stays on main" || ko "runbook_url moved without a release tag"
: >"$WORK/empty"
bash "$SCRIPT" render "$ROOT/deploy/k8s/overlays/staging" r "$WORK/empty" >/dev/null 2>&1 &&
	ko "render accepted an empty digest file" || ok "render refuses an empty digest file"

bash "$SCRIPT" render "$ROOT/deploy/k8s/overlays/staging" r "$WORK/digests" >"$WORK/render.yaml"
stub kubectl <<'STUB'
#!/usr/bin/env bash
# Revisions: $STUB_REVS "dep=rev" (absent: no Deployment). Undo of $STUB_UNDO_FAILS fails.
# Grace periods: $STUB_GRACE "dep=seconds" (absent: none in the template).
echo "$*" >>"$STUB_LOG"
# Stale record (issue #3134): ConfigMap $STUB_CM created at $STUB_CM_TS, resources created at $STUB_CREATED
# "kind/name=time", revision $STUB_NO_HISTORY "kind/name=rev" gone from the history.
if [ "$1" = get ] && [ "$2" = configmap ]; then [[ $* == *creationTimestamp* ]] && printf '%s' "${STUB_CM_TS:-}" || printf '%b' "${STUB_CM:-}"; exit 0; fi
if [ "$1" = get ] && [[ $* == *creationTimestamp* ]]; then for pair in ${STUB_CREATED:-}; do [ "${pair%%=*}" = "$2" ] && printf '%s' "${pair#*=}"; done; exit 0; fi
if [ "$1" = rollout ] && [ "$2" = history ]; then [ "$3=${6#--revision=}" != "${STUB_NO_HISTORY:-}" ]; exit; fi
# Preflight dry-run: the namespace exists, only the Role backup-runner is live, the node agents are $STUB_AGENTS.
[ "$1" = kustomize ] && { printf '%b' "${STUB_AGENTS:-}"; exit 0; }
[ "$2" = namespace ] && exit 0
[ "$1" = get ] && [ "$2" = roles ] && { echo role.rbac.authorization.k8s.io/backup-runner; exit 0; }
# Rollback prune (issue #3021): the render holds networkpolicy/keep, the live ones are $STUB_NETPOL.
[ "$1" = apply ] && [[ $* == *--dry-run=client* ]] && { cat >/dev/null; echo networkpolicy/keep; exit 0; }
[ "$1" = get ] && [ "$2" = networkpolicies ] && { printf 'networkpolicy/%s
' $STUB_NETPOL; exit 0; }
# API server down: `get deployments` fails while the count in $STUB_API_DOWN is above 0.
if [ "$2" = deployments ] && [ -n "${STUB_API_DOWN:-}" ] && [ "$(cat "$STUB_API_DOWN")" -gt 0 ]; then
	echo $(($(cat "$STUB_API_DOWN") - 1)) >"$STUB_API_DOWN"
	exit 1
fi
if [ "$1" = get ] && [ "$2" = deployment ] && [[ $* == *terminationGracePeriodSeconds* ]]; then
	for pair in $STUB_GRACE; do [ "${pair%%=*}" = "$3" ] && printf '%s' "${pair#*=}"; done
	exit 0
fi
if [ "$1" = get ] && [ "$2" = pods ] && [[ $* == *'.image}'* ]]; then printf '%s' "${STUB_LIVE:-}"; exit 0; fi
if [ "$1" = get ] && [ "$2" = pods ]; then printf "%b" "${STUB_PODS:-}"; exit 0; fi
if [ "$1" = get ] && [[ $2 == statefulset/* ]]; then [[ $* == *updateRevision* ]] && printf '%s-abc' "${2#*/}"; exit 0; fi
# Redis swap (issue #2882): "$STUB_REDIS" = partition replicas updateRevision [image]; pods run revision `old`
# and image $STUB_IMAGE.
# Redis image tag of the template ($STUB_TAG) and images of the live pods ($STUB_LIVE), issue #3794.
if [ "$1" = get ] && [ "$2" = statefulset ] && [[ $* == *'.image}'* ]] && [ -n "${STUB_TAG:-}" ]; then printf 'redis:%s@sha256:x' "$STUB_TAG"; exit 0; fi
if [ "$1" = get ] && [ "$2" = statefulset ] && [[ $* == *partition* ]]; then printf '%s' "${STUB_REDIS:-}"; exit 0; fi
if [ "$1" = get ] && [ "$2" = statefulset ] && [[ $* == *'{.spec.replicas}'* ]]; then printf '%s' "${STUB_REPLICAS:-1}"; exit 0; fi
if [ "$1" = get ] && [ "$2" = pod ] && [[ $* == *image* ]]; then printf '%s' "${STUB_IMAGE:-}"; exit 0; fi
if [ "$1" = get ] && [ "$2" = pod ]; then [[ $* == *podIP* ]] && printf 'ip-%s' "$3" || printf old; exit 0; fi
# Sentinel in $STUB_MASTER: FAILOVER promotes the other pod, unless $STUB_NO_PROMOTE. CLIENT PAUSE
# answers $STUB_PAUSE, the first one $STUB_PAUSE_FIRST when set.
if [ "$1" = exec ] && [ -n "${STUB_MASTER:-}" ]; then
	case "$*" in
	*get-master-addr-by-name*) cat "$STUB_MASTER" ;;
	*"SENTINEL replicas"*) printf 'ip\nip-redis-0\nip\nip-redis-1\n' ;;
	*"INFO replication"*) printf 'master_link_status:up\r\nmaster_repl_offset:7\r\n' ;;
	*"CLIENT PAUSE"*)
		if [ -n "${STUB_PAUSE_FIRST:-}" ] && [ ! -e "$STUB_LOG.paused" ]; then
			: >"$STUB_LOG.paused"
			echo "$STUB_PAUSE_FIRST"
		else echo "${STUB_PAUSE:-OK}"; fi
		;;
	*"SENTINEL FAILOVER"*) [ -n "${STUB_NO_PROMOTE:-}" ] || { [ "$(cat "$STUB_MASTER")" = ip-redis-0 ] && echo ip-redis-1 >"$STUB_MASTER" || echo ip-redis-0 >"$STUB_MASTER"; } ;;
	esac
	exit 0
fi
# Live REDIS_TLS_MODE: $STUB_TLS (default required), none without a StatefulSet.
if [ "$1" = get ] && [[ $* == *REDIS_TLS_MODE* ]]; then [ -n "${STUB_NO_REDIS:-}" ] || printf '%s' "${STUB_TLS:-required}"; exit 0; fi
# Swap marker (annotation trading-model/redis-swap) in the file $STUB_SWAP.
if [ "$1" = get ] && [[ $* == *redis-swap* ]]; then cat "${STUB_SWAP:-/dev/null}"; exit 0; fi
if [ "$1" = patch ]; then
	[[ $* == *'redis-swap":"1"'* ]] && echo 1 >"$STUB_SWAP"
	[[ $* == *'redis-swap":null'* ]] && : >"$STUB_SWAP"
	exit 0
fi
# updateRevision of redis-sentinel: $STUB_SENTINEL (its pod runs `old`).
if [ "$1" = get ] && [ "$2" = statefulset ]; then [ -z "${STUB_NO_REDIS:-}" ] || exit 1; [ "$3" = redis ] && printf 'redis-abc' || printf '%s' "${STUB_SENTINEL:-}"; exit 0; fi
[ "$1" = exec ] && [ -n "${STUB_IDS:-}" ] && { printf '%b' "$STUB_IDS"; exit 0; }
[ "$1" = exec ] && exit 0
if [ "$1" = create ] && [ "$2" = job ]; then cat "$STUB_JOB_JSON"; exit 0; fi
if [ "$1" = get ] && [[ $2 == job/* ]]; then printf '%s ' "${STUB_JOB_STATE:-Complete}"; exit 0; fi
[ "$1" = wait ] && [ -n "${STUB_WAIT_FAILS:-}" ] && exit 1
if [ "$1" = wait ] || [ "$1" = delete ] || [ "$1" = create ] || [ "$2" = configmap ] || [ "$2" = secret ] || [ "$2" = deployments ]; then exit 0; fi
if [ "$1" = get ] && [ "$2" = controllerrevision ]; then [ "$3" = redis-abc ] && printf '3'; exit 0; fi
if [ "$1" = rollout ] && [ "$2" = status ]; then [ "$3" = "deployment/${STUB_STATUS_FAILS:-}" ] || [ "$3" = "statefulset/${STUB_STATUS_FAILS:-}" ] && exit 1; exit 0; fi
if [ "$1" = get ] && [ "$2" = deployment ]; then
	for pair in $STUB_REVS; do [ "${pair%%=*}" = "$3" ] && printf '%s' "${pair#*=}"; done
	exit 0
fi
if [ "$1" = rollout ] && [ "$2" = undo ]; then
	[ "$3" = "deployment/$STUB_UNDO_FAILS" ] && exit 1
	exit 0
fi
[ "$1" = delete ] && exit 0
if [ "$1" = apply ]; then cat >>"$STUB_APPLIED"; exit 0; fi
[ "$1" = wait ] && exit 0
exit 2
STUB
export STUB_LOG="$WORK/log" STUB_APPLIED="$WORK/applied"
log_line() { grep -n "$1" "$WORK/log" | tail -1 | cut -d: -f1; }
# deploy-release.sh `$@` on a fresh log.
run() { : >"$WORK/log"; bash "$SCRIPT" "$@"; }

STUB_REVS="trader-trainer=4 api-gateway=7" bash "$SCRIPT" record ns "$WORK/revs" >/dev/null
grep -qx "trader-trainer 4" "$WORK/revs" && grep -qx "api-gateway 7" "$WORK/revs" &&
	grep -qx "edge-proxy none" "$WORK/revs" && grep -qx "statefulset/redis redis-abc" "$WORK/revs" && grep -qx "statefulset/redis-sentinel none" "$WORK/revs" &&
	[ "$(wc -l <"$WORK/revs")" -eq 11 ] &&
	ok "record writes the Redis StatefulSets and the 9 Deployments, none when missing" || ko "record: $(cat "$WORK/revs")"

printf 'trader-trainer 4\napi-gateway 7\n' >"$WORK/revs"
STUB_UNDO_FAILS="" run rollback ns "$WORK/revs" >/dev/null &&
	grep -q "rollout undo deployment/api-gateway -n ns --to-revision=7" "$WORK/log" &&
	ok "rollback undoes to the recorded revision" || ko "rollback: $(cat "$WORK/log")"

printf '#!/bin/sh\necho "sleep $*" >>"$STUB_LOG"\n' | stub sleep

echo 2 >"$WORK/api-down"
STUB_API_DOWN="$WORK/api-down" run rollback ns "$WORK/revs" >/dev/null 2>&1 &&
	[ "$(grep -c '^sleep 10$' "$WORK/log")" -eq 2 ] && grep -q "rollout undo deployment/api-gateway -n ns --to-revision=7" "$WORK/log" &&
	ok "rollback waits for the API server, then rolls back" || ko "rollback API wait: $(cat "$WORK/log")"
echo 1000 >"$WORK/api-down"
out="$(STUB_API_DOWN="$WORK/api-down" run rollback ns "$WORK/revs" 2>&1)" &&
	ko "rollback succeeded with the API server down" ||
	{ [[ $out == *"API server unreachable for 300 s"* ]] && ! grep -q "rollout undo\|delete configmap" "$WORK/log" &&
		ok "rollback gives up after 300 s of API server down, nothing undone, ConfigMap kept" || ko "rollback API down: $out"; }
rm "$WORK/bin/sleep"

printf 'trader-trainer 4\nedge-proxy none\napi-gateway 7\n' >"$WORK/revs"
out="$(STUB_UNDO_FAILS=trader-trainer run rollback ns "$WORK/revs" 2>&1)" &&
	ko "rollback succeeded with a failed undo and a new Deployment" ||
	{ grep -q "deployment/api-gateway" "$WORK/log" && grep -q "delete deployment/edge-proxy -n ns" "$WORK/log" &&
		ok "rollback fails on a failed undo, deletes a new Deployment, still tries every Deployment" || ko "rollback: $out"; }

out="$(STUB_CM_TS=2026-11-29T10:00:00Z STUB_CREATED="deployment/edge-proxy=2026-11-28T09:00:00Z" run rollback ns "$WORK/revs" 2>&1)" &&
	! grep -q "delete deployment/edge-proxy" "$WORK/log" && [[ $out == *"edge-proxy was created at 2026-11-28T09:00:00Z, before the record"* ]] &&
	ok "rollback keeps a Deployment recorded none but created before the record" || ko "rollback stale none: $out"

out="$(STUB_CM='trader-trainer 4\napi-gateway 7\n' bash "$SCRIPT" record ns "$WORK/revs" 2>&1)" &&
	grep -q "rollout history deployment/api-gateway -n ns --revision=7" "$WORK/log" &&
	ok "record reuses an unfinished deploy's record whose revisions all exist (issue #1192)" || ko "record reuse: $out"
out="$(STUB_CM='trader-trainer 4\napi-gateway 7\n' STUB_NO_HISTORY=deployment/api-gateway=7 bash "$SCRIPT" record ns "$WORK/revs" 2>&1)" &&
	ko "record reused a record whose revision is gone" ||
	{ [[ $out == *"Revision 7 of api-gateway is no longer in its history"* && $out == *forget* ]] &&
		ok "record refuses a stale record and asks for forget" || ko "record stale: $out"; }
out="$(STUB_CM='statefulset/redis redis-gone\n' bash "$SCRIPT" record ns "$WORK/revs" 2>&1)" &&
	ko "record reused a record whose ControllerRevision is gone" ||
	{ [[ $out == *"Revision redis-gone of statefulset/redis is no longer in its history"* ]] &&
		ok "record refuses a record naming a ControllerRevision that is gone (issue #3870)" || ko "record stale name: $out"; }
# Partial rollback (issue #3214): the undo moved api-gateway's revision 7 to 9; redis is kept by name.
printf 'statefulset/redis 2\ntrader-trainer 4\napi-gateway 7\n' >"$WORK/revs"
STUB_UNDO_FAILS=trader-trainer STUB_REVS="api-gateway=9" run rollback ns "$WORK/revs" >/dev/null 2>&1 &&
	ko "rollback succeeded with a failed undo" ||
	{ cm="$(grep '^patch configmap deploy-revisions' "$WORK/log" | sed 's/.* -p //' | jq -r .data.revisions)" &&
		[ "$cm" = "$(printf 'statefulset/redis redis-abc\ntrader-trainer 4\napi-gateway 9')" ] && ! grep -q "create configmap\|delete configmap" "$WORK/log" &&
		STUB_CM="$cm" STUB_NO_HISTORY=deployment/api-gateway=7 bash "$SCRIPT" record ns "$WORK/revs" >/dev/null 2>&1 &&
		grep -q "rollout history statefulset/redis -n ns --revision=3" "$WORK/log" &&
		ok "partial rollback patches the new revision numbers, a re-run's record accepts them" || ko "partial rollback: $(cat "$WORK/log")"; }

printf 'trader-trainer 4
api-gateway 7
' >"$WORK/revs"
out="$(STUB_STATUS_FAILS=trader-trainer run rollback ns "$WORK/revs" 2>&1)" &&
	ko "rollback succeeded though a rollout did not come back" ||
	{ grep -q "rollout status deployment/api-gateway -n ns --timeout=180s" "$WORK/log" &&
		[[ $out == *"trader-trainer did not finish rolling back"* ]] &&
		grep -q "describe deployment/trader-trainer -n ns" "$WORK/log" &&
		ok "rollback waits for each rollout and fails if one does not come back" || ko "rollback status: $out"; }

# redis by ControllerRevision name (its current number, issue #3870), redis-sentinel by number (older record).
printf 'statefulset/redis redis-abc\nstatefulset/redis-sentinel 2\ntrader-trainer 4\n' >"$WORK/revs"
run rollback ns "$WORK/revs" >/dev/null &&
	grep -q "rollout undo statefulset/redis -n ns --to-revision=3" "$WORK/log" &&
	grep -q "rollout undo statefulset/redis-sentinel -n ns --to-revision=2" "$WORK/log" &&
	[ "$(grep -n 'rollout undo statefulset/redis-sentinel' "$WORK/log" | cut -d: -f1)" -lt \
		"$(grep -n 'rollout status statefulset/redis ' "$WORK/log" | cut -d: -f1)" ] &&
	ok "rollback undoes every resource before waiting (Redis and its sentinels restart together)" ||
	ko "rollback order: $(cat "$WORK/log")"

printf 'statefulset/redis 3\n' >"$WORK/revs"
STUB_PODS='redis-0 redis-abc False\nredis-1 redis-new True\nredis-2 redis-new False\nredis-3 redis-new\n' run rollback ns "$WORK/revs" >/dev/null &&
	grep -qx "delete pod redis-2 redis-3 -n ns --ignore-not-found" "$WORK/log" &&
	[ "$(grep -n 'delete pod' "$WORK/log" | cut -d: -f1)" -lt "$(grep -n 'rollout status statefulset/redis ' "$WORK/log" | cut -d: -f1)" ] &&
	ok "rollback deletes the not-ready pods of the failed revision only, before waiting" || ko "stuck pods: $(cat "$WORK/log")"

STUB_GRACE="financial-scraper-collector=360 api-gateway=30" run wait ns >/dev/null &&
	grep -q "rollout status deployment/financial-scraper-collector -n ns --timeout=540s" "$WORK/log" &&
	grep -q "rollout status deployment/api-gateway -n ns --timeout=210s" "$WORK/log" &&
	grep -q "rollout status deployment/edge-proxy -n ns --timeout=210s" "$WORK/log" &&
	grep -q "rollout status statefulset/redis-sentinel -n ns --timeout=180s" "$WORK/log" &&
	ok "wait adds each template's termination grace to the timeout" || ko "wait: $(cat "$WORK/log")"
bash "$SCRIPT" wait ns 3m >/dev/null 2>&1 && ko "wait accepted a timeout not in seconds" || ok "wait refuses a timeout not in seconds"
for failing in deployment/api-gateway statefulset/redis; do
	out="$(STUB_STATUS_FAILS="${failing#*/}" STUB_PODS='api-1 0/1 CrashLoopBackOff 0 1m\njob-1 0/1 Completed 0 1m\n' run wait ns 2>&1)" &&
		ko "wait succeeded though $failing did not roll out" ||
		{ grep -q "describe $failing -n ns" "$WORK/log" && grep -q "logs api-1 -n ns" "$WORK/log" &&
			! grep -q "logs job-1" "$WORK/log" && [[ $out == *"Rollout of ${failing#*/} failed"* ]] &&
			ok "wait diagnoses $failing (describe, logs of non-ready pods, Completed skipped)" || ko "wait $failing: $out"; }
done

DEPLOY_TIMEOUT_FACTOR=4 STUB_GRACE="api-gateway=30" run wait ns >/dev/null &&
	grep -q "rollout status statefulset/redis -n ns --timeout=720s" "$WORK/log" &&
	grep -q "rollout status deployment/api-gateway -n ns --timeout=750s" "$WORK/log" &&
	ok "DEPLOY_TIMEOUT_FACTOR multiplies the wait, not the grace" || ko "factor: $(cat "$WORK/log")"
DEPLOY_TIMEOUT_FACTOR=x bash "$SCRIPT" wait ns >/dev/null 2>&1 && ko "bad DEPLOY_TIMEOUT_FACTOR accepted" ||
	ok "DEPLOY_TIMEOUT_FACTOR not a positive integer: refused"

# The release steps of deploy.yml: overlay without Redis, Deployment rollouts, then Redis (issue #1156).
bash "$ROOT/scripts/split-cluster-scope.sh" app <"$WORK/render.yaml" >"$WORK/app.yaml"
: >"$WORK/applied"
run apply-overlay ns <"$WORK/app.yaml" >/dev/null
mv "$WORK/applied" "$WORK/overlay.yaml"
bash "$SCRIPT" wait ns >/dev/null && bash "$SCRIPT" redis-last ns <"$WORK/app.yaml" >/dev/null || ko "wait / redis-last failed"
sts_names() { awk '/^---/ { k = "" } /^kind:/ { k = $2 } k == "StatefulSet" && /^  name:/ { printf " %s", $2 }' "$1"; }
{ grep -q 'kind: Deployment' "$WORK/overlay.yaml" && grep -A5 '^kind: Certificate$' "$WORK/overlay.yaml" | grep -q '^  name: redis-tls$' &&
	[[ "$(sts_names "$WORK/overlay.yaml") " == *" mysql "* && "$(sts_names "$WORK/overlay.yaml") " != *" redis"* ]] &&
	[ "$(sts_names "$WORK/applied")" = " redis redis-sentinel" ] && ! grep -q 'kind: Deployment' "$WORK/applied" &&
	[ "$(log_line 'rollout status deployment/edge-proxy')" -lt "$(log_line 'wait --for=condition=Ready certificate/redis-tls')" ] &&
	[ "$(log_line 'wait --for=condition=Ready certificate/redis-tls')" -lt "$(log_line 'apply -f -')" ] &&
	[ "$(log_line 'apply -f -')" -lt "$(log_line 'rollout status statefulset/redis ')" ]; } &&
	ok "Redis StatefulSets left out of the overlay, applied after the Deployment rollouts and redis-tls, then waited for" ||
	ko "redis last: $(cat "$WORK/log")"
printf '#!/bin/sh\n' | stub sleep
echo ip-redis-0 >"$WORK/master"
export STUB_SWAP="$WORK/swap"
: >"$STUB_SWAP"
held="CLIENT PAUSE SENTINEL FAILOVER REPLICAOF CLIENT UNPAUSE"
STUB_MASTER="$WORK/master" STUB_REDIS="1 1 new" run redis-last ns <"$WORK/app.yaml" >/dev/null &&
	[ "$(grep -oE '"replicas":[0-9]|"partition":[0-9]|SENTINEL FAILOVER|CLIENT [A-Z]+|REPLICAOF' "$WORK/log" | tr '\n' ' ')" = "\"partition\":0 \"partition\":1 \"replicas\":2 $held \"partition\":0 $held \"replicas\":1 \"partition\":1 " ] &&
	[ "$(log_line 'redis-sentinel -n ns -p .*"partition":0')" -lt "$(log_line 'rollout status statefulset/redis-sentinel')" ] &&
	[ "$(log_line 'rollout status statefulset/redis-sentinel')" -lt "$(log_line 'SENTINEL FAILOVER')" ] &&
	[ "$(cat "$WORK/master")" = ip-redis-0 ] &&
	[ ! -s "$STUB_SWAP" ] && grep -q "SENTINEL RESET mymaster" "$WORK/log" &&
	ok "partitioned redis-0 on an older template: sentinel rolled first, writes held over each failover, redis-0 updated and master again, back to 1 pod" || ko "redis swap: $(cat "$WORK/log")"
STUB_SENTINEL=old STUB_MASTER="$WORK/master" STUB_REDIS="1 1 old" run redis-last ns <"$WORK/app.yaml" >/dev/null && ! grep -q patch "$WORK/log" &&
	ok "partitioned redis-0 already on the current template: no swap" || ko "redis no swap: $(cat "$WORK/log")"
STUB_MASTER="$WORK/master" STUB_REDIS="1 1 old" run redis-last ns <"$WORK/app.yaml" >/dev/null &&
	[ "$(grep -oE 'patch statefulset [a-z-]+|"replicas":[0-9]|"partition":[0-9]' "$WORK/log" | tr '\n' ' ')" = 'patch statefulset redis-sentinel "partition":0 patch statefulset redis-sentinel "partition":1 ' ] &&
	ok "redis-0 current, redis-sentinel-0 behind: only the sentinel rolled, partition back to 1 (issue #3870)" || ko "sentinel behind: $(cat "$WORK/log")"
# Rollback to an older Redis (issue #3783): its replica could not load the master's RDB.
STUB_IMAGE="redis:8.12.0@sha256:a" STUB_MASTER="$WORK/master" STUB_REDIS="1 1 new redis:8.10.3@sha256:b" run redis-last ns <"$WORK/app.yaml" >/dev/null &&
	! grep -qE 'SENTINEL FAILOVER|"replicas"' "$WORK/log" &&
	[ "$(log_line 'patch statefulset redis -n ns.*"partition":0')" -lt "$(log_line 'delete pod redis-0')" ] &&
	[ "$(log_line 'delete pod redis-0')" -lt "$(log_line 'component=redis-sentinel')" ] &&
	[ "$(log_line 'component=redis-sentinel')" -lt "$(log_line 'patch statefulset redis -n ns.*"partition":1')" ] &&
	ok "partitioned redis-0 on a newer Redis than the template: restarted with the sentinels, no failover" || ko "redis downgrade: $(cat "$WORK/log")"
# Three nodes (issue #3794): a live pod on a newer Redis than the template (whoever applied it: redis_last,
# apply_overlay, rollout undo) restarts every pod from the AOF, then the sentinels, before any rollout wait.
cold() { : >"$WORK/log"; STUB_REPLICAS=3 STUB_TAG="$2" STUB_LIVE="$3" bash "$SCRIPT" "$1" ns "${@:4}" >/dev/null; }
# Every Redis pod, then the sentinels, restarted before the rollout wait.
cold_order() {
	local pods="delete pod -n ns -l app.kubernetes.io/component=redis"
	[ "$(log_line "$pods\$")" -lt "$(log_line "$pods-sentinel")" ] &&
		[ "$(log_line "$pods-sentinel")" -lt "$(log_line 'rollout status statefulset/redis ')" ]
}
printf 'statefulset/redis 3\nstatefulset/redis-sentinel 2\n' >"$WORK/revs"
cold redis-last "8.12.0" "redis:8.12.0@sha256:a redis:8.12.0@sha256:a redis:8.12.0@sha256:a" <"$WORK/app.yaml" &&
	! grep -q 'delete pod' "$WORK/log" && ok "same Redis tag on three nodes: no cold restart" || ko "same tag: $(cat "$WORK/log")"
cold redis-last "8.10.3" "redis:8.10.3@sha256:b redis:8.12.0@sha256:a redis:8.12.0@sha256:a" <"$WORK/app.yaml" &&
	cold_order &&
	ok "three nodes, live pods newer than the template (template already applied): all restarted from the AOF before the rollout wait" || ko "redis 3-node downgrade: $(cat "$WORK/log")"
cold rollback "8.10.3" "redis:8.12.0@sha256:a redis:8.12.0@sha256:a redis:8.10.3@sha256:b" "$WORK/revs" &&
	cold_order &&
	ok "rollback to an older Redis on three nodes: all pods then sentinels restarted before the rollout wait" || ko "rollback downgrade: $(cat "$WORK/log")"
printf 'statefulset/redis-sentinel 2\n' >"$WORK/revs"
cold rollback "8.12.0" "redis:8.12.0@sha256:a redis:8.12.0@sha256:a redis:8.12.0@sha256:a" "$WORK/revs" &&
	! grep -q 'delete pod' "$WORK/log" && ok "rollback of the sentinels alone: no cold restart" || ko "rollback sentinel only: $(cat "$WORK/log")"
# Rollback of a run stopped inside the swap, master on redis-1: redis-0 master and one pod before the undo.
echo ip-redis-1 >"$WORK/master"
echo 1 >"$STUB_SWAP"
printf 'statefulset/redis 3\n' >"$WORK/revs"
STUB_PAUSE=NOPERM STUB_MASTER="$WORK/master" run rollback ns "$WORK/revs" >/dev/null &&
	[ "$(cat "$WORK/master")" = ip-redis-0 ] && [ ! -s "$STUB_SWAP" ] && ! grep -qE 'REPLICAOF|UNPAUSE' "$WORK/log" &&
	[ "$(log_line '"replicas":1')" -lt "$(log_line 'rollout undo statefulset/redis ')" ] &&
	ok "rollback inside a swap: redis-0 master again (old master unable to pause: plain failover), back to 1 pod before the Redis undo" || ko "rollback swap: $(cat "$WORK/log")"
# A pause failing for another reason than NOPERM: no unpaused failover, the next pass pauses.
echo ip-redis-1 >"$WORK/master"
echo 1 >"$STUB_SWAP"
STUB_PAUSE_FIRST="error: Timeout occurred" STUB_MASTER="$WORK/master" run rollback ns "$WORK/revs" >/dev/null &&
	[ "$(grep -oE 'SENTINEL FAILOVER|CLIENT [A-Z]+|REPLICAOF' "$WORK/log" | tr '
' ' ')" = "CLIENT PAUSE CLIENT PAUSE SENTINEL FAILOVER REPLICAOF CLIENT UNPAUSE " ] &&
	ok "pause refused by a transient error: retried, failover only once paused" || ko "pause error: $(cat "$WORK/log")"
# The sentinel never promotes: the old master is unpaused and the failover fails.
echo ip-redis-0 >"$WORK/master"
: >"$STUB_SWAP"
STUB_NO_PROMOTE=1 STUB_MASTER="$WORK/master" STUB_REDIS="1 1 new" run redis-last ns <"$WORK/app.yaml" >/dev/null 2>&1 && ko "failover without promotion succeeded" ||
	{ [ "$(grep -oE 'CLIENT [A-Z]+|REPLICAOF' "$WORK/log" | tail -n 1)" = "CLIENT UNPAUSE" ] && ! grep -q REPLICAOF "$WORK/log" &&
		ok "sentinel never promotes: old master unpaused, failover fails"; } || ko "no promotion: $(tail -n 5 "$WORK/log")"
rm "$WORK/bin/sleep"
: >"$WORK/applied"
STUB_NO_REDIS=1 bash "$SCRIPT" apply-overlay ns <"$WORK/app.yaml" >/dev/null && diff -qB "$WORK/applied" "$WORK/app.yaml" >/dev/null &&
	ok "apply-overlay keeps the Redis StatefulSets on a first deploy" || ko "apply-overlay dropped documents on a first deploy"
: >"$WORK/applied"
STUB_TLS=optional run apply-overlay ns <"$WORK/app.yaml" >/dev/null && diff -qB "$WORK/applied" "$WORK/app.yaml" >/dev/null && ! grep -q patch "$WORK/log" &&
	ok "optional to required: Redis applied with the Deployments, partition kept" || ko "apply-overlay to required: $(cat "$WORK/log")"
sed 's/value: required$/value: optional/' "$WORK/app.yaml" >"$WORK/optional.yaml"
: >"$WORK/applied"
run apply-overlay ns <"$WORK/optional.yaml" >/dev/null && diff -qB "$WORK/applied" "$WORK/optional.yaml" >/dev/null && grep -q 'patch statefulset redis -n ns.*"partition":0' "$WORK/log" &&
	grep -q 'patch statefulset redis-sentinel -n ns.*"partition":0' "$WORK/log" &&
	ok "required to optional (full rollback): Redis applied whole, partition 0 on redis and redis-sentinel" || ko "apply-overlay to optional: $(cat "$WORK/log")"

# pre-migrate-backup (issue #2724): the Job of the db-backup CronJob, off-site only in production.
cat >"$WORK/job.json" <<'JSON'
{"kind": "Job", "spec": {"template": {"spec": {"containers": [{"name": "backup",
  "command": ["sh", "-c", "/scripts/backup-k8s.sh --components mongodb,mysql,checkpoints,spire,risk\n"],
  "envFrom": [{"secretRef": {"name": "trading-model-backup-s3", "optional": true}}],
  "env": [{"name": "METRICS_FILE", "value": "/backups/metrics/backup.prom"}, {"name": "BACKUP_REQUIRE_OFFSITE", "value": "true"},
    {"name": "BACKUP_S3_BUCKET", "valueFrom": {"secretKeyRef": {"name": "trading-model-backup-s3", "key": "BACKUP_S3_BUCKET"}}}]}]}}}}
JSON
export STUB_JOB_JSON="$WORK/job.json"
premigrate() { : >"$WORK/applied"; GITHUB_STEP_SUMMARY="$WORK/summary" bash "$SCRIPT" pre-migrate-backup ns job-1 "$1" >/dev/null 2>&1; }
: >"$WORK/summary"
premigrate staging && jq -e '.spec.template.spec.containers[0] | (.command[2] | test("--components mysql\n$"))
	and ([.env[] | select(.name == "BACKUP_S3_BUCKET")] == [{name: "BACKUP_S3_BUCKET", value: ""}])
	and ([.env[] | select(.name == "BACKUP_REQUIRE_OFFSITE")] == [{name: "BACKUP_REQUIRE_OFFSITE", value: "false"}])
	and ([.env[] | select(.name == "METRICS_FILE")] == [{name: "METRICS_FILE", value: "/tmp/premigrate.prom"}])' "$WORK/applied" >/dev/null &&
	grep -q "local only" "$WORK/summary" &&
	ok "pre-migrate-backup outside production: MySQL only, no off-site copy, own metrics" || ko "pre-migrate staging: $(cat "$WORK/applied")"
no_cmd='del(.spec.template.spec.containers[0].command)'
premigrate production && [ "$(jq -S "$no_cmd" "$WORK/applied")" = "$(jq -S "$no_cmd" "$WORK/job.json")" ] &&
	jq -e '.spec.template.spec.containers[0].command[2] | test("--components mysql\n$")' "$WORK/applied" >/dev/null &&
	ok "pre-migrate-backup in production: the CronJob template, off-site required" || ko "pre-migrate production: $(cat "$WORK/applied")"
STUB_JOB_STATE=Failed premigrate staging && ko "pre-migrate-backup passed on a failed dump" || ok "pre-migrate-backup fails on a failed Job"

: >"$WORK/applied"
STUB_PODS=node-1 run prepull ns <"$WORK/render.yaml" >/dev/null &&
	[ "$(grep -c '^ *nodeName: node-1$' "$WORK/applied")" -eq 2 ] && grep -q "image: r/risk-execution@sha256:" "$WORK/applied" &&
	[ "$(grep -c '^delete pod prepull-' "$WORK/log")" -eq 2 ] &&
	ok "prepull pulls the image N on the node of each Recreate pod, then deletes the pods" || ko "prepull: $(cat "$WORK/log")"
out="$(STUB_WAIT_FAILS=1 STUB_PODS=node-1 run prepull ns <"$WORK/render.yaml" 2>&1)" &&
	[[ $out == *"::warning::Pre-pull"* ]] && grep -q '^delete pod prepull-risk-execution' "$WORK/log" &&
	ok "a failed pre-pull only warns" || ko "prepull failure: $out"

# Rollback guard (issue #3021): a live migration the target lacks is refused, never migrated down.
mkdir -p "$WORK/migs" && : >"$WORK/migs/001_a.up.sql" && : >"$WORK/migs/001_a.down.sql"
STUB_MASTER= STUB_IDS='001_a
' bash "$SCRIPT" schema-check ns "$WORK/migs" >/dev/null 2>&1 &&
	ok "schema-check: known schema passes" || ko "schema-check refused a known schema"
out="$(STUB_MASTER= STUB_IDS='001_a
002_b
' bash "$SCRIPT" schema-check ns "$WORK/migs" 2>&1)" &&
	ko "schema-check accepted a newer schema" || { [[ "$out" == *"002_b"* ]] && ok "schema-check: newer schema refused, names 002_b" || ko "schema-check message: $out"; }

echo x | STUB_NETPOL="keep default-deny-all" run prune-network-policies ns >/dev/null &&
	[ "$(grep -c '^delete ' "$WORK/log")" -eq 1 ] && grep -q '^delete -n ns networkpolicy/default-deny-all$' "$WORK/log" &&
	ok "prune-network-policies deletes only the policy the render lacks" || ko "prune-network-policies: $(cat "$WORK/log")"

# A new Role has no binding yet on the server: left out of the dry-run, the others stay (node agents too, issue #3689).
: >"$STUB_APPLIED"
STUB_AGENTS='kind: Role\nmetadata:\n  name: spire-server-bundle\n  namespace: trading-model-node\n---\nkind: RoleBinding\nmetadata:\n  name: spire-server-bundle\n  namespace: trading-model-node\nroleRef:\n  name: spire-server-bundle\n' \
	CLUSTER_KUBECONFIG=/dev/null run dry-run ns agents <"$WORK/render.yaml" >/dev/null 2>&1 &&
	[ "$(awk '/^kind: /{k=$2} k=="RoleBinding" && /^  name: (backup-(volumes-)?runner|spire-server-bundle)$/' "$STUB_APPLIED" | sort -u)" = "  name: backup-runner" ] &&
	grep -A5 '^kind: Role$' "$STUB_APPLIED" | grep -q 'name: backup-volumes-runner' &&
	grep -A5 '^kind: Role$' "$STUB_APPLIED" | grep -q 'name: spire-server-bundle' &&
	grep -q '^get roles -n trading-model-node ' "$WORK/log" &&
	ok "dry-run: new Role sent, its RoleBinding left out" || ko "dry-run: RoleBinding of a new Role"

# Token expiry check of the "Configure kubeconfigs" step of deploy.yml (issue #1978): fake kubeconfigs holding only a JWT.
jwt() { printf '{"exp":%s}' "$1" | base64 -w0 | tr '+/' '-_' | tr -d '='; }
mkdir "$WORK/kube"
printf '#!/bin/sh
cat "$KUBECONFIG"
' | stub kubectl
sed -n '/# token-expiry:begin/,/# token-expiry:end/p' "$ROOT/.github/workflows/deploy.yml" | sed 's/^ *//' >"$WORK/expiry.sh"
expiry() { # $1 exp of the app token, cluster token always valid
	echo "h.$(jwt "$1").s" >"$WORK/kube/config"; echo "h.$(jwt $(($(date +%s) + 999999))).s" >"$WORK/kube/cluster"
	RUNNER_TEMP="$WORK" upper=STAGING PATH="$WORK/bin:$PATH" bash "$WORK/expiry.sh" 2>&1
}
out="$(expiry 1700000000)" && ko "expired token accepted" ||
	{ [[ "$out" == *"::error::KUBECONFIG_STAGING_APP token expired on 2023-11-14 22:13 UTC"*"deploy-identity.sh app"* ]] && ok "expired token: error with date and regeneration command" || ko "expired: $out"; }
out="$(expiry $(($(date +%s) + 3600)))" && [[ "$out" == *"::warning::KUBECONFIG_STAGING_APP token expires on"* ]] && ok "token expiring in 1 h: warning" || ko "soon: $out"
out="$(expiry $(($(date +%s) + 999999)))" && [ -z "$out" ] && ok "valid token: silent" || ko "valid: $out"

# apply-secrets: the decrypted Secret on stdin, then the owner of a Secret written before SOPS dropped.
stub kubectl <<'STUB'
#!/usr/bin/env bash
echo "$*" >>"$STUB_LOG"
[ "$1" = apply ] && cat >/dev/null
[ "$1 $2" = "get secret" ] && printf '%s' "${STUB_OWNER:-}"
exit 0
STUB
STUB_OWNER='[{"kind":"Owner"}]' run apply-secrets ns <<<'kind: Secret' >/dev/null && grep -q '^apply -n ns -f -$' "$WORK/log" &&
	grep -q '^patch secret trading-model-secrets -n ns .*/metadata/ownerReferences' "$WORK/log" && ok "apply-secrets: applied, owner dropped" || ko "apply-secrets owner: $(cat "$WORK/log")"
run apply-secrets ns <<<'kind: Secret' >/dev/null && ! grep -q '^patch' "$WORK/log" && ok "apply-secrets: no owner, no patch" || ko "apply-secrets: $(cat "$WORK/log")"

bash "$SCRIPT" bogus >/dev/null 2>&1 && ko "unknown command accepted" || ok "unknown command refused"

exit "$FAILED"
