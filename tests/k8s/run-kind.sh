#!/usr/bin/env bash
# The `k8s` CI job (AGENTS.md, CI/CD) on kind: release N-1, the upgrade to this
# checkout through release.sh (helm upgrade, rolled back by release.sh) with a forced failure and its
# rollback, then end-to-end checks. Runs locally too.
#
#   tests/k8s/run-kind.sh [step]   # steps: the usage at the end; `delete`: cluster + its images
#
# Environment: KIND (binary, default `kind`), KIND_CLUSTER (default
# trading-model-ci), KEEP_CLUSTER=1 (`all` keeps the cluster afterwards),
# KIND_PREVIOUS_REF (release N-1, default HEAD^1: the base branch of a PR merge
# commit, the commit before on a push; locally e.g. origin/development),
# KIND_PREVIOUS_REGISTRY (set: N-1 is the release tag KIND_PREVIOUS_REF, its
# signed images pulled from this registry instead of built; needs cosign; CI
# sets both to the last stable tag with published images),
# KIND_FULL_ROLLBACK=0 (`upgrade` skips the full rollback N → N-1 and back; CI runs it in the backup group only).
# Needs docker, git, kubectl, helm, node, jq, sops.
#
# `all` deletes the cluster when it ends: a forgotten cluster keeps the whole
# staging stack (databases, Prometheus, Loki) writing into the Docker Desktop
# disk image, which froze every container on the host once it filled C:.
set -euo pipefail
# A failure inside $(...) stops the substitution too (bash ignores -e there
# by default): a 403 of seed_dead_letter went unnoticed (PR #1662).
shopt -s inherit_errexit

ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
# Git Bash: a C:/... path works for bash and for native kubectl/docker, also
# with MSYS_NO_PATHCONV=1 (needed for the bare /paths passed to kubectl exec).
if command -v cygpath >/dev/null; then ROOT="$(cygpath -m "$ROOT")"; fi
KIND="${KIND:-kind}"
CLUSTER="${KIND_CLUSTER:-trading-model-ci}"
NS="trading-model-staging"
K="kubectl --context kind-${CLUSTER}"
KN="$K -n $NS"
KNODE="$K -n trading-model-node"
REDIS_TLS="--tls --cacert /etc/redis-tls/ca.crt --sni redis"
CERT_MANAGER="v1.21.3" # same as deploy/staging-local/bootstrap.sh
CURL_IMAGE="curlimages/curl:8.11.1@sha256:c1fe1679c34d9784c1b0d1e5f62ac0a79fca01fb6377cdd33e90473c6f9f9a69" # multi-arch index, as realip.test.sh
API_KEY="dev-token-0123456789abcdef0123456789abcdef" # secret of the AUTH_TOKENS key svc-dev:read+audit:read+risk:admin+risk:rearm:<secret> injected by ci-render.mjs
SERVICES="$(bash "$ROOT/deploy/k8s/scripts/release.sh" deployments | grep -vx edge-proxy | tr '\n' ' ')" # nginx
# First-party images with a workload (the IMAGES of deploy.yml, minus admin-interface until #5201).
IMAGES="$SERVICES backup-tools db-migrate"
PREVIOUS_REF="${KIND_PREVIOUS_REF:-HEAD^1}"
# Release N-1 checkout, image digests: kept between the
# steps of the CI job, removed by `delete`.
WORK="$(dirname "$ROOT")/.kind-${CLUSTER}"
PREVIOUS="$WORK/previous"
# Images of N-1 and N, saved by `images` (ci.yml job k8s-images), loaded by `load`.
IMAGE_ARCHIVE="${KIND_IMAGE_ARCHIVE:-$WORK/images.tar}"
export COMPOSE_PROJECT_NAME="tmk8s"
# The manifests name the images ghcr.io/trading-model/*: build_images tags them so.
export IMAGE_REGISTRY="ghcr.io/trading-model"
export MYSQL_ROOT_PASSWORD="${MYSQL_ROOT_PASSWORD:-kind-ci}"
export MYSQL_PASSWORD="${MYSQL_PASSWORD:-kind-ci}"
export GRAFANA_PASSWORD="${GRAFANA_PASSWORD:-kind-ci}"
export MYSQL_EXPORTER_PASSWORD="${MYSQL_EXPORTER_PASSWORD:-kind-ci}"
export MYSQL_AUDIT_PASSWORD="${MYSQL_AUDIT_PASSWORD:-kind-ci}"

log() {
	echo "[kind] $*"
	echo "$*" 2>/dev/null >"$WORK/last-log" || true
}

# Logs the cause and fails: `check || fail "why" || return`.
fail() {
	log "$*"
	return 1
}

# On failure, the last [kind] line (the cause, logged by `fail`)
# becomes the job annotation, not lost under the cluster dump.
fail_summary() {
	local rc="$1"
	shift
	[ "$rc" -eq 0 ] || [ ! -s "$WORK/last-log" ] || echo "::error title=run-kind.sh $*::$(cat "$WORK/last-log")"
	return "$rc"
}

summary() {
	[ -z "${GITHUB_STEP_SUMMARY:-}" ] || echo "$1" >>"$GITHUB_STEP_SUMMARY"
}

# Step timings of the restore drill (JSON, job summary, budget).
# shellcheck source=../backup/drill-timings.sh
source "$(dirname "$0")/../backup/drill-timings.sh"

# `kubectl rollout status` of `$1` in $NS, timeout `$2` seconds (default 300).
rollout() {
	$KN rollout status "$1" --timeout="${2:-300}s"
}

# Rolling restart of `$1`, then its rollout (timeout `$2`).
restart() {
	$KN rollout restart "$1" && rollout "$@"
}

# Polls `$2` (a shell command) every 5s until it succeeds or `$1` seconds pass.
wait_for() {
	local timeout="$1" check="$2" waited=0
	until eval "$check" >/dev/null 2>&1; do
		[ "$waited" -lt "$timeout" ] || fail "timed out after ${timeout}s: $check" || return
		sleep 5
		waited=$((waited + 5))
	done
}

# Runs `"${@:2}"` up to `$1` times, 10 s apart (registry pulls: transient 504 / EOF); the last failure is the caller's.
retry() {
	local tries="$1" n=1
	shift
	until "$@"; do
		[ "$n" -lt "$tries" ] || fail "failed after $n attempts: $*" >&2 || return
		log "attempt $n/$tries failed, retrying in 10 s: $*" >&2
		n=$((n + 1))
		sleep 10
	done
}

# Builds the 10 images of the checkout `$1` as ghcr.io/trading-model/<image>:$2 (compose `image:` names them).
build_images() {
	local root="$1" svc have="" missing=""
	# N-1 may predate a service: its image is a stand-in built from this checkout.
	# list first: `| grep -q` exits early and SIGPIPEs compose under pipefail
	local listed; listed=$(docker compose -f "$root/docker-compose.yml" config --services)
	for svc in $SERVICES; do
		if grep -qx "$svc" <<<"$listed"; then have="$have $svc"; else missing="$missing $svc"; fi
	done
	export IMAGE_TAG="$2"
	# shellcheck disable=SC2086
	retry 3 docker compose -f "$root/docker-compose.yml" -f "$root/docker-compose.build.yml" build $have migrate
	# shellcheck disable=SC2086
	[ -z "$missing" ] || retry 3 docker compose -f "$ROOT/docker-compose.yml" -f "$ROOT/docker-compose.build.yml" build $missing
	retry 3 docker build -q -t "ghcr.io/trading-model/backup-tools:$2" "$root/deploy/backup"
}

# Release N-1: a worktree of $PREVIOUS_REF.
previous_checkout() {
	git -C "$ROOT" worktree remove --force "$PREVIOUS" >/dev/null 2>&1 || rm -rf "$PREVIOUS"
	mkdir -p "$WORK"
	git -C "$ROOT" worktree add --detach "$PREVIOUS" "$PREVIOUS_REF" >/dev/null
	log "release N-1: $PREVIOUS_REF = $(git -C "$PREVIOUS" log -1 --format='%h %s')"
	summary "Release N-1: $PREVIOUS_REF = $(git -C "$PREVIOUS" rev-parse HEAD)"
}

# "<image> <digest>" of the images tagged `$1` in the kind node, as deploy.yml
# resolves them in the registry. `kind load` imports images under their tag
# only: a reference by digest is added, so pods pinned by digest find them.
node_digests() {
	local node="${CLUSTER}-control-plane" img ref digest
	for img in $IMAGES; do
		ref="ghcr.io/trading-model/$img"
		digest="$(docker exec "$node" ctr -n k8s.io images ls "name==$ref:$1" | awk 'NR == 2 {print $3}')"
		[ -n "$digest" ] || fail "$ref:$1 is not in the kind node" || return
		docker exec "$node" ctr -n k8s.io images tag --force "$ref:$1" "$ref@$digest" >/dev/null
		echo "$img $digest"
	done
}

# The images of tag $PREVIOUS_REF, by digest and signed by release.yml (as deploy.yml checks), as
# <image>:previous. One the tag predates (decided on its checkout, never on a registry error)
# gets a stand-in built from this checkout: N-1 manifests never deploy it.
pull_previous_images() {
	local img ref digest repo="${GITHUB_REPOSITORY:-docteur-turboss/trading-model}" missing=""
	local released
	released="$(bash "$PREVIOUS/deploy/k8s/scripts/release.sh" deployments)"
	released=" $(echo $released) backup-tools db-migrate "
	for img in $IMAGES; do
		[[ "$released" == *" $img "* ]] || {
			missing="$missing $img"
			continue
		}
		ref="$KIND_PREVIOUS_REGISTRY/$img"
		digest="$(retry 3 docker buildx imagetools inspect "$ref:${PREVIOUS_REF#v}" --format '{{.Manifest.Digest}}')"
		retry 3 cosign verify "$ref@$digest" --certificate-oidc-issuer https://token.actions.githubusercontent.com \
			--certificate-identity-regexp "^https://github\.com/${repo}/\.github/workflows/release\.yml@refs/tags/v" >/dev/null ||
			fail "$ref@$digest: no valid release.yml signature" || return
		retry 3 docker pull -q "$ref@$digest" >/dev/null
		docker tag "$ref@$digest" "ghcr.io/trading-model/$img:previous"
	done
	[ -n "$missing" ] || return 0
	log "not in $PREVIOUS_REF, unsigned stand-in built from this checkout:$missing"
	export IMAGE_TAG=previous
	# shellcheck disable=SC2086
	retry 3 docker compose -f "$ROOT/docker-compose.yml" -f "$ROOT/docker-compose.build.yml" build $missing
}

release_images() {
	local img
	for img in $IMAGES; do echo "ghcr.io/trading-model/$img:latest"; done
	for img in $IMAGES; do echo "ghcr.io/trading-model/$img:previous"; done
}

images() {
	local started=$SECONDS img
	previous_checkout
	if [ -n "${KIND_PREVIOUS_REGISTRY:-}" ]; then
		log "pulling the signed images of release N-1 from $KIND_PREVIOUS_REGISTRY"
		pull_previous_images
	else
		log "building the images of release N-1"
		build_images "$PREVIOUS" previous
	fi
	# Same sources build the same image: a label keeps N-1 digests apart from N.
	for img in $IMAGES; do
		echo "FROM ghcr.io/trading-model/$img:previous" |
			docker build -q --label trading-model.kind-release=previous -t "ghcr.io/trading-model/$img:previous" - >/dev/null
	done
	log "  release N-1 images built in $((SECONDS - started)) s"
	log "building the images of release N (this checkout)"
	build_images "$ROOT" latest
	# One archive for every cluster job (ci.yml `k8s-images`): built once, loaded by `load`.
	log "saving the images to $IMAGE_ARCHIVE"
	mkdir -p "$(dirname "$IMAGE_ARCHIVE")"
	# shellcheck disable=SC2046
	docker save --platform linux/amd64 -o "$IMAGE_ARCHIVE" $(release_images)
}

# Loads the images saved by `images` into the kind cluster and records their
# digests, as the cluster jobs need them.
load() {
	previous_checkout
	log "loading the images into kind"
	# Also into the docker daemon: the drills run `docker run` on backup-tools:latest.
	docker load -i "$IMAGE_ARCHIVE" >/dev/null
	"$KIND" load image-archive --name "$CLUSTER" "$IMAGE_ARCHIVE"
	node_digests previous >"$WORK/digests-previous"
	node_digests latest >"$WORK/digests-current"
}

cluster() {
	if "$KIND" get clusters 2>/dev/null | grep -qx "$CLUSTER"; then
		log "cluster $CLUSTER already exists"
	else
		# A failed create (kindest/node pull) leaves a half-made cluster: drop it between attempts.
		retry 3 bash -c '"$0" delete cluster --name "$1" >/dev/null 2>&1; "$0" create cluster --name "$1" --wait 180s' "$KIND" "$CLUSTER"
	fi
	# Same cap as the staging node (STAGING_LOCAL.md, memory budget) on a workstation; GitHub runners are disposable.
	[ -n "${CI:-}" ] || docker update --memory 9g --memory-swap 9g "${CLUSTER}-control-plane" >/dev/null
	# Prerequisite of mysql-tls.yaml (ADR-0060), as on a real cluster (deploy/staging-local/bootstrap.sh).
	kubectl config use-context "kind-${CLUSTER}" >/dev/null
	retry 3 kubectl apply -f "https://github.com/cert-manager/cert-manager/releases/download/${CERT_MANAGER}/cert-manager.yaml"
	kubectl -n cert-manager rollout status deployment/cert-manager-webhook --timeout=300s
	# The deploy acts as the account the admission policy trusts, as KUBECONFIG_STAGING (bootstrap.sh kubeconfig).
	kubectl apply -f "$ROOT/deploy/k8s/admission/policy.yaml"
	kubectl config set "users.kind-${CLUSTER}.act-as" trading-model-deployer >/dev/null
}

# release.sh (the release steps of deploy.yml) of checkout RELEASE_DIR (default this one) against the kind cluster.
release_script() {
	(cd "${RELEASE_DIR:-$ROOT}" && kubectl config use-context "kind-${CLUSTER}" >/dev/null && bash deploy/k8s/scripts/release.sh "$@")
}

# release.sh `$1` (app, template, mysql-users) on the chart of checkout `$2` with the digests of file `$3`,
# values staging and ci, then helm arguments `${@:4}`.
chart() {
	local verb="$1" dir="$2" digests="$3" ns=("$NS")
	shift 3
	[ "$verb" != template ] || ns=()
	RELEASE_DIR="$dir" release_script "$verb" "${ns[@]}" ghcr.io/trading-model "$digests" staging ci -- "$@"
}

# The checks of deploy.yml (release.sh smoke-test, verify-release...) of checkout RELEASE_DIR.
release_check() {
	# As the "Configure gateway API check key" step of deploy.yml (issue #2791).
	$KN create secret generic gateway-canary-key --from-literal=GATEWAY_CANARY_KEY="$API_KEY" --dry-run=client -o yaml | $K apply -f - >/dev/null
	release_script "$1" "$NS" "${@:2}"
}

# Release N's secrets as deploy.yml applies them: the test values of ci-render.mjs encrypted
# with SOPS (test-only key, rule of .sops.yaml), decrypted, then release.sh apply-secrets.
# Before the migrations, so db-migrate-user sees the keys N adds (issue #698).
apply_secrets() {
	(cd "$ROOT" && node tests/k8s/ci-render.mjs --secret | sops encrypt --filename-override tests/k8s/secrets.enc.yaml) >"$WORK/secrets.enc.yaml" &&
		SOPS_AGE_KEY_FILE="$ROOT/tests/k8s/sops-test-key.txt" sops decrypt "$WORK/secrets.enc.yaml" | release_script apply-secrets "$NS"
}

# Overlay of checkout $1 pinned to the digests of file $2 as deploy.yml's
# "Apply overlay", adapted to kind by the ci-render.mjs of that checkout, into file $3.
# Each stage writes a file: node never shares a pipe with its producer (a node
# crash broke the pipe in runs 43321359421 and 43328471185).
render_kind() {
	RELEASE_DIR="$1" release_script render "$1/deploy/k8s/overlays/staging" ghcr.io/trading-model "$2" >"$3.raw" || return 1
	# trading-model-secrets is applied apart (deploy, apply_secrets): an older ci-render.mjs injects its own.
	node "$1/tests/k8s/ci-render.mjs" <"$3.raw" |
		awk '/^---/ { if (doc !~ /\n  name: trading-model-secrets\n/) printf "%s", doc; doc = "" } { doc = doc $0 "\n" }
			END { if (doc !~ /\n  name: trading-model-secrets\n/) printf "%s", doc }' >"$3" || return 1
	rm -f "$3.raw"
}

apply_release() {
	local rendered file
	file="$(mktemp "$WORK/rendered.XXXXXX")"
	render_kind "$1" "$2" "$file" || return 1
	rendered="$(cat "$file")"
	rm -f "$file"
	# N-1 runs as if it predated the exporter keys (ADR-0056, issue #698): N adds them and
	# restarts the database pods, as a real upgrade to 3.1.0.
	[ "$1" != "$PREVIOUS" ] ||
		rendered="$(sed -E 's/key: (MYSQL|REDIS)_EXPORTER_PASSWORD$/key: \1_EXPORTER_PASSWORD_BEFORE_ADR_0056/' <<<"$rendered")"
	# First deploy of N-1 (`$3` = first): applied as is.
	if [ "${3:-}" = first ]; then
		echo "$rendered" | $K apply -f -
		return
	fi
	# "Apply node agents": the node agents of this checkout (node-exporter is new in it, ADR-0056).
	$K kustomize "$1/deploy/k8s/overlays/staging/node-agents" | $K apply -f - || return 1
	# Alloy reads its ConfigMap at startup only: N's masking rules need a restart over N-1's pods (#5340).
	[ "$1" = "$PREVIOUS" ] || $KNODE rollout restart daemonset/alloy || return 1
	[ "$1" = "$PREVIOUS" ] || release_script prune-promtail || return 1
	[ "$1" = "$PREVIOUS" ] || release_script prune-prometheus-operator "$NS" || return 1
	echo "$rendered" >"$WORK/app.yaml"
	# As deploy.yml, whose rollback takes this verb from the workflow's own revision ($ROOT).
	release_script apply "$NS" <"$WORK/app.yaml"
}

wait_node_agents() {
	local workload
	for workload in $($KNODE get daemonset -o name); do
		$KNODE rollout status "$workload" --timeout=300s
	done
}

# First deploy of release N-1, as deploy.yml on an empty cluster.
deploy() {
	# The overlay of N-1 holds Prometheus Operator objects and its pods mount csi.cert-manager.io:
	# CRDs and CSI driver first, as the cluster admin does (same pins in N-1 and N).
	log "release N-1: cluster prerequisites, node agents"
	release_script cluster-prereqs
	$K kustomize "$PREVIOUS/deploy/k8s/overlays/staging/node-agents" | $K apply -f -
	# Registered before the overlay, or audit-logger crash-loops past its progress deadline (run 43331271388).
	$K -n cert-manager rollout status daemonset/cert-manager-csi-driver --timeout=300s
	# hostPath dirs are root:root and fsGroup skips hostPath: the trainer (uid 10001) must write (#1246).
	docker exec "${CLUSTER}-control-plane" install -d -o 10001 -g 10001 /var/local/kind-rwx/trainer-checkpoints
	$K apply -f "$ROOT/tests/k8s/kind-fixtures.yaml"

	# As deploy.yml: the receivers exist before Alertmanager starts, or its
	# failed notifications fire AlertmanagerNotificationsFailing.
	alert_credentials
	# The test Secret without the exporter keys (see apply_release), applied as is: N-1 may predate SOPS.
	node "$ROOT/tests/k8s/ci-render.mjs" --secret |
		sed -E '/^  (MYSQL|REDIS)_EXPORTER_PASSWORD: /d' | $KN apply -f -

	log "release N-1: staging overlay, images pinned by digest"
	apply_release "$PREVIOUS" "$WORK/digests-previous" first
	# The TLS consumers (redis, mysql) need their CA secrets: cert-manager
	# never created them in run 43331271388. Bounded: a missing CA fails here, not 10 min later.
	# Ingress certificates (letsencrypt-prod, ACME) cannot be issued without internet: left out.
	local certs
	certs="$($KN get certificate -o name | grep -vE '/(api|grafana)-trading-model-tls$')"
	$KN wait --for=condition=Ready $certs --timeout=300s
	$KN create configmap binance-stub \
		--from-file=server.mjs="$ROOT/tests/e2e/binance-stub/server.mjs" \
		--dry-run=client -o yaml | $K apply -f -
	$KN apply -f "$ROOT/tests/k8s/binance-stub.yaml"

	log "waiting for MySQL, then the services and migrations of release N-1"
	# 600 s/300 s: run 42498902230, cold deploy of N-1 took 4 m 25 s in all, slowest Deployment
	# (scraper collector) ~65 s, api-gateway ~77 s; DaemonSets ready within 3 s. Verify rollouts (3 replicas,
	# rolling restart). Margins kept for slower runners.
	rollout statefulset/mysql 600
	RELEASE_DIR="$PREVIOUS" release_script wait-infra "$NS" && chart app "$PREVIOUS" "$WORK/digests-previous"

	log "waiting for every workload"
	for workload in $($KN get deployment,statefulset -o name); do
		rollout "$workload" 600
	done
	wait_node_agents
}

# Applied migrations: "<id> <checksum>" per line.
applied_migrations() {
	mysql_root "SELECT id, checksum FROM financial_scraper._migrations ORDER BY id"
}

# Pod template of every Deployment or StatefulSet (images, config checksum), one JSON line each.
templates() {
	local dep
	for dep in $(release_script deployments); do
		# Env sorted by name: a rollback patch may reorder it (no env reads another through $(VAR)).
		echo "$dep $($KN get deployment,statefulset -l "app.kubernetes.io/component=$dep" -o json | jq -cS '.items[0].spec.template | .spec.containers[].env |= (. // [] | sort_by(.name))')"
	done
}

# One release attempt in the order of deploy.yml: digests of file `$1`, more helm arguments `${@:2}`.
release() {
	apply_secrets || return 1
	apply_release "$ROOT" "$1" || return 1
	release_script wait-infra "$NS" || return 1
	chart app "$ROOT" "$1" "${@:2}" || return 1
	release_script index-build "$NS" "ghcr.io/trading-model/db-migrate@$(awk '$1 == "db-migrate" { print $2 }' "$1")" || return 1
	release_script redis-last "$NS" <"$WORK/app.yaml" || return 1
	release_check smoke-test
}

# shellcheck source=tests/k8s/probe-availability.sh
. "$(dirname "${BASH_SOURCE[0]}")/probe-availability.sh"

# Runs `$2...` (a release step named `$1`) under the probe (PROBE_ROUTES through edge-proxy).
# Fails above PROBE_MAX_FAILURES (default 0: a release must not drop a request) failed
# requests or when a BTCUSDT candle is missing (the stub serves 1m klines) during the window.
release_under_probe() {
	local rc=0
	rm -rf "$WORK/probe-logs"
	mkdir -p "$WORK/probe-logs"
	_release_under_probe "$@" || rc=$?
	[ "$rc" = 0 ] || probe_failure_report
	return "$rc"
}

# Failed responses (route, status, body) and the gateway / scraper logs of the
# window, followed per pod from before `release`: the rollout deletes the N-1
# pods, after which `kubectl logs` can no longer read them.
probe_failure_report() {
	local f
	echo "--- failed probe responses"
	sort "$WORK/probe.count.err" 2>/dev/null | uniq -c | head -20
	for f in "$WORK"/probe-logs/*.log; do
		[ -e "$f" ] || continue
		echo "--- log $(basename "$f")"
		cat "$f"
	done
}

_release_under_probe() {
	local step="$1" stop="$WORK/probe.stop" out="$WORK/probe.count" max="${PROBE_MAX_FAILURES:-0}" pid gap_pid start rc=0 began svc pod
	local requests failures row candles gap need
	rm -f "$stop" "$out" "$out.err"
	echo "0 0" >"$out"
	probe_wait_ready || return 1
	# After the wait: the candle window below must not include it.
	began=$SECONDS
	for svc in api-gateway audit-logger; do
		for pod in $($KN get pods -l "app.kubernetes.io/component=$svc" -o name); do
			$KN logs -f "$pod" --all-containers --prefix >"$WORK/probe-logs/${pod#pod/}.log" 2>&1 &
		done
	done
	probe_availability "$stop" "$out" 2> >(tee "$out.err" >&2) &
	pid=$!
	# A failing command under errexit must not leave the probe or the log
	# followers running.
	# shellcheck disable=SC2064
	trap "touch '$stop'; kill $pid \$(jobs -p) 2>/dev/null || true; trap - RETURN" RETURN
	start="$(mysql_root "SELECT UTC_TIMESTAMP(3)" | tr -d '\r')"
	[ -n "$start" ] || fail "could not read the window start from MySQL" || return
	# Recreate pause (issue #2849): seconds (2 s steps) risk-execution has no ready pod.
	(
		down=0
		while [ ! -e "$stop" ]; do
			[ "$($KN get statefulset risk-execution -o jsonpath='{.status.readyReplicas}' 2>/dev/null)" -ge 1 ] 2>/dev/null || down=$((down + 2))
			sleep 2
		done
		echo "$down" >"$WORK/risk-down"
	) &
	gap_pid=$!
	shift
	"$@" || rc=$?
	touch "$stop"
	wait "$pid" || true
	wait "$gap_pid" || true
	log "  risk-execution had no ready pod for about $(cat "$WORK/risk-down" 2>/dev/null || echo '?') s during the $step (Recreate)"
	read -r requests failures <"$out"
	log "  availability during the $step: $requests requests, $failures failed (threshold $max)"
	summary "Availability probe during the $step (edge-proxy, $PROBE_ROUTES): $requests requests, $failures failed (threshold $max)"
	[ "$rc" = 0 ] || return "$rc"
	[ "$requests" -gt 0 ] || fail "the availability probe sent no request" || return
	[ "$failures" -le "$max" ] || {
		# 000 is a timeout or refused connection (a route without ready pod); 4xx/5xx come from the route itself.
		log "the $step dropped $failures request(s) (threshold $max); status codes: $(sed -n 's/^probe: .* answered //p' "$out.err" | sort | uniq -c | tr -s ' 
' ' ')"
		return 1
	}
	# Candles in the window and their largest gap (the last one before included).
	# shortcut: open times only and the scraper backfills, so a missed scrape that
	# heals is not seen; measure the write delay (created_at) if that ever matters.
	# One candle per minute: expect floor(window / 60) - 1, at least 1. A
	# scraper pod replaced by the rollout can miss the :00 scrape (CI run
	# 42528580742: 0 candles in a 72 s window), so wait up to 90 s after the
	# window for it to write (it backfills) before judging.
	need=$(((SECONDS - began) / 60 - 1))
	[ "$need" -ge 1 ] || need=1
	local deadline=$((SECONDS + 90))
	while :; do
		row="$(mysql_root "SELECT COUNT(CASE WHEN timestamp >= '$start' THEN 1 END), COALESCE(MAX(TIMESTAMPDIFF(SECOND, prev, timestamp)), 0) FROM (SELECT timestamp, LAG(timestamp) OVER (ORDER BY timestamp) AS prev FROM financial_scraper.market_candles WHERE symbol='BTCUSDT' AND interval_value='1m' AND timestamp >= '$start' - INTERVAL 2 MINUTE) c" | tr -d '\r')"
		read -r candles gap <<<"$row"
		[[ "$candles" =~ ^[0-9]+$ && "$gap" =~ ^[0-9]+$ ]] || fail "candle check failed: MySQL answered '$row'" || return
		{ [ "$candles" -lt "$need" ] && [ "$SECONDS" -lt "$deadline" ]; } || break
		sleep 5
	done
	log "  BTCUSDT 1m candles during the $step: $candles (need $need), largest gap ${gap}s"
	[ "$candles" -ge "$need" ] || fail "too few market candles during the $step: $candles < $need" || return
	[ "$gap" -le 60 ] || fail "a market candle was missed during the $step (gap ${gap}s > 60 s)" || return
}

# Upgrade N-1 to N the way deploy.yml does it (issue #413): a forced failure and its
# rollback (ADR-0040: N-1 runs on schema N, a rollback never runs `down`),
# `migrate-down 1` and up again, then the upgrade to N.
upgrade() {
	local started=$SECONDS before_templates before_migrations
	# The images of N-1 read the signal registry of N-1: a newer one may hold keys they refuse.
	local previous_registry=(--set-file "signalRegistry=$PREVIOUS/services/financial-scraper/src/config/signal-registry.json")
	# As deploy.yml "Install cluster prerequisites": CRDs and CSI driver of N, before the chart.
	release_script cluster-prereqs || return 1
	before_templates="$(templates)"
	before_migrations="$(applied_migrations)"
	[ -n "$before_migrations" ] || fail "release N-1 applied no migration" || return
	[ "$(exporter_users)" = 0 ] || fail "release N-1 already has the MySQL exporter user: the upgrade would not prove issue #698" || return


	log "upgrade N-1 → N with a forced failure: api-gateway pinned to a digest that does not exist"
	sed 's/^api-gateway .*/api-gateway sha256:0000000000000000000000000000000000000000000000000000000000000000/' \
		"$WORK/digests-current" >"$WORK/digests-broken"
	# Short timeout (the migration hooks included): this rollout can never complete (issue #486). release.sh app rolls the chart back.
	# Its ::error:: is expected: printed as plain text, or the job's first annotation misleads.
	watch_single_writers &
	local watcher=$!
	! release "$WORK/digests-broken" --timeout 5m 2>&1 | sed -u 's/^::error::/expected failure: /' || { stop_watch "$watcher"; fail "an upgrade whose api-gateway image does not exist passed" || return; }
	stop_watch "$watcher" || return 1
	[ "$(HELM_DRIVER=configmap helm status trading-model -n "$NS" --kube-context "kind-$CLUSTER" -o json | jq -r .info.status)" = deployed ] ||
		fail "the chart is not back to a deployed revision after the failed upgrade" || return
	# The first N-1 → N attempt ran db-migrate-user once, before the overlay that
	# brings the exporter keys: the user exists only if their Secret keys were
	# applied before the Job (issue #698). MySQL stays on N (not rolled back).
	rollout statefulset/mysql 600
	[ "$(exporter_users)" = 1 ] || fail "no MySQL exporter user after the first upgrade attempt: the new Secret keys were not applied before db-migrate-user" || return
	log "  MySQL exporter user created before the overlay restarted MySQL"

	local dep template expected
	while read -r dep template; do
		expected="$(echo "$before_templates" | sed -n "s/^$dep //p")"
		[ "$template" = "$expected" ] || {
			log "$dep is not back on its N-1 pod template after the rollback"
			diff <(echo "$expected" | jq .) <(echo "$template" | jq .) || true
			return 1
		}
	done < <(templates)
	local image name digest
	for image in $(templates | cut -d' ' -f2- | jq -r '(.spec.initContainers // []) + .spec.containers | .[].image' |
		grep '^ghcr.io/trading-model/' | sort -u); do
		name="${image#ghcr.io/trading-model/}"
		digest="${name#*@}"
		name="${name%@*}"
		grep -qx "$name $digest" "$WORK/digests-previous" || fail "image $image is not the N-1 digest of $name" || return
	done
	local missing
	missing="$(comm -23 <(echo "$before_migrations" | sort) <(applied_migrations | sort))"
	[ -z "$missing" ] || fail "migrations of release N-1 no longer applied after the rollback: $missing" || return
	RELEASE_DIR="$PREVIOUS" release_check smoke-test
	log "  rollback: every Deployment back on its N-1 pod template (images, config checksum), N-1 migrations applied"

	log "migrate-down 1, then the migrations again"
	local applied last
	applied="$(applied_migrations)"
	last="$(echo "$applied" | tail -1 | cut -f1)"
	MIGRATE_IMAGE=ghcr.io/trading-model/db-migrate:latest release_check migrate-down 1
	[ "$(applied_migrations)" = "$(echo "$applied" | sed '$d')" ] || fail "migrate-down 1 did not undo exactly $last: $(applied_migrations | cut -f1 | tr '\n' ' ')" || return
	# The hooks of the chart with the migrations of N, the services still on N-1.
	{ grep -v '^db-migrate ' "$WORK/digests-previous"; grep '^db-migrate ' "$WORK/digests-current"; } >"$WORK/digests-migrate"
	chart app "$ROOT" "$WORK/digests-migrate" "${previous_registry[@]}" || return 1
	[ "$(applied_migrations)" = "$applied" ] || fail "the migrations after migrate-down 1 differ from before: $(applied_migrations | cut -f1 | tr '\n' ' ')" || return
	log "  $last rolled back and applied again, same checksums"

	# The journal of N-1 (AOF on the volume of redis-0) must survive the move to the Redis of N.
	local journal_before journal_after
	journal_before="$(journal_len)" || return 1
	log "upgrade N-1 → N, availability probed through edge-proxy"
	verify_collection_gap "upgrade N-1 → N" release_under_probe "upgrade to N" release "$WORK/digests-current" || fail "the upgrade to release N failed, dropped requests, or stopped the market data 120 s or more" || return
	# One pod each (Recreate, no Lease).
	local one
	for one in financial-scraper trader-trainer; do
		wait_for 120 "[ \"\$(\$KN get pods -l app.kubernetes.io/component=$one -o name | wc -l)\" -eq 1 ]" || fail "not one $one pod after the upgrade: $($KN get pods -l app.kubernetes.io/component=$one -o name | tr '\n' ' ')" || return
	done
	log "  one financial-scraper pod, one trader-trainer pod"
	[ "$($KN get pod redis-0 -o jsonpath='{.metadata.labels.controller-revision-hash}')" = \
		"$($KN get statefulset redis -o jsonpath='{.status.updateRevision}')" ] &&
		journal_after="$(journal_len)" && [ "$journal_after" -ge "$journal_before" ] &&
		wait_for 300 '[ "$(risk_outbox_len)" = 0 ]' || {
			log "redis-0 not on the template of N, journal entries lost (${journal_after:-?} after $journal_before) or risk-execution outbox not drained"
			return 1
		}
	log "  redis-0 on the template of N, journal $journal_before entries before, $journal_after after, risk-execution outbox empty"
	# Issue #2057 (ADR-0088): the db-index-build Job reaches MySQL (NetworkPolicy) and builds the indexes; deploy does not wait for it.
	log "db-index-build: idx_*_symbol_ts built, idx_*_symbol dropped"
	wait_for 600 '[ "$(symbol_ts_indexes)" = "2 0" ]' || {
		$KN logs job/db-index-build --tail=30 || true
		log "db-index-build left '$(symbol_ts_indexes)' (built, old) instead of '2 0'"
		return 1
	}
	log "restart of financial-scraper on release N (Recreate): the new pod collects again"
	verify_collection_gap "restart N → N" restart deployment/financial-scraper || return 1
	# Every exporter reaches its database, so neither MySQLDown nor RedisDown
	# (critical, verify-release rolls back on them) fires (issue #698).
	log "exporters up after the upgrade: min(mysql_up) = min(redis_up) = 1, no MySQLDown / RedisDown"
	wait_for 180 '[ "$(prometheus_value "min(mysql_up)")" = 1 ] && [ "$(prometheus_value "min(redis_up)")" = 1 ] &&
		[ -z "$(prometheus_value "ALERTS{alertname=~\"MySQLDown|RedisDown\"}")" ]' || {
			log "  min(mysql_up)=$(prometheus_value 'min(mysql_up)') min(redis_up)=$(prometheus_value 'min(redis_up)')"
			return 1
		}
	if [ "${KIND_FULL_ROLLBACK:-1}" = 0 ]; then
		log "full rollback skipped (KIND_FULL_ROLLBACK=0)"
	else
		full_rollback || return 1
	fi
	log "OK: upgrade N-1 → N, forced failure and rollback, migrate-down 1 and up in $((SECONDS - started)) s"
	summary "Upgrade N-1 → N with forced failure and rollback: $((SECONDS - started)) s"
}

# Background: fails (file $WORK/two-writers) when two pods of risk-execution or of trader-trainer exist at once.
watch_single_writers() {
	local c
	rm -f "$WORK/two-writers"
	while :; do
		for c in risk-execution trader-trainer; do
			[ "$($KN get pods -l "app.kubernetes.io/component=$c" -o name | wc -l)" -le 1 ] || echo "$c" >>"$WORK/two-writers"
		done
		sleep 1
	done
}

# Kills watcher `$1`; fails when it saw two writers (issue #5025).
stop_watch() {
	kill "$1" 2>/dev/null || true
	wait "$1" 2>/dev/null || true
	[ ! -s "$WORK/two-writers" ] || fail "two pods at once during the rollback: $(sort -u "$WORK/two-writers" | tr '\n' ' ')" || return
}

# deploy.yml with rollback=true (issue #3021), from release N: the schema guard refuses a contract migration
# N-1 does not know, then (after an explicit migrate-down, as the runbook says) N-1 is applied
# whole with no migration (helm --no-hooks), and NetworkPolicies and CronJobs are N-1's. Ends back on N.
# wait-infra and smoke-test come from N-1's checkout, as deploy.yml runs them from the N-1 tag:
# N's smoke-test probes from api-gateway, which N-1's NetworkPolicies may refuse (issue #3070).
# verify-release comes from N: N-1's queries a Prometheus the admission policy stops its operator creating (issue #5062).
full_rollback() {
	local unknown migrations_before out drift
	log "full rollback N → N-1 (deploy.yml rollback=true)"
	mysql_root "INSERT INTO financial_scraper._migrations (id, name, checksum) VALUES ('999_unknown_to_n1', 'x', 'x')" || return 1
	# N's own migrations too: those N-1 does not know are applied by now, schema-check needs their files.
	mkdir -p "$WORK/n-migrations" && cp "$ROOT"/scripts/migrations/*.up.sql "$WORK/n-migrations/" &&
		echo '-- additive' >"$WORK/n-migrations/999_unknown_to_n1.up.sql" || return 1
	release_script schema-check "$NS" "$PREVIOUS/scripts/migrations" "$WORK/n-migrations" || fail "schema-check refused an additive migration unknown to N-1" || return
	echo '-- contract: v9.9.9' >"$WORK/n-migrations/999_unknown_to_n1.up.sql"
	! release_script schema-check "$NS" "$PREVIOUS/scripts/migrations" "$WORK/n-migrations" 2>/dev/null || fail "schema-check accepted a contract migration unknown to N-1" || return
	mysql_root "DELETE FROM financial_scraper._migrations WHERE id = '999_unknown_to_n1'" || return 1
	unknown="$(comm -23 <(applied_migrations | cut -f1 | sort) <(ls "$PREVIOUS/scripts/migrations" | sed -n 's/\.up\.sql$//p' | sort) | wc -l)"
	[ "$unknown" = 0 ] || MIGRATE_IMAGE=ghcr.io/trading-model/db-migrate:latest release_check migrate-down "$unknown"
	release_script schema-check "$NS" "$PREVIOUS/scripts/migrations" "$ROOT/scripts/migrations" || return 1
	migrations_before="$(applied_migrations)"
	out="$WORK/full-rollback.log"
	watch_single_writers &
	local watcher=$!
	{
		release_script stop-statefulsets "$NS" &&
		apply_release "$PREVIOUS" "$WORK/digests-previous" &&
			release_script prune-network-policies "$NS" <"$WORK/app.yaml" &&
			RELEASE_DIR="$PREVIOUS" release_script wait-infra "$NS" &&
			chart app "$PREVIOUS" "$WORK/digests-previous" --no-hooks &&
			release_script redis-last "$NS" <"$WORK/app.yaml" &&
			RELEASE_DIR="$PREVIOUS" release_check smoke-test &&
			verify_release
	} 2>&1 | tee "$out"
	local rc=${PIPESTATUS[0]}
	stop_watch "$watcher" || return 1
	[ "$rc" = 0 ] || return 1
	[ "$(applied_migrations)" = "$migrations_before" ] || fail "the full rollback ran a migration" || return
	# $WORK/app.yaml is N-1's render: any NetworkPolicy or CronJob still differing from it stayed on N.
	drift="$($K diff -f "$WORK/app.yaml" 2>/dev/null | grep -E '^diff .*(NetworkPolicy|CronJob).' || true)"
	[ -z "$drift" ] || fail "NetworkPolicies or CronJobs not back on N-1: $drift" || return
	log "  N-1 applied whole, no migration run; back to N"
	release "$WORK/digests-current"
}

mysql_now() {
	mysql_root "SELECT UTC_TIMESTAMP(3)"
}

# Longest interval in seconds between two consecutive BTCUSDT order books (one per
# scrape cycle) since `$1`; empty while fewer than two.
collection_gap() {
	mysql_root "SELECT MAX(TIMESTAMPDIFF(MICROSECOND, prev, ts)) / 1000000 FROM (SELECT timestamp AS ts, LAG(timestamp) OVER (ORDER BY timestamp) AS prev FROM financial_scraper.market_order_books WHERE symbol = 'BTCUSDT' AND timestamp >= '$1') AS cycles"
}

# Runs the rollout command `$2...` of financial-scraper and fails when the market
# data gap across it reaches 120 s (the scrape runs every 10 s in CI, values-ci.yaml;
# Recreate stops the old pod before the new one starts). `$1` names the rollout in the log.
verify_collection_gap() {
	local label="$1" since rolled gap
	shift
	since="$(mysql_now)"
	"$@" || return 1
	# The old pod gone: from now on only the new one collects.
	wait_for 120 '[ "$($KN get pods -l app.kubernetes.io/component=financial-scraper -o name | wc -l)" -eq 1 ]' || {
		log "  $label: not one financial-scraper pod"
		return 1
	}
	rolled="$(mysql_now)"
	# Two cycles of the new pod after the rollout: the gap is fully measured.
	wait_for 120 "[ \"\$(mysql_root \"SELECT COUNT(*) FROM financial_scraper.market_order_books WHERE symbol = 'BTCUSDT' AND timestamp > '$rolled'\")\" -ge 2 ]" || {
		log "  $label: no market data after the rollout"
		return 1
	}
	gap="$(collection_gap "$since")"
	log "  $label: longest market data gap ${gap} s (limit 120 s)"
	summary "financial-scraper rollout ($label): longest market data gap ${gap} s"
	awk -v g="${gap:-999}" 'BEGIN { exit !(g < 120) }'
}

mysql_count() {
	mysql_root "SELECT COUNT(*) FROM financial_scraper.$1" 2>/dev/null
}

# Prometheus API path `$1` read in its pod, wget options `${@:2}`.
prom() {
	$KN exec prometheus-server-0 -c prometheus-prometheus -- wget "${@:2}" -qO- "http://localhost:9090/api/v1/$1"
}

# Instant PromQL query `$1`, wget options `${@:2}`.
prom_query() {
	prom "query?query=$(jq -rn --arg q "$1" '$q | @uri')" "${@:2}"
}

# Value of the first series of the instant PromQL query `$1`, empty when none.
prometheus_value() {
	prom_query "$1" | jq -r '.data.result[0].value[1] // empty'
}

# MySQL accounts named `exporter` (ADR-0056, created by db-migrate-user).
exporter_users() {
	mysql_root "SELECT COUNT(*) FROM mysql.user WHERE user='exporter'"
}

# Every configured job must have active targets, all up: a scrape pool Prometheus
# failed to create (missing tls_config file at startup) has no target at all.
# `$1`: a job left out (stopped on purpose).
prometheus_targets_down() {
	local config
	config="$(prom status/config)" || return 1
	prom 'targets?state=active' |
		CONFIG="$config" IGNORE="${1:-}" node -e 'const t=JSON.parse(require("fs").readFileSync(0,"utf8")).data.activeTargets;
			const jobs=[...JSON.parse(process.env.CONFIG).data.yaml.matchAll(/job_name: *(\S+)/g)].map((m)=>m[1].replace(/^["\x27]|["\x27]$/g,""));
			const seen=new Set(t.map((x)=>x.labels.job));
			const missing=jobs.filter((j)=>!seen.has(j) && j!==process.env.IGNORE);
			const down=t.filter((x)=>x.health!=="up" && x.labels.job!==process.env.IGNORE);
			for (const j of missing) console.error(`${j}: no active target (scrape pool not created?)`);
			for (const x of down) console.error(`${x.labels.job}: ${x.health} ${x.lastError}`);
			process.exit(jobs.length>0 && missing.length===0 && down.length===0 ? 0 : 1)'
}

# Groups of checks, one CI job each (ci.yml, matrix `group`): each runs on a
# freshly deployed and upgraded stack, so a group never depends on another one.
verify() {
	verify_network
	verify_observability
	[ -z "$($K -n trading-model-node get ds promtail --ignore-not-found -o name)$($K get clusterrole promtail --ignore-not-found -o name)" ] ||
		fail "promtail left after the upgrade" || return 1
	verify_backup_group
	log "OK: the staging overlay works on Kubernetes"
}

# The admission policy (ADR-0011) refuses each case although RBAC allows it: an account with the
# `admin` role of the namespace, and the deploy account for the pods that name another identity.
verify_admission() {
	local pod out
	$KN create rolebinding attacker --clusterrole=admin --user=attacker --dry-run=client -o yaml | $K apply -f - >/dev/null
	pod='{"apiVersion":"v1","kind":"Pod","metadata":{"name":"admission-test"},"spec":{"serviceAccountName":"default","securityContext":{"runAsNonRoot":true,"runAsUser":10001,"seccompProfile":{"type":"RuntimeDefault"}},"containers":[{"name":"c","image":"busybox","securityContext":{"allowPrivilegeEscalation":false,"capabilities":{"drop":["ALL"]}}}]%s}}'
	local csi='"volumes":[{"name":"v","csi":{"driver":"csi.cert-manager.io","volumeAttributes":{"csi.cert-manager.io/uri-sans":"spiffe://trading-model.local/ns/${POD_NAMESPACE}/sa/api-gateway","csi.cert-manager.io/dns-names":"api-gateway"}}}]'
	local ca='"volumes":[{"name":"v","secret":{"secretName":"spiffe-ca"}}]'
	local cert='{"apiVersion":"cert-manager.io/v1","kind":"Certificate","metadata":{"name":"admission-test"},"spec":{"secretName":"admission-test","dnsNames":["api-gateway"],"issuerRef":{"name":"spiffe-ca","kind":"Issuer"}}}'
	local case user manifest
	for case in "attacker|$(printf "$pod" '')" "deployer|$(printf "$pod" ",$csi")" "deployer|$(printf "$pod" ",$ca")" "deployer|$cert"; do
		user="${case%%|*}"
		manifest="${case#*|}"
		[ "$user" = attacker ] || user=trading-model-deployer
		out="$($KN --as="$user" create --dry-run=server -f - <<<"$manifest" 2>&1)" && { fail "admission policy let through: $manifest"; return 1; }
		grep -q "ValidatingAdmissionPolicy 'trading-model-spiffe'" <<<"$out" || fail "refused by something else than the admission policy: $out" || return 1
	done
	log "admission policy: workload by another account, foreign SVID, spiffe-ca and its Certificate refused"
}

verify_network() {
	verify_admission
	log "market data reaches MySQL (stub → scraper → MySQL)"
	wait_for 300 '[ "$(mysql_count market_candles)" -gt 0 ]'
	log "  candles=$(mysql_count market_candles)"

	verify_egress
	verify_db_ingress
	verify_admin_page
	verify_mysql_tls
	verify_redis_tls
	verify_bus

	log "external path: edge-proxy → api-gateway → trader-trainer"
	$KN port-forward svc/edge-proxy 18449:8080 >/dev/null 2>&1 &
	local forward=$!
	trap 'kill $forward 2>/dev/null || true' RETURN
	wait_for 30 'curl -s -o /dev/null http://localhost:18449/'
	local url="http://localhost:18449/v1/trader-trainer/training-status"
	[ "$(curl -s -o /dev/null -w '%{http_code}' "$url")" = "401" ] || fail "a request without API key was not rejected" || return
	wait_for 120 "curl -sf -o /dev/null -H 'x-api-key: $API_KEY' $url"
	log "  training status: $(curl -s -H "x-api-key: $API_KEY" "$url")"
}

# Secrets in clear text reach Loki masked (issue #5340): written on stdout of audit-logger, read back from Loki.
verify_log_masking() {
	log "Alloy masks secrets before Loki"
	local fake="ghp_0123456789abcdefghijABCDEFGHIJ0123"
	$KN exec deploy/audit-logger -c audit-logger -- sh -c "echo 'mask5340 connect redis://default:S3cretPw@redis:6380 failed password=hunter2 Bearer abcDEF123.tok $fake' > /proc/1/fd/1"
	local q="%7Bcomponent%3D%22audit-logger%22%7D%20%7C%3D%20%22mask5340%22"
	wait_for 180 "$KN get --raw '/api/v1/namespaces/$NS/services/loki:http/proxy/loki/api/v1/query_range?query=$q' | grep -qF 'mask5340 connect redis://default:[REDACTED]@redis:6380 failed password=[REDACTED] Bearer [REDACTED] [REDACTED]'"
}

verify_observability() {
	verify_traces

	log "Prometheus scrapes every target over mTLS (SVID)"
	wait_for 180 prometheus_targets_down
	# A failed probe turns the restart of a pod into SLOAvailabilityFastBurn (issue #3849).
	wait_for 180 '[ "$(prometheus_value "min(probe_success{job=\"blackbox-exporter\"})")" = 1 ]'

	log "Loki receives the pod logs (alloy)"
	wait_for 180 "$KN get --raw /api/v1/namespaces/$NS/services/loki:http/proxy/loki/api/v1/label/component/values | grep -q audit-logger"

	verify_log_masking
	verify_alerts
	verify_release
	verify_svid_rotation
}

# Rotation (ADR-0011): the CSI driver replaces the certificate of a running pod
# (CI: 30 min, renewed every 10) and the services keep scraping over mTLS with it.
svid_serial() {
	$KN exec "$1" -c audit-logger -- node -e 'console.log(new (require("crypto").X509Certificate)(require("fs").readFileSync("/var/run/secrets/spiffe.io/tls.crt")).serialNumber)'
}

verify_svid_rotation() {
	local pod first
	pod="$($KN get pod -l app.kubernetes.io/component=audit-logger -o name | head -1)"
	first="$(svid_serial "$pod")"
	log "SVID rotation: waiting for a new certificate in $pod (serial $first)"
	wait_for 720 '[ "$(svid_serial "$pod")" != "$first" ]'
	wait_for 120 prometheus_targets_down
	log "  renewed in place (serial $(svid_serial "$pod")), every target still up over mTLS"
}

# Restore drill (skipped on PRs that touch no backup code, SKIP_BACKUP_DRILL=true),
# then the identity check, which stops mysql-0 and so runs last.
verify_backup_group() {
	if [ "${SKIP_BACKUP_DRILL:-}" = "true" ]; then
		log "restore drill skipped (SKIP_BACKUP_DRILL=true)"
	else
		verify_backup
	fi
}

# Issue #599 (telemetry started after Express recorded nothing). Jaeger is read through a
# port-forward, which the NetworkPolicies do not filter.
# Jaeger >= 2.21 dropped the v1 search: api_v3 streams one OTLP-JSON object per line (404 when no trace matches).
jaeger_traces() {
	local from until
	from="$(date -u -d '1 hour ago' +%Y-%m-%dT%H:%M:%SZ)" until="$(date -u -d '5 minutes' +%Y-%m-%dT%H:%M:%SZ)"
	curl -sf "http://localhost:18686/api/v3/traces?query.serviceName=$1&query.searchDepth=100&query.startTimeMin=$from&query.startTimeMax=$until"
}

traces_span_services() {
	# The edge drops the client traceparent: find the trace by the unique `trace=` query value
	# of verify_traces; it tells a lost propagation (api-gateway spans only) from an absent trace.
	jaeger_traces api-gateway |
		node -e '
			const marker = `trace=${process.argv[1]}`;
			const traces = new Map();
			for (const line of require("fs").readFileSync(0, "utf8").split("\n").filter(Boolean)) {
				for (const rs of JSON.parse(line).result?.resourceSpans ?? []) {
					const service = rs.resource?.attributes?.find((a) => a.key === "service.name")?.value?.stringValue;
					for (const span of rs.scopeSpans?.flatMap((s) => s.spans) ?? []) {
						const t = traces.get(span.traceId) ?? { names: new Set(), hit: false };
						t.names.add(service);
						t.hit ||= JSON.stringify(span).includes(marker);
						traces.set(span.traceId, t);
					}
				}
			}
			const names = [...([...traces.values()].find((t) => t.hit)?.names ?? [])];
			console.error(`trace=${process.argv[1]} widest=${names.join(",")}`);
			process.exit(names.includes("api-gateway") && names.includes("trader-trainer") ? 0 : 1)' "$TRACE_ID"
}

verify_traces() {
	log "a request through edge-proxy gives a Jaeger trace spanning api-gateway and trader-trainer"
	$KN port-forward svc/edge-proxy 18451:8080 >/dev/null 2>&1 &
	local edge=$!
	$KN port-forward svc/jaeger 18686:16686 >/dev/null 2>&1 &
	local jaeger=$!
	local result=0 codes=""
	TRACE_ID="$(od -An -N16 -tx1 /dev/urandom | tr -d ' \n')"
	wait_for 30 'curl -s -o /dev/null http://localhost:18451/ && curl -s -o /dev/null http://localhost:18686/' || result=1
	# ci-render.mjs samples 100 %.
	if [ "$result" = 0 ]; then
		codes="$(for _ in $(seq 30); do
			curl -s -o /dev/null -w '%{http_code}\n' -H "x-api-key: $API_KEY" \
				"http://localhost:18451/v1/trader-trainer/training-status?trace=$TRACE_ID"
		done | sort | uniq -c | tr '\n' ' ')"
	fi
	# Batch exporter (5 s), tail_sampling decision_wait (10 s) then collector batch (1 s): a few polls at most.
	if [ "$result" = 0 ] && wait_for 120 traces_span_services; then
		log "  $(traces_span_services 2>&1)"
	else
		traces_span_services || true
		log "  http codes: ${codes:-none}"
		log "  trader-trainer traces in Jaeger: $(jaeger_traces trader-trainer | wc -l)"
		result=1
	fi
	# No RETURN trap: it would replace the one of verify (traps are global).
	kill "$edge" "$jaeger" 2>/dev/null || true
	return "$result"
}

# ci-render.mjs drops every internet egress rule: kind must enforce the
# NetworkPolicies for that to block anything (kindnet does since kind v0.24).
# Control: a pod of a namespace without policy reaches the same URL.
verify_egress() {
	local url="https://example.com"
	log "internet egress: refused to financial-scraper, allowed without policy"
	retry 3 $K run egress-control -n default --rm -i --restart=Never --quiet \
		--image="$CURL_IMAGE" -- curl -s -o /dev/null -m 10 "$url" || fail "  the control pod has no internet: the check proves nothing" || return
	if $KN exec deploy/financial-scraper -c financial-scraper -- \
		node -e "fetch('$url',{signal:AbortSignal.timeout(5000)}).then(()=>process.exit(0),()=>process.exit(1))"; then
		log "  financial-scraper reached $url: NetworkPolicy not enforced"
		return 1
	fi
}

# Throwaway pod `$1` with labels `$2` (none when empty) running the JSON
# command `$4` in image `$3`. Restricted
# Pod Security: the security context is spelled out.
probe_pod() {
	$KN run "$1" --rm -i --restart=Never --quiet --image="$3" ${2:+--labels="$2"} --overrides="{
		\"apiVersion\": \"v1\",
		\"spec\": {
			\"securityContext\": {\"runAsNonRoot\": true, \"runAsUser\": 999, \"seccompProfile\": {\"type\": \"RuntimeDefault\"}},
			\"containers\": [{
				\"name\": \"$1\", \"image\": \"$3\",
				\"command\": $4,
				\"securityContext\": {\"allowPrivilegeEscalation\": false, \"capabilities\": {\"drop\": [\"ALL\"]}}
			}]
		}
	}"
}

# TCP connect of `$3` (host:port) from a throwaway pod `$1` with labels `$2`
# (none when empty), with bash of the MySQL image (issue #747).
tcp_probe() {
	local img
	img="$(grep -m1 -oE 'mysql(:[^@ ]+)?@sha256:[0-9a-f]+' "$ROOT/deploy/k8s/infra/mysql.yaml")"
	probe_pod "$1" "$2" "$img" "[\"timeout\", \"5\", \"bash\", \"-c\", \"exec 3<>/dev/tcp/${3%:*}/${3#*:}\"]"
}

# Only the listed components reach MySQL and Redis (issue #747).
verify_db_ingress() {
	local target host label
	log "MySQL 3306, Redis 6380, api-gateway 3000 and edge-proxy 8080: refused to an unlisted pod, allowed to a listed component (issue #813)"
	for target in mysql-primary:3306:financial-scraper redis-headless:6380:audit-logger api-gateway:3000:edge-proxy admin-interface:3000:api-gateway edge-proxy:8080:blackbox-exporter; do
		label="${target##*:}"
		host="${target%:*}"
		retry 3 tcp_probe db-probe-allowed "app.kubernetes.io/component=$label" "$host" >/dev/null || fail "  a $label pod could not reach $host: the check proves nothing" || return
		! tcp_probe db-probe-denied "" "$host" >/dev/null 2>&1 || fail "  a pod without component label reached $host" || return
	done
}

# Without Cloudflare Access configuration the admin page refuses everyone (403, issue #5202), over mTLS with the pod's own SVID.
verify_admin_page() {
	log "admin-interface: the page refuses without Cloudflare Access"
	# shellcheck disable=SC2016 # runs in the pod
	$KN exec deploy/admin-interface -c admin-interface -- node -e 'const f=require("fs"),d="/var/run/secrets/spiffe.io/";require("https").get("https://localhost:3000/",{cert:f.readFileSync(d+"tls.crt"),key:f.readFileSync(d+"tls.key"),rejectUnauthorized:false},r=>{let b="";r.on("data",c=>b+=c).on("end",()=>process.exit(r.statusCode===403&&!b.includes("<html")?0:1))}).on("error",()=>process.exit(1))' ||
		fail "  the admin page did not refuse with 403 (no Cloudflare Access configured)" || return
}

# Redis TLS (issue #930, ADR-0047): verified by name on 6380, clear port closed.
verify_redis_tls() {
	local cli="REDISCLI_AUTH=\$REDIS_INTERNAL_PASSWORD redis-cli --user operator"
	log "Redis TLS: certificate verified by name, clear port closed"
	$KN wait --for=condition=Ready certificate/redis-tls --timeout=120s
	[ "$($KN exec redis-0 -c redis -- sh -c "$cli $REDIS_TLS -p 6380 PING")" = PONG ] || fail "  no TLS session verified by name on redis-0:6380" || return
	! $KN exec redis-0 -c redis -- sh -c "$cli -p 6379 PING" >/dev/null 2>&1 || fail "  clear port redis-0:6379 answers" || return
	log "  TLS session verified on redis-0, clear port refused"
}

# Entries of journal streams audit-logger reads in N-1 and N, summed (on redis-0, as audit-logger).
journal_len() {
	# shellcheck disable=SC2016 # expanded in the pod
	$KN exec redis-0 -c redis -- sh -c 'for t in dlq.entry.added training.model.published risk.order.transitioned; do
		REDISCLI_AUTH=$REDIS_AUDIT_LOGGER_PASSWORD redis-cli --tls --cacert /etc/redis-tls/ca.crt --sni redis -p 6380 --user audit-logger XLEN "trading-model:message-manager:journal:$t"; done' |
		awk '!/^[0-9]+$/ { bad = 1 } { s += $1 } END { if (bad || NR != 3) exit 1; print s }'
}

# Events risk-execution keeps in its outbox file until the bus accepts them (config/audit.ts).
risk_outbox_len() {
	$KN exec pod/risk-execution-0 -c risk-execution -- node -e 'const f="/data/risk-execution/risk-event-outbox.json",s=require("fs");console.log(s.existsSync(f)?JSON.parse(s.readFileSync(f)).length:0)'
}

# Bus library (ADR-0073, issue #1835): model-evaluator's BusConsumer handles an entry
# of the trainer with its own ACL user, and the audit-dlq CLI reaches the dead streams.
verify_bus() {
	local key=trading-model:message-manager:journal:training.model.published
	local cli="$KN exec redis-0 -c redis -- sh -c 'REDISCLI_AUTH=\$REDIS_MODEL_EVALUATOR_PASSWORD redis-cli $REDIS_TLS -p 6380 --user model-evaluator"
	log "bus: BusConsumer of model-evaluator, audit-dlq in audit-logger"
	wait_for 120 "$cli XINFO CONSUMERS $key model-evaluator' | grep -q '^model-evaluator-'"
	# Release N-1 workers may have read the entry first: assert on the group (read, nothing pending, no lag), not on this pod's counter.
	wait_for 600 "$cli XINFO GROUPS $key' | awk 'prev==\"name\"{g=(\$0==\"model-evaluator\")} g&&prev==\"entries-read\"{r=\$0} g&&prev==\"pending\"{p=\$0} g&&prev==\"lag\"{l=\$0} {prev=\$0} END{exit !(r>=1 && p==0 && l==0)}'" || {
		eval "$cli XINFO GROUPS $key'" 2>&1 | tail -40
		$KN get pods -o wide | grep -E 'redis|model-evaluator|trader-trainer'
		$KN logs pod/trader-trainer-0 -c trader-trainer --tail=60 2>&1 | grep -iE "train|publish|error" | grep -v ENOTFOUND | tail -30
		# Entries model-evaluator read but never acknowledged, and what it logged about them.
		eval "$cli XPENDING $key model-evaluator - + 20'" 2>&1 | tail -40
		$KN logs deploy/model-evaluator -c model-evaluator --tail=80 2>&1 | grep -iE "evaluat|replay|error|warn" | tail -40
		return 1
	}
	$KN exec deploy/audit-logger -c audit-logger -- node services/audit-logger/dist/application/dlq-cli.js op-01 list training.model.published
}

# MySQL TLS (issue #767, ADR-0060), from the tls-reload sidecar of mysql-0 (mysql
# client, MYSQL_PWD = root password, client certificate of root).
verify_mysql_tls() {
	local tls="--ssl-mode=VERIFY_IDENTITY --ssl-ca=/etc/mysql-tls/ca.crt" cert="--ssl-cert=/etc/mysql-client-root/tls.crt --ssl-key=/etc/mysql-client-root/tls.key"
	local run="$KN exec mysql-0 -c tls-reload -- mysql -h mysql-primary -N -e"
	log "MySQL TLS: certificate verified by name, plain and certificate-less connections refused"
	$KN wait --for=condition=Ready certificate/mysql-tls certificate/mysql-client-root certificate/mysql-client-scraper --timeout=120s
	[ -n "$($run "SHOW STATUS LIKE 'Ssl_cipher'" -uroot $tls $cert | cut -f2)" ] || {
		log "  no TLS session with a client certificate and --ssl-mode=VERIFY_IDENTITY on mysql-primary"
		return 1
	}
	[ "$($run 'SELECT @@require_secure_transport' -uroot $tls $cert)" = 1 ] || fail "  require_secure_transport is not ON" || return
	! $run 'SELECT 1' -uroot --ssl-mode=DISABLED >/dev/null 2>&1 || fail "  plain connection accepted" || return
	! $run 'SELECT 1' -uroot $tls >/dev/null 2>&1 || fail "  TLS connection without client certificate accepted" || return
	log "  TLS session verified, plain and certificate-less connections refused"
	# ADR-0027: no right on the whole database left from the image, grants on its own tables only.
	[ "$(mysql_root "SELECT CONCAT((SELECT COUNT(*) FROM mysql.db WHERE User = 'scraper'), ' ', (SELECT COUNT(*) FROM mysql.tables_priv WHERE User = 'scraper'), ' ', (SELECT COUNT(*) FROM mysql.tables_priv WHERE User = 'scraper' AND Table_name LIKE 'audit%'))" | tr -d '\r')" = "0 7 0" ] ||
		fail "  MySQL user scraper is not limited to its own tables" || return
}

# The post-rollout gate of deploy.yml: every service answers /health/ready.
smoke() {
	log "deploy smoke test (release.sh smoke-test)"
	release_check smoke-test
}

# Alertmanager receivers pointed at the in-cluster sink (tests/k8s/alert-sink.yaml).
alert_credentials() {
	$K get namespace "$NS" >/dev/null 2>&1 || $K create namespace "$NS"
	$KN apply -f "$ROOT/tests/k8s/alert-sink.yaml"
	$KN create secret generic alertmanager-credentials \
		--from-literal=SLACK_WEBHOOK_URL=http://alert-sink:8080/slack \
		--from-literal=DEADMAN_URL=http://alert-sink:8080/deadman \
		--from-literal=PUSHOVER_USER_KEY=kind \
		--from-literal=PUSHOVER_TOKEN=kind \
		--dry-run=client -o yaml | $K apply -f -
}

# Alerting end to end: the always-firing Watchdog reaches the in-cluster sink.
verify_alerts() {
	log "alerting: Prometheus → Alertmanager → receivers (Watchdog, no critical alert)"
	alert_credentials
	rollout deployment/alert-sink 180
	# The optional Secret volume is filled by the kubelet's next sync.
	wait_for 300 "$KN exec deployment/alert-sink -- bun -e 'const r = await (await fetch(\"http://localhost:8080/received\")).json(); process.exit(r.some((x) => x.path === \"/deadman\" && x.alerts.includes(\"Watchdog\")) ? 0 : 1)'"
	log "  Watchdog delivered to the dead man's switch"
	# No critical alert on a healthy stack: checked by verify_release (release.sh verify-release).
}

# The functional gate of deploy.yml, same command: API through edge-proxy,
# fresh market data, no critical alert. One pass (no observation window).
verify_release() {
	log "release gate (release.sh verify-release)"
	VERIFY_WINDOW_SECONDS=0 release_check verify-release
}

mysql_root() {
	$KN exec mysql-0 -c mysql -- sh -c "MYSQL_PWD=\"\$MYSQL_ROOT_PASSWORD\" mysql -uroot -N -e \"$1\""
}

# "<idx_*_symbol_ts count> <idx_*_symbol count>" on the indexed market tables (ADR-0088).
symbol_ts_indexes() {
	mysql_root "SELECT CONCAT(COUNT(DISTINCT CASE WHEN index_name IN ('idx_candles_symbol_ts','idx_tickers_symbol_ts') THEN index_name END), ' ', COUNT(DISTINCT CASE WHEN index_name IN ('idx_candles_symbol','idx_tickers_symbol') THEN index_name END)) FROM information_schema.statistics WHERE table_schema = 'financial_scraper'" | tr -d '\r'
}

runner() {
	$KN exec restore-runner -- sh -c "$1"
}

inspector() {
	$KN exec backup-inspector -- sh -c "$1"
}

# risk-execution admin route `$1` as scripts/risk-admin.sh: `status` from its own pod (service SVID),
# `kill-switch[/rearm]` with body `$2` through edge-proxy and the risk:admin + risk:rearm key, actor = key name (ADR-0059).
risk_admin() {
	if [ "$1" = status ]; then
		$KN exec pod/risk-execution-0 -c risk-execution -- node -e 'const f=require("fs"),d="/var/run/secrets/spiffe.io/",[m,u]=process.argv.slice(1);const q=require("https").request(u,{method:m,headers:{"content-type":"application/json"},cert:f.readFileSync(d+"tls.crt"),key:f.readFileSync(d+"tls.key"),rejectUnauthorized:false},r=>r.pipe(process.stdout));q.on("error",()=>process.exit(1));q.end()' GET https://localhost:3000/admin/status
		return
	fi
	$KN port-forward svc/edge-proxy 18452:8080 >/dev/null 2>&1 &
	local forward=$!
	trap "kill $forward 2>/dev/null || true; trap - RETURN" RETURN
	wait_for 30 'curl -s -o /dev/null http://localhost:18452/'
	curl -sf -H "x-api-key: $API_KEY" -H content-type:application/json -d "${2:-}" "http://localhost:18452/v1/risk-execution/admin/$1"
}

# The real audit trail in MySQL (JSON: count, first, last, digest of the hashes, broken = a
# sequence gap or a previousHash that is not the dataHash before it). The content hashes are
# checked by audit-logger itself (audit_metric, chain-cli report).
audit_chain() {
	mysql_root "SET SESSION group_concat_max_len = 1073741824;
		SELECT JSON_OBJECT('count', COUNT(*), 'first', MIN(chain_sequence), 'last', MAX(chain_sequence),
			'digest', SHA2(GROUP_CONCAT(data_hash ORDER BY chain_sequence SEPARATOR ''), 256),
			'broken', IF(SUM(bad) > 0, CONCAT(SUM(bad), ' broken links'), NULL))
		FROM (SELECT chain_sequence, data_hash, COALESCE(LAG(chain_sequence) OVER w <> chain_sequence - 1
			OR LAG(data_hash) OVER w <> previous_hash, 0) AS bad
			FROM financial_scraper.audit_events WINDOW w AS (ORDER BY chain_sequence)) chain" | tr -d '\r'
}

# Publishes a dlq.entries.deleted audit event: dlq-cli delete of an unknown id, on a subscribed
# topic (the ACL only lets audit-logger write the dead streams of those); exit 1 is expected.
seed_audit_event() {
	$KN exec deployment/audit-logger -c audit-logger -- \
		node services/audit-logger/dist/application/dlq-cli.js op-01 delete training.model.published none >/dev/null 2>&1 || true
}

# Waits up to 300 s for field `$1` (count or last) of the audit chain to exceed
# `$2`. Market data is no longer chained (#992): the chain only grows on audit,
# training and DLQ events, so one is published every 30 s until it does.
audit_grows() {
	local waited=0
	until [ "$(audit_chain | json_field "$1")" -gt "$2" ] 2>/dev/null; do
		[ "$waited" -lt 300 ] || fail "the audit chain did not grow in 300 s ($1 still not above $2)" || return
		[ $((waited % 30)) -ne 0 ] || seed_audit_event
		sleep 5
		waited=$((waited + 5))
	done
}

# Field `$1` of the JSON object read on stdin.
json_field() {
	node -e 'const v = JSON.parse(require("fs").readFileSync(0, "utf8"))[process.argv[1]]; console.log(v === null ? "null" : v)' "$1"
}

# Metric `$1` of the audit-logger pods (one value per pod).
audit_metric() {
	local pod
	for pod in $($KN get pods -l app.kubernetes.io/component=audit-logger -o jsonpath='{.items[*].metadata.name}'); do
		$KN exec "$pod" -c audit-logger -- node -e 'const f=require("fs"),d="/var/run/secrets/spiffe.io/";require("https").get(process.argv[1],{cert:f.readFileSync(d+"tls.crt"),key:f.readFileSync(d+"tls.key"),rejectUnauthorized:false},r=>{r.pipe(process.stdout);process.exitCode=r.statusCode<300?0:1}).on("error",()=>process.exit(1))' https://localhost:3000/metrics 2>/dev/null |
			awk -v name="$1" '$1 == name {print int($2)}'
	done
}

# The services writing to MySQL, stopped during a restore (BACKUP_DR.md): a
# write between the dump restore and the binlog replay would make it fail.
WRITERS="audit-logger financial-scraper"

# Creates job `$1` from CronJob `$2` (a leftover one deleted first) and waits for it.
run_cronjob() {
	$KN delete job "$1" --ignore-not-found
	$KN create job "$1" --from="cronjob/$2" || return 1
	if ! $KN wait --for=condition=complete "job/$1" --timeout=600s; then
		$KN logs "job/$1" --tail=60 || true
		return 1
	fi
}

no_clear_files() {
	local clear
	clear="$(inspector "find /backups -type f ! -name '*.age' ! -path '/backups/metrics/*'")" || return 1
	[ -z "$clear" ] || fail "$1: $clear" || return
}

# Command `$1` in restore-runner with the age identity of the drill (`key` of
# verify_backup) at /tmp/identity: sent through stdin, deleted after.
with_identity() {
	echo "$key" | $KN exec -i restore-runner -- sh -c "umask 077 && cat > /tmp/identity && $1; rc=\$?; rm -f /tmp/identity; exit \$rc"
}

# Chain JSON `$1` has no break; `$2` is the failure message.
audit_intact() {
	[ "$(echo "$1" | json_field broken)" = "null" ] || fail "$2: $1" || return
}

# Restore drill (AGENTS.md, CI/CD; point-in-time recovery, ADR-0031): backup,
# disaster, restore from the off-site copy only, each step logged below.
verify_backup() {
	drill_begin kind
	log "restore drill: seeding known data"
	mysql_root "CREATE DATABASE restore_drill; CREATE TABLE restore_drill.markers (id INT PRIMARY KEY); INSERT INTO restore_drill.markers VALUES (1), (2), (3);"
	# Past retention (1827 days) and in the dump: restore-k8s.sh must purge it (issue #743).
	mysql_root "INSERT INTO financial_scraper.market_tickers (symbol, market, source, open, high, low, last, volume, timestamp, close_time) VALUES ('DRILLEXP', 'spot', 'drill', 1, 1, 1, 1, 1, NOW() - INTERVAL 2000 DAY, NOW() - INTERVAL 2000 DAY);"
	# Engaged before the backup, re-armed after it: the restore must bring it back (issue #1933).
	risk_admin kill-switch '{"scope":"symbol","symbol":"BTCUSDT","reason":"restore_drill"}' >/dev/null

	log "restore drill: recording the real audit trail"
	audit_grows count 0
	local audit_before audit_last
	audit_before="$(audit_chain)"
	audit_intact "$audit_before" "the audit chain is broken before any backup" || return 1
	audit_last="$(echo "$audit_before" | json_field last)"
	log "  audit chain verified: $(echo "$audit_before" | json_field count) events up to sequence $audit_last"

	log "encrypted backup (db-backup CronJob, age, off-site copy)"
	$KN apply -f "$ROOT/tests/k8s/backup-s3.yaml"
	rollout deployment/backup-s3 120
	local key recipient
	key="$(docker run --rm --memory 64m --entrypoint age-keygen ghcr.io/trading-model/backup-tools:latest 2>/dev/null)"
	recipient="$(echo "$key" | sed -n 's/^# public key: //p')"
	$KN create configmap backup-encryption --from-literal=BACKUP_AGE_RECIPIENTS="$recipient" \
		--dry-run=client -o yaml | $K apply -f -
	local step_started=$SECONDS target
	# ADR-0094: backup-runner execs into the database pods only.
	for target in mysql-0:yes redis-0:no; do
		[ "$($KN auth can-i create "pods/${target%:*}" --subresource=exec \
			--as="system:serviceaccount:$NS:backup-runner" || true)" = "${target#*:}" ] || fail "backup-runner exec right on ${target%:*} is not '${target#*:}'" || return
	done
	run_cronjob backup-volumes-ci db-backup-volumes || return 1
	run_cronjob backup-ci db-backup || return 1
	drill_record backup_daily $((SECONDS - step_started))
	$KN logs job/backup-ci | grep -E '✓|✗|⚠' | sed 's/^/  /'

	$KN delete pod restore-runner backup-inspector --ignore-not-found
	$KN apply -f "$ROOT/tests/k8s/restore-runner.yaml"
	# restore-k8s.sh writes Jobs and Pods: only the deploy account may (admission policy), so it acts as it (K8S_AS).
	$K apply -f - <<EOF
apiVersion: rbac.authorization.k8s.io/v1
kind: ClusterRole
metadata: {name: restore-runner-as-deployer}
rules: [{apiGroups: [""], resources: [users], verbs: [impersonate], resourceNames: [trading-model-deployer]}]
---
apiVersion: rbac.authorization.k8s.io/v1
kind: ClusterRoleBinding
metadata: {name: restore-runner-as-deployer}
roleRef: {apiGroup: rbac.authorization.k8s.io, kind: ClusterRole, name: restore-runner-as-deployer}
subjects: [{kind: ServiceAccount, name: restore-runner, namespace: $NS}]
EOF
	$KN wait --for=condition=ready pod/restore-runner pod/backup-inspector --timeout=120s
	# Paths stay inside `sh -c` strings: Git Bash (local runs on Windows)
	# rewrites bare /paths arguments into Windows paths.
	no_clear_files "unencrypted backup files" || return 1
	inspector "grep -qx 'backup_encrypted 1' /backups/metrics/backup.prom"
	inspector "grep -qx 'backup_last_status{component=\"offsite\"} 1' /backups/metrics/backup.prom"
	local offsite
	offsite="$($KN exec deployment/backup-s3 -- sh -c "find /data/backups/staging -name '*.age' | wc -l")"
	# 3 dumps (mysql, checkpoints, risk) + the PITR starting point of mysql +
	# the run manifest (backup-lib.sh, write_manifest).
	[ "$offsite" -ge 5 ] || fail "only $offsite encrypted file(s) copied off-site (expected 5)" || return
	local listed
	listed="$(inspector "find /backups/manifests -name 'manifest_*.json.age' | wc -l")"
	[ "$listed" -ge 1 ] || fail "the backup run wrote no manifest: restore-k8s.sh would find nothing to restore" || return
	log "  every file is age-encrypted, $offsite copied off-site, run manifest written"
	risk_admin kill-switch/rearm '{"scope":"symbol","symbol":"BTCUSDT","reason":"after the backup"}' >/dev/null
	$KN exec pod/trader-trainer-0 -c trader-trainer -- touch /data/checkpoints/after-backup.marker

	log "point-in-time: writes after the daily dump (markers, audit events)"
	local audit_dumped
	audit_dumped="$(audit_chain | json_field last)"
	mysql_root "INSERT INTO restore_drill.markers VALUES (4);"
	audit_grows last "$audit_dumped"

	log "restore drill: writers stopped ($WRITERS), as BACKUP_DR.md requires"
	local writer
	local -A replicas
	for writer in $WRITERS; do
		replicas[$writer]="$($KN get deployment "$writer" -o jsonpath='{.spec.replicas}')"
		$KN scale deployment "$writer" --replicas=0
	done
	# financial-scraper drains its candle backlog on shutdown
	# (terminationGracePeriodSeconds: 60): a writer still running would write
	# after the instant, or during the restore.
	for writer in $WRITERS; do
		$KN wait --for=delete pod -l "app.kubernetes.io/component=$writer" --timeout=420s || true
		if [ -n "$($KN get pod -l "app.kubernetes.io/component=$writer" -o name)" ]; then
			log "writer $writer still has pods after 420 s: the point-in-time drill needs every writer stopped"
			return 1
		fi
	done

	# The state to get back: everything written up to the instant.
	local audit_pitr until
	audit_pitr="$(audit_chain)"
	audit_intact "$audit_pitr" "the audit chain is broken before the incremental backup" || return 1
	sleep 2
	until="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
	sleep 2
	# After the instant: archived, but must not come back.
	mysql_root "INSERT INTO restore_drill.markers VALUES (5);"
	log "  instant $until: audit chain up to sequence $(echo "$audit_pitr" | json_field last) (dump: $audit_dumped)"

	log "point-in-time: binlog archives (db-backup-incremental CronJob)"
	step_started=$SECONDS
	run_cronjob backup-incremental-ci db-backup-incremental || return 1
	drill_record backup_incremental $((SECONDS - step_started))
	$KN logs job/backup-incremental-ci | grep -E '✓|✗|⚠' | sed 's/^/  /'
	no_clear_files "unencrypted or partial backup files" || return 1
	for component in mysql-binlog; do
		inspector "grep -qx 'backup_last_status{component=\"$component\",run=\"incremental\"} 1' /backups/metrics/backup-incremental.prom" || {
			log "incremental archive of $component did not succeed"
			return 1
		}
		inspector "grep -qx 'backup_pitr_gap{component=\"$component\",run=\"incremental\"} 0' /backups/metrics/backup-incremental.prom" || {
			log "$component: chain reported broken (backup_pitr_gap) or not reported"
			return 1
		}
	done
	inspector "grep -qx 'backup_last_status{component=\"checkpoints\",run=\"incremental\"} 1' /backups/metrics/backup-incremental.prom"
	inspector "grep -qx 'backup_last_status{component=\"risk\",run=\"incremental\"} 1' /backups/metrics/backup-incremental.prom"
	inspector "grep -qx 'backup_last_status{component=\"offsite\",run=\"incremental\"} 1' /backups/metrics/backup-incremental.prom"
	log "  archives encrypted and off-site"
	# From here on, the backup-data volume counts as lost with the cluster.
	$KN delete pod backup-inspector --wait=false

	drill_disaster
	step_started=$SECONDS
	log "restore drill: disaster (MySQL volume with the market data and the audit trail deleted)"
	# The MySQL volume itself: empty `mysql` schema (no migrator/retention/exporter), new server_uuid.
	$KN scale statefulset/mysql --replicas=0
	$KN wait --for=delete pod/mysql-0 --timeout=120s
	$KN delete pvc mysql-data-mysql-0 --wait=true
	$KN scale statefulset/mysql --replicas=1
	rollout statefulset/mysql
	chart mysql-users "$ROOT" "$WORK/digests-current" || return 1
	drill_record disaster $((SECONDS - step_started))

	log "restore drill: total loss, backup-data unused: scripts/fetch-offsite.sh --pitr from the off-site bucket"
	local claims
	claims="$($KN get pod restore-runner -o jsonpath='{.spec.volumes[*].persistentVolumeClaim.claimName}')"
	[ -z "$claims" ] || fail "restore-runner mounts $claims: the drill would not restore from the off-site copy" || return
	local started fetch_seconds restore_seconds fetched dir
	started=$SECONDS
	runner "bash /scripts/fetch-offsite.sh --pitr --components mysql,mysql-core,checkpoints,risk --dest /restore"
	fetch_seconds=$((SECONDS - started))
	drill_record fetch_offsite "$fetch_seconds"
	# The daily run: 4 dumps (mysql, mysql-core, checkpoints, risk) + 1 PITR starting point + the run manifest, plus the
	# checkpoints and risk dumps of the db-backup-incremental run and its
	# manifest (the same staged risk dump, kill switch engaged; taken after
	# the --until instant below, so restore-k8s.sh takes the daily run's).
	fetched="$(runner "find /restore -type f \( -name 'financial_scraper_*.sql.gz.age' -o -name 'checkpoints_*.age' -o -name 'risk_*.age' -o -name '*.pitr.age' -o -name 'manifest_*.json.age' \) | wc -l")"
	[ "$fetched" -eq 9 ] || {
		log "fetch-offsite.sh fetched $fetched file(s) of the run instead of 9 (4 dumps, 1 PITR starting point, run manifest, 1 newer checkpoints/risk run)"
		return 1
	}
	for dir in mysql/binlog; do
		[ "$(runner "find /restore/$dir -type f -name '*.gz.age' | wc -l")" -ge 1 ] || fail "fetch-offsite.sh --pitr fetched no archive into $dir" || return
	done

	# An instant the archives do not reach yet: refused before touching data.
	local refused restore="BACKUP_DIR=/restore BACKUP_AGE_IDENTITY=/tmp/identity K8S_NAMESPACE=$NS K8S_AS=trading-model-deployer bash /scripts/restore-k8s.sh"
	if refused="$(with_identity "$restore --dry-run --components mysql --until $(date -u +%Y-%m-%dT%H:%M:%SZ) 2>&1")"; then
		log "restore-k8s.sh --until accepted an instant after the last archive: $refused"
		return 1
	fi
	[ "$(echo "$refused" | grep -c 'do not reach the requested instant')" -eq 1 ] || {
		log "restore-k8s.sh --until refused for another reason: $refused"
		return 1
	}
	log "  run and archives fetched, an instant past the archives is refused"

	# The mysql-core dump (the only one kept past 30 days, ADR-0032) into the
	# emptied MySQL; --until is refused for it, so no instant here.
	log "restore drill: scripts/restore-k8s.sh --components mysql-core --timestamp <run> into the emptied MySQL"
	started=$SECONDS
	local core_ts core_audit core_last
	core_ts="$(runner "ls /restore/mysql-core/financial_scraper_*.sql.gz.age")"
	core_ts="${core_ts##*financial_scraper_}"
	core_ts="${core_ts%%.*}"
	[ -n "$core_ts" ] || fail "fetch-offsite.sh fetched no mysql-core dump" || return
	with_identity "$restore --components mysql-core --timestamp $core_ts" || fail "restore-k8s.sh failed on mysql-core $core_ts" || return
	drill_record restore_mysql_core $((SECONDS - started))
	[ "$(mysql_root "SELECT GROUP_CONCAT(id ORDER BY id) FROM restore_drill.markers")" = "1,2,3" ] || fail "mysql-core: drill markers are not 1,2,3 (the dump holds none of the later writes)" || return
	[ "$(mysql_root "SELECT COUNT(*) FROM financial_scraper._migrations" | tr -d '\r')" -gt 0 ] || fail "mysql-core: _migrations is empty" || return
	[ "$(mysql_count market_candles | tr -d '\r')" = "0" ] || fail "mysql-core: market_candles must exist and be empty (excluded table)" || return
	core_audit="$(audit_chain)"
	audit_intact "$core_audit" "the audit chain restored from mysql-core is broken" || return 1
	core_last="$(echo "$core_audit" | json_field last)"
	[ "$core_last" -gt 0 ] && [ "$core_last" -le "$audit_dumped" ] || fail "mysql-core: audit sequence $core_last outside 1..$audit_dumped" || return
	log "  mysql-core restored: audit chain intact up to sequence $core_last, markers 1,2,3"
	mysql_root "DROP DATABASE financial_scraper; DROP DATABASE restore_drill"

	log "restore drill: scripts/restore-k8s.sh --until $until on the fetched run"
	started=$SECONDS
	# Output kept: restore-k8s.sh logs the duration of each component.
	local restore_log
	restore_log="$(mktemp)"
	with_identity "$restore --components mysql,checkpoints,risk --until $until" | tee "$restore_log"
	restore_seconds=$((SECONDS - started))
	drill_record_components "$restore_log"
	rm -f "$restore_log"
	drill_record restore_total_host "$restore_seconds"
	log "  off-site fetch ${fetch_seconds} s, restore ${restore_seconds} s (total $((fetch_seconds + restore_seconds)) s)"

	log "restore drill: checking the restored data"
	step_started=$SECONDS
	# Markers 1-3 from the dump, 4 from the replay, never 5 (after the instant).
	local mysql_markers
	mysql_markers="$(mysql_root "SELECT GROUP_CONCAT(id ORDER BY id) FROM restore_drill.markers")"
	[ "$mysql_markers" = "1,2,3,4" ] || fail "MySQL: drill markers $mysql_markers instead of 1,2,3,4" || return
	[ "$(mysql_root "SELECT COUNT(*) FROM mysql.user WHERE user IN ('migrator','retention','exporter')" | tr -d '\r')" = "3" ] || {
		log "MySQL: migrator, retention or exporter missing after the restore"
		return 1
	}
	[ "$(mysql_count market_candles)" -gt 0 ] || fail "MySQL: market_candles was not restored" || return
	[ "$(mysql_root "SELECT COUNT(*) FROM financial_scraper.market_tickers WHERE symbol='DRILLEXP'" | tr -d '\r')" = "0" ] || {
		log "MySQL: the row past its retention came back with the restore (post-restore purge missing)"
		return 1
	}
	$KN exec pod/trader-trainer-0 -c trader-trainer -- test ! -e /data/checkpoints/after-backup.marker || fail "checkpoints: a file written after the backup survived the restore" || return
	risk_admin status | grep -q '"BTCUSDT":"restore_drill"' || fail "risk-execution: the kill switch engaged before the backup is off after the restore" || return
	# Up to the instant: every audit event written after the dump too, with
	# the same hashes, and every dead letter.
	local audit_restored
	audit_restored="$(audit_chain)"
	audit_intact "$audit_restored" "the restored audit chain is broken" || return 1
	local field
	for field in count first last digest; do
		[ "$(echo "$audit_restored" | json_field "$field")" = "$(echo "$audit_pitr" | json_field "$field")" ] || {
			log "the restored audit trail differs ($field): at the instant $audit_pitr, after $audit_restored"
			return 1
		}
	done
	[ "$(mysql_root "SET SESSION group_concat_max_len = 1073741824; SELECT SHA2(GROUP_CONCAT(data_hash ORDER BY chain_sequence SEPARATOR ''), 256) FROM financial_scraper.audit_events WHERE chain_sequence <= $core_last" | tr -d '\r')" = "$(echo "$core_audit" | json_field digest)" ] || {
		log "the audit hashes restored from mysql-core differ from the daily dump's up to sequence $core_last"
		return 1
	}
	log "  audit trail restored up to the instant:$(echo "$audit_restored" | json_field count) events" \
		"(sequence $audit_dumped at the dump, $(echo "$audit_restored" | json_field last) restored), same hashes, chain verified"

	drill_record verify_data $((SECONDS - step_started))
	step_started=$SECONDS
	log "restore drill: writers restarted"
	for writer in $WRITERS; do
		$KN scale deployment "$writer" --replicas="${replicas[$writer]}"
	done
	for writer in $WRITERS; do
		rollout "deployment/$writer"
	done
	local restored_last
	restored_last="$(audit_chain | json_field last)"
	# New events must extend the restored chain, not start a new one.
	audit_grows last "$restored_last"
	local audit_after
	audit_after="$(audit_chain)"
	audit_intact "$audit_after" "audit-logger broke the chain after the restore" || return 1
	log "  audit-logger extends the restored chain (sequence $(echo "$audit_after" | json_field last))"
	# Its own verifier (ADR-0027) must agree: every pod verified the restored
	# chain and found it whole.
	wait_for 120 '[ -n "$(audit_metric audit_chain_verified_sequence)" ] && ! audit_metric audit_chain_verified_sequence | grep -qx 0'
	audit_metric audit_chain_broken | grep -qvx 0 && {
		log "audit-logger finds the restored chain broken"
		return 1
	}
	log "  audit-logger verified the restored chain up to $(audit_metric audit_chain_verified_sequence | sort -n | tail -1)"
	log "  MySQL (market data and audit trail) restored"
	# Operator command (issue #322): same checks a real restore gets, read-only (audit-logger running).
	log "restore drill: scripts/verify-restore-k8s.sh on the restored data"
	# The run manifest, decrypted in the runner, gives it the row counts of the dump.
	local mdir verify_out comp
	mdir="$(mktemp -d)"
	mkdir "$mdir/manifests"
	with_identity "age -d -i /tmp/identity \$(ls /restore/manifests/manifest_*.json.age | head -1)" >"$mdir/manifests/manifest_drill.json"
	for comp in mysql; do
		grep "\"component\":\"$comp\"" "$mdir/manifests/manifest_drill.json" | grep -q '"rows":{' || {
			log "the run manifest has no rows for $comp: the row count at the dump failed silently"
			return 1
		}
	done
	verify_out="$(BACKUP_DIR="$mdir" K8S_NAMESPACE="$NS" bash "$ROOT/scripts/verify-restore-k8s.sh" 2>&1)" || {
		log "verify-restore-k8s.sh failed on a correctly restored cluster: $verify_out"
		return 1
	}
	echo "$verify_out" | grep -q "rows (manifest" || fail "verify-restore-k8s.sh compared no row counts: $verify_out" || return
	# Negative test: a manifest counting more rows than restored (partial restore) must fail.
	sed -i 's/"financial_scraper.audit_events":[0-9]*/"financial_scraper.audit_events":999999999/' "$mdir/manifests/manifest_drill.json"
	if BACKUP_DIR="$mdir" K8S_NAMESPACE="$NS" bash "$ROOT/scripts/verify-restore-k8s.sh" >/dev/null 2>&1; then
		log "verify-restore-k8s.sh accepted a table with fewer rows than the manifest"
		return 1
	fi
	rm -rf "$mdir"
	log "  row counts of the manifest compared; a table below the manifest fails"
	# Negative test: one altered audit event (the oldest: audit-logger chains on the newest) must make it fail.
	local first
	first="$(audit_chain | json_field first)"
	mysql_root "UPDATE financial_scraper.audit_events SET data_hash = REVERSE(data_hash) WHERE chain_sequence = $first"
	! K8S_NAMESPACE="$NS" bash "$ROOT/scripts/verify-restore-k8s.sh" >/dev/null 2>&1
	local rejected=$?
	mysql_root "UPDATE financial_scraper.audit_events SET data_hash = REVERSE(data_hash) WHERE chain_sequence = $first"
	[ "$rejected" = 0 ] || fail "verify-restore-k8s.sh accepted an altered audit event" || return
	log "  verify-restore-k8s.sh passes on the restore and fails on an altered audit event"
	log "  workloads still get trusted SVIDs: Prometheus scrapes every target over mTLS"
	wait_for 300 prometheus_targets_down
	drill_record verify_services $((SECONDS - step_started))
	$KN delete pod restore-runner --wait=false
	# Default budget 1200 s: about 5 times the 252 s recovery window of the
	# first CI run, see tests/backup/drill-timings.sh.
	drill_finish 1200
}

delete() {
	"$KIND" delete cluster --name "$CLUSTER" || true
	# shellcheck disable=SC2086
	docker compose -f "$ROOT/docker-compose.yml" down --rmi local --volumes --remove-orphans >/dev/null 2>&1 || true
	# shellcheck disable=SC2046
	docker rmi $(release_images) >/dev/null 2>&1 || true
	git -C "$ROOT" worktree remove --force "$PREVIOUS" >/dev/null 2>&1 || true
	rm -rf "$WORK"
	git -C "$ROOT" worktree prune || true
}

dump() {
	$K get pods -A -o wide || true
	$KN get events --field-selector type=Warning --sort-by=.lastTimestamp | tail -40 || true
	for pod in $($KN get pods --no-headers | awk '{split($2, r, "/")} r[1] != r[2] || $3 != "Running" {print $1}'); do
		echo "===== $pod"
		$KN logs "$pod" --all-containers --tail=60 || true
		# Why the last container died (exit code, reason) and what it said.
		$KN describe pod "$pod" | grep -E -A6 "Last State:" || true
		for c in $($KN get pod "$pod" -o jsonpath='{range .status.containerStatuses[?(@.restartCount>0)]}{.name} {end}'); do
			$KN logs "$pod" -c "$c" --previous --tail=30 2>&1 || true
		done
	done
	echo "===== mysql-0 (mysql)"
	$KN logs mysql-0 -c mysql --tail=60 2>&1 | cut -c1-300 || true
	echo "===== loki-0 (loki), alloy warnings, loki labels"
	$KN logs loki-0 -c loki --tail=200 2>&1 | cut -c1-300 || true
	$KN logs loki-0 -c loki --previous --tail=100 2>&1 | cut -c1-300 || true
	$KNODE logs ds/alloy --tail=200 2>&1 | grep -E "level=(warn|error)" | cut -c1-300 | tail -40 || true
	$KN get --raw /api/v1/namespaces/$NS/services/loki:http/proxy/loki/api/v1/labels 2>&1 || true
	# The market data path and the audit trail, even when their pods look healthy (verify checks them).
	for workload in binance-stub financial-scraper audit-logger api-gateway trader-trainer otel-collector; do
		echo "===== $workload"
		$KN logs -l "app.kubernetes.io/component=$workload" --all-containers --tail=80 2>&1 | grep -v 'x509 context' || true
	done
	prometheus_diagnostics
	echo "===== market data in MySQL"
	mysql_root "SELECT 'candles', COUNT(*) FROM financial_scraper.market_candles" 2>&1 || true
	mysql_diagnostics
}

# Which route and status code feed an SLO alert: non-zero 5xx over 1 h, SLI error ratios, firing alerts.
prometheus_diagnostics() {
	echo "===== Prometheus: 5xx by job/path/status (1 h), SLI error ratios, firing alerts"
	local q row='"\(.metric | to_entries | map("\(.key)=\(.value)") | join(" ")) \(.value[1])"'
	for q in 'sum by (job, path, status) (increase(http_requests_total{status=~"5..",path!~"/ping|/health/ready|/metrics"}[1h]))' \
		'slo:sli_error:ratio_rate5m' 'slo:sli_error:ratio_rate1h'; do
		echo "--- $q"
		prom_query "$q" -T 10 2>&1 |
			jq -r ".data.result[] | select((.value[1] | tonumber) > 0) | $row" 2>&1 | head -40 || true
	done
	echo "--- alerts firing"
	prom alerts -T 10 2>&1 |
		jq -r '.data.alerts[] | select(.state == "firing") | "\(.labels | to_entries | map("\(.key)=\(.value)") | join(" ")) activeAt=\(.activeAt)"' 2>&1 | head -40 || true
}

# Why mysql-0 is not ready: its security contexts, and a host AppArmor profile attached by
# path (usr.sbin.mysqld on the GitHub runner) that confines the pod's mysqld shows in attr/current.
mysql_diagnostics() {
	[ "$($KN get pod mysql-0 -o jsonpath='{.status.containerStatuses[?(@.name=="mysql")].ready}' 2>/dev/null)" = "true" ] && return 0
	echo "===== mysql-0 diagnostics"
	$KN get pod mysql-0 -o jsonpath='{.spec.securityContext}{"\n"}{.spec.containers[0].securityContext}{"\n"}{.status.containerStatuses[0].imageID}{"\n"}' || true
	$KN exec mysql-0 -c mysql -- cat /proc/1/attr/current 2>&1 || true
}

rm -f "$WORK/last-log" # a line of an earlier CI step is not this failure
trap 'fail_summary $? "$*"' EXIT
case "${1:-all}" in
all)
	if [ "${KEEP_CLUSTER:-0}" != "1" ]; then
		trap 'rc=$?; fail_summary "$rc" all || dump; delete; exit $rc' EXIT
	fi
	cluster
	images
	load
	deploy
	upgrade
	smoke
	verify
	;;
verify_group)
	case "${2:-}" in
	network) verify_network ;;
	observability) verify_observability ;;
	backup) verify_backup_group ;;
	*)
		echo "usage: $0 verify_group [network|observability|backup]" >&2
		exit 64
		;;
	esac
	;;
*)
	steps="images load cluster deploy upgrade smoke verify verify_egress verify_db_ingress verify_mysql_tls verify_redis_tls verify_release verify_alerts verify_backup verify_traces dump delete"
	[[ " $steps " == *" $1 "* ]] || {
		echo "usage: $0 [all|verify_group <network|observability|backup>|${steps// /|}]" >&2
		exit 64
	}
	"$1"
	;;
esac
