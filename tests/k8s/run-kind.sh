#!/usr/bin/env bash
# Kubernetes smoke test on kind (CI `k8s` job, runs locally too): release N-1, forced failed
# upgrade and rollback, upgrade to N through deploy-release.sh as deploy.yml does, then checks.
#
#   tests/k8s/run-kind.sh [all|images|load|cluster|deploy|upgrade|smoke|verify|verify_egress|verify_mongo_ingress|verify_db_ingress|verify_mysql_tls|verify_redis_tls|verify_canary|verify_release|verify_alerts|verify_backup|verify_traces|dump]
#   tests/k8s/run-kind.sh delete   # cluster + the images built for it
#
# Env: KIND (binary), KIND_CLUSTER (trading-model-ci), KEEP_CLUSTER=1 (`all` keeps the cluster),
# KIND_PREVIOUS_REF (release N-1, HEAD^1), KIND_PREVIOUS_REGISTRY (N-1 is a release tag, signed
# images pulled with cosign), KIND_OVERLAY (staging; staging-local: partitioned data, #1066),
# KIND_FULL_ROLLBACK=0 (skip N → N-1 and back). Needs docker, git, kubectl, node, jq.
# `all` deletes the cluster: a forgotten one fills the Docker disk image and froze the host.
set -euo pipefail
# -e inside $(...) too: a 403 of seed_dead_letter went unnoticed (PR #1662).
shopt -s inherit_errexit

ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
# Git Bash: C:/ paths work for native tools, also with MSYS_NO_PATHCONV=1.
if command -v cygpath >/dev/null; then ROOT="$(cygpath -m "$ROOT")"; fi
KIND="${KIND:-kind}"
CLUSTER="${KIND_CLUSTER:-trading-model-ci}"
NS="trading-model-staging"
K="kubectl --context kind-${CLUSTER}"
CERT_MANAGER="v1.21.3" # same as deploy/staging-local/bootstrap.sh
CURL_IMAGE="curlimages/curl:8.11.1@sha256:c1fe1679c34d9784c1b0d1e5f62ac0a79fca01fb6377cdd33e90473c6f9f9a69" # multi-arch index, as realip.test.sh
API_KEY="dev-token-0123456789abcdef0123456789abcdef" # secret of the AUTH_TOKENS key dev:read+risk:admin:<secret> injected by ci-render.mjs
SERVICES="$(sed -n 's/^ *- \(.*\)\.yaml$/\1/p' "$ROOT/deploy/k8s/services/kustomization.yaml" | grep -vx edge-proxy | tr '\n' ' ')" # edge-proxy is not a first-party image
# First-party images: the IMAGES of deploy.yml.
IMAGES="$SERVICES spire-tools backup-tools db-migrate"
PREVIOUS_REF="${KIND_PREVIOUS_REF:-HEAD^1}"
# Kept between the CI steps, removed by `delete`.
WORK="$(dirname "$ROOT")/.kind-${CLUSTER}"
PREVIOUS="$WORK/previous"
# Saved by `images` (ci.yml k8s-images), loaded by `load`.
IMAGE_ARCHIVE="${KIND_IMAGE_ARCHIVE:-$WORK/images.tar}"
export COMPOSE_PROJECT_NAME="tmk8s"
export MYSQL_ROOT_PASSWORD="${MYSQL_ROOT_PASSWORD:-kind-ci}"
export MYSQL_PASSWORD="${MYSQL_PASSWORD:-kind-ci}"
export GRAFANA_PASSWORD="${GRAFANA_PASSWORD:-kind-ci}"
export MYSQL_EXPORTER_PASSWORD="${MYSQL_EXPORTER_PASSWORD:-kind-ci}"
# compose interpolates these (ADR-0067) even for `build`
for v in MONGO_ROOT_PASSWORD MONGO_EXPORTER_PASSWORD MONGO_BACKUP_PASSWORD MONGO_AUDIT_PASSWORD; do
	export "$v=${!v:-kind-ci}"
done

log() {
	echo "[kind] $*"
	echo "$*" 2>/dev/null >"$WORK/last-log" || true
}

# The last [kind] line (the cause) becomes the job annotation.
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

# Polls `$2` (a shell command) every 5s until it succeeds or `$1` seconds pass.
wait_for() {
	local timeout="$1" check="$2" waited=0
	until eval "$check" >/dev/null 2>&1; do
		if [ "$waited" -ge "$timeout" ]; then
			log "timed out after ${timeout}s: $check"
			return 1
		fi
		sleep 5
		waited=$((waited + 5))
	done
}

# Bounded retry for external registry calls (transient 504 / EOF).
retry() {
	local tries="$1" n=1
	shift
	until "$@"; do
		if [ "$n" -ge "$tries" ]; then
			log "failed after $n attempts: $*"
			return 1
		fi
		log "attempt $n/$tries failed, retrying in 10 s: $*"
		n=$((n + 1))
		sleep 10
	done
}

# Builds the 10 images of the checkout `$1` as ghcr.io/trading-model/<image>:$2.
build_images() {
	local root="$1" tag="$2" svc services="$SERVICES${3:+ $3}"
	# N-1 may predate a service: its image is a stand-in built from this checkout.
	local have="" missing=""
	# list first: `| grep -q` exits early and SIGPIPEs compose under pipefail
	local listed; listed=$(docker compose -f "$root/docker-compose.yml" config --services)
	for svc in $services; do
		if grep -qx "$svc" <<<"$listed"; then have="$have $svc"; else missing="$missing $svc"; fi
	done
	# shellcheck disable=SC2086
	local f="-f $root/docker-compose.yml"
	[ ! -f "$root/docker-compose.build.yml" ] || f="$f -f $root/docker-compose.build.yml"
	export IMAGE_TAG="$tag"
	retry 3 docker compose $f build $have spire-bootstrap
	# shellcheck disable=SC2086
	# Not built by its compose file: its own Dockerfile if it has one (N-1 probes may need what N dropped, e.g. curl), else this checkout's.
	for svc in $missing; do
		if [ -f "$root/services/$svc/Dockerfile" ]; then
			retry 3 docker build -q -t "ghcr.io/trading-model/$svc:$tag" -f "$root/services/$svc/Dockerfile" "$root"
		else
			retry 3 docker compose -f "$ROOT/docker-compose.yml" -f "$ROOT/docker-compose.build.yml" build "$svc"
		fi
	done
	retry 3 docker build -q -t "ghcr.io/trading-model/backup-tools:$tag" "$root/deploy/backup"
	# N-1 may predate the image: its digest entry is a stand-in built from this checkout.
	local mroot="$root"
	[ -f "$root/deploy/migrate/Dockerfile" ] || mroot="$ROOT"
	retry 3 docker build -q -t "ghcr.io/trading-model/db-migrate:$tag" -f "$mroot/deploy/migrate/Dockerfile" "$mroot"
	# N-1 (no `image:` in compose) builds as <project>-<svc>; N builds straight to ghcr.io/trading-model/<svc>:$tag.
	# The source name is dropped once tagged: left over, it would overwrite the direct build of the next release.
	tag_built() { ! docker image inspect "$1" >/dev/null 2>&1 || { docker tag "$1" "$2" && docker rmi "$1" >/dev/null; }; }
	tag_built "${COMPOSE_PROJECT_NAME}-spire-bootstrap" "ghcr.io/trading-model/spire-tools:$tag"
	for svc in $services; do
		tag_built "${COMPOSE_PROJECT_NAME}-${svc}" "ghcr.io/trading-model/${svc}:$tag"
	done
}

# N-1 config gets one extra key: every hashed ConfigMap then differs from N's, so the
# rollback check proves the configuration came back too.
previous_checkout() {
	git -C "$ROOT" worktree remove --force "$PREVIOUS" >/dev/null 2>&1 || rm -rf "$PREVIOUS"
	mkdir -p "$WORK"
	git -C "$ROOT" worktree add --detach "$PREVIOUS" "$PREVIOUS_REF" >/dev/null
	local file
	for file in "$PREVIOUS"/deploy/k8s/config/*.properties; do
		printf '\nKIND_RELEASE_MARKER=previous\n' >>"$file"
	done
	log "release N-1: $PREVIOUS_REF = $(git -C "$PREVIOUS" log -1 --format='%h %s')"
	summary "Release N-1: $PREVIOUS_REF = $(git -C "$PREVIOUS" rev-parse HEAD)"
}

# "<image> <digest>" of tag `$1` in the node. `kind load` imports tags only: the digest
# reference is added for pods pinned by digest.
node_digests() {
	local node="${CLUSTER}-control-plane" img ref digest n
	for img in $IMAGES${2:+ $2}; do
		ref="ghcr.io/trading-model/$img"
		digest="$(docker exec "$node" ctr -n k8s.io images ls "name==$ref:$1" | awk 'NR == 2 {print $3}')"
		[ -n "$digest" ] || {
			log "$ref:$1 is not in the kind node"
			return 1
		}
		for n in $("$KIND" get nodes --name "$CLUSTER"); do # every node: a pod may land on a worker (KIND_NODES=3)
			docker exec "$n" ctr -n k8s.io images tag --force "$ref:$1" "$ref@$digest" >/dev/null
		done
		echo "$img $digest"
	done
}

# Pulls N-1 images by digest, signature verified as in deploy.yml. An image the tag predates
# (decided on its checkout, never on a registry error) gets an unsigned stand-in.
pull_previous_images() {
	local img ref digest repo="${GITHUB_REPOSITORY:-docteur-turboss/trading-model}" missing=""
	local released=" $(sed -n 's/^ *- \(.*\)\.yaml$/\1/p' "$PREVIOUS/deploy/k8s/services/kustomization.yaml" | tr '\n' ' ') spire-tools backup-tools "
	[ ! -f "$PREVIOUS/deploy/migrate/Dockerfile" ] || released="${released}db-migrate "
	for img in $IMAGES; do
		[[ "$released" == *" $img "* ]] || {
			missing="$missing $img"
			continue
		}
		ref="$KIND_PREVIOUS_REGISTRY/$img"
		digest="$(docker buildx imagetools inspect "$ref:${PREVIOUS_REF#v}" --format '{{.Manifest.Digest}}')"
		cosign verify "$ref@$digest" --certificate-oidc-issuer https://token.actions.githubusercontent.com \
			--certificate-identity-regexp "^https://github\.com/${repo}/\.github/workflows/release\.yml@refs/tags/v" >/dev/null || {
			log "$ref@$digest: no valid release.yml signature"
			return 1
		}
		retry 3 docker pull -q "$ref@$digest" >/dev/null
		docker tag "$ref@$digest" "ghcr.io/trading-model/$img:previous"
	done
	[ -n "$missing" ] || return 0
	log "not in $PREVIOUS_REF, unsigned stand-in built from this checkout:$missing"
	if [[ "$missing" == *" db-migrate"* ]]; then
		retry 3 docker build -q -t ghcr.io/trading-model/db-migrate:previous -f "$ROOT/deploy/migrate/Dockerfile" "$ROOT"
		missing="${missing/ db-migrate/}"
	fi
	export IMAGE_TAG=previous
	# shellcheck disable=SC2086
	[ -z "$missing" ] || retry 3 docker compose -f "$ROOT/docker-compose.yml" -f "$ROOT/docker-compose.build.yml" build $missing
}

release_images() {
	local img
	for img in $IMAGES; do echo "ghcr.io/trading-model/$img:latest ghcr.io/trading-model/$img:previous"; done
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
	# shellcheck disable=SC2086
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
		# KIND_NODES=3: the group that proves the production topology (tests/k8s/kind-three-nodes.yaml, #2657).
		local config=()
		[ "${KIND_NODES:-1}" != 3 ] || { config=(--config "$ROOT/tests/k8s/kind-three-nodes.yaml"); mkdir -p /tmp/kind-rwx; }
		retry 3 bash -c '"$0" delete cluster --name "$1" >/dev/null 2>&1; "$0" create cluster --name "$1" --wait 180s "${@:2}"' "$KIND" "$CLUSTER" "${config[@]}"
	fi
	# Prerequisite of mysql-tls.yaml (ADR-0060), as on a real cluster (deploy/staging-local/bootstrap.sh).
	kubectl config use-context "kind-${CLUSTER}" >/dev/null
	retry 3 kubectl apply -f "https://github.com/cert-manager/cert-manager/releases/download/${CERT_MANAGER}/cert-manager.yaml"
	kubectl -n cert-manager rollout status deployment/cert-manager-webhook --timeout=300s
}

# After `identities`: deploy-app / deploy-cluster as deploy.yml (ADR-0041); before, kind admin.
use_kube() {
	if [ -f "$WORK/app.kubeconfig" ]; then
		export KUBECONFIG="$WORK/app.kubeconfig" CLUSTER_KUBECONFIG="$WORK/cluster.kubeconfig"
	else
		kubectl config use-context "kind-${CLUSTER}" >/dev/null
	fi
}

# Created by the admin after the N-1 deploy, as in production; ADR-0041 rights checked.
identities() {
	log "creating the deploy-app and deploy-cluster identities (admin)"
	(cd "$ROOT" && kubectl config use-context "kind-${CLUSTER}" >/dev/null &&
		bash scripts/deploy-identity.sh app --namespace "$NS" >"$WORK/app.kubeconfig" &&
		bash scripts/deploy-identity.sh cluster --namespace "$NS" --environment staging >"$WORK/cluster.kubeconfig") || return 1
	local out as_cluster="kubectl --kubeconfig $WORK/cluster.kubeconfig" as_app="kubectl --kubeconfig $WORK/app.kubeconfig"
	if out="$($as_cluster create clusterrolebinding x --clusterrole=spire-agent --serviceaccount="$NS:deploy-cluster" 2>&1)" ||
		! grep -qi forbidden <<<"$out"; then
		log "deploy-cluster could bind itself to spire-agent (or failed other than Forbidden): $out"
		return 1
	fi
	# stderr dropped: kubectl warns that nodes/proxy is not namespace scoped, which is not the answer
	[ "$($as_cluster auth can-i get nodes/proxy 2>/dev/null || true)" = no ] || {
		log "deploy-cluster can get nodes/proxy"
		return 1
	}
	[ "$($as_app auth can-i get secrets -n kube-system 2>/dev/null || true)" = no ] || {
		log "deploy-app can read Secrets of kube-system"
		return 1
	}
	if out="$($as_cluster label namespace "$NS" pod-security.kubernetes.io/enforce=privileged --overwrite 2>&1)" || ! grep -qi forbidden <<<"$out"; then
		log "deploy-cluster could relabel the application namespace (or failed other than Forbidden): $out"
		return 1
	fi
	if out="$($as_cluster -n trading-model-node create -f - 2>&1 <<<'{"apiVersion":"apps/v1","kind":"DaemonSet","metadata":{"name":"rogue"},"spec":{"selector":{"matchLabels":{"a":"b"}},"template":{"metadata":{"labels":{"a":"b"}},"spec":{"containers":[{"name":"c","image":"busybox"}]}}}}')" || ! grep -qi forbidden <<<"$out"; then
		log "deploy-cluster could create a DaemonSet in trading-model-node (or failed other than Forbidden): $out"
		return 1
	fi
	log "  deploy-cluster: self-bind, namespace relabel and DaemonSet create Forbidden, no nodes/proxy; deploy-app: no Secret in kube-system"
}

# deploy-release.sh (the release steps of deploy.yml) against the kind cluster.
release_script() {
	(cd "$ROOT" && use_kube &&
		bash deploy/k8s/scripts/deploy-release.sh "$@")
}

# Migrations of checkout `$1`. For N, the ci-render.mjs Secret stands in for the SealedSecret:
# new keys applied before the Jobs (issue #698).
migrations() {
	local sealed=""
	if [ "$1" = "$ROOT" ]; then
		sealed="$WORK/secret.yaml"
		node "$ROOT/tests/k8s/ci-render.mjs" --secret >"$sealed" || return 1
	fi
	(cd "$1" && use_kube &&
		SEALED_SECRETS_FILE="$sealed" SEED_MIGRATE_PASSWORD=true bash deploy/k8s/scripts/run-migrations.sh "$NS" ${2:+"$2"})
}

# Overlay of checkout $1 pinned to digests $2, adapted to kind, into file $3. Each stage writes
# a file: a node crash broke the shared pipe (runs 43321359421, 43328471185).
render_kind() {
	release_script render "$1/deploy/k8s/overlays/${KIND_OVERLAY:-staging}" ghcr.io/trading-model "$2" >"$3.raw" || return 1
	local scopes="read+risk:admin+risk:rearm"
	[ "$1" = "$ROOT" ] || scopes="read"
	CI_RENDER_SCOPES="$scopes" node "$ROOT/tests/k8s/ci-render.mjs" <"$3.raw" >"$3" || return 1
	rm -f "$3.raw"
}

apply_release() {
	local rendered file
	file="$(mktemp "$WORK/rendered.XXXXXX")"
	render_kind "$1" "$2" "$file" || return 1
	rendered="$(cat "$file")"
	rm -f "$file"
	[ "$1" != "$PREVIOUS" ] || rendered="$(sed -E -e '/^  (MYSQL|REDIS)_EXPORTER_PASSWORD: /d' \
		-e 's/key: (MYSQL|REDIS)_EXPORTER_PASSWORD$/key: \1_EXPORTER_PASSWORD_BEFORE_ADR_0056/' <<<"$rendered")"
	if [ ! -f "$WORK/app.kubeconfig" ]; then
		echo "$rendered" | $K apply -f -
		return
	fi
	# As deploy.yml: cluster-scope documents with deploy-cluster, the rest with deploy-app.
	echo "$rendered" | bash "$ROOT/scripts/split-cluster-scope.sh" cluster |
		kubectl --kubeconfig "$WORK/cluster.kubeconfig" apply -f - || return 1
	# "Apply SPIFFE node components": the node agents of this checkout
	# (node-exporter is new in it, ADR-0056), with deploy-cluster.
	$K kustomize "$1/deploy/k8s/overlays/staging/node-agents" |
		kubectl --kubeconfig "$WORK/cluster.kubeconfig" apply -f - || return 1
	echo "$rendered" | bash "$ROOT/scripts/split-cluster-scope.sh" app >"$WORK/app.yaml"
	# As deploy.yml, whose rollback takes this verb from the workflow's own revision ($ROOT).
	KUBECONFIG="$WORK/app.kubeconfig" bash "$ROOT/deploy/k8s/scripts/deploy-release.sh" apply-overlay "$NS" <"$WORK/app.yaml"
}

# Release #924 never creates the MongoDB root user on an empty cluster (run 43364583932): done
# here, no-op for any other N-1. Remove once no N-1 carries the bug.
previous_mongo_root() {
	local label
	grep -q 'system.users.countDocuments' "$PREVIOUS/deploy/k8s/infra/mongodb.yaml" || return 0
	log "release N-1 cannot create the MongoDB root user (#924): created by the harness"
	for label in mongodb mongodb-audit; do
		wait_for 300 "mongo_primary $label"
		$K -n "$NS" exec "$(mongo_primary "$label")" -- sh -c 'mongosh --quiet --tls --tlsCAFile /keyfile/ca.crt --eval "
			try {
				db.getSiblingDB(\"admin\").createUser({ user: \"root\", pwd: process.env.MONGO_ROOT_PASSWORD, roles: [{ role: \"root\", db: \"admin\" }] });
			} catch (e) {
				if (e.codeName !== \"Unauthorized\") throw e;
			}"'
	done
	$K -n "$NS" delete job mongo-audit-users mongo-dlq-users --ignore-not-found
	apply_release "$PREVIOUS" "$WORK/digests-previous"
}

# v3.4.0 / v3.4.1 (#2320): mongodb-bootstrap mounts no volume, the replica set is never
# initiated. Done here. Remove once no N-1 carries the bug.
previous_mongo_rs() {
	local m="mongosh --quiet --tls --tlsCAFile /keyfile/ca.crt"
	[ -z "$($K -n "$NS" get sts mongo-audit -o jsonpath='{.spec.template.spec.containers[?(@.name=="mongodb-bootstrap")].volumeMounts}')" ] || return 0
	wait_for 300 "$K -n $NS exec mongo-audit-0 -c mongodb -- $m --eval 'db.hello().ok'"
	if [ -z "$($K -n "$NS" exec mongo-audit-0 -c mongodb -- $m --eval 'print(db.hello().setName || "")')" ]; then
		log "release N-1 cannot initiate the mongo-audit replica set (#2320): initiated by the harness"
		$K -n "$NS" exec mongo-audit-0 -c mongodb -- $m --eval \
			'rs.initiate({ _id: "rs0-audit", members: [{ _id: 0, host: "mongo-audit-0.mongo-audit-headless:27017" }] })'
	fi
	wait_for 300 "mongo_primary mongodb-audit"
	$K -n "$NS" exec mongo-audit-0 -c mongodb -- sh -c "$m --eval '
		try {
			db.getSiblingDB(\"admin\").createUser({ user: \"root\", pwd: process.env.MONGO_ROOT_PASSWORD, roles: [{ role: \"root\", db: \"admin\" }] });
		} catch (e) {
			if (e.codeName !== \"Unauthorized\") throw e;
		}'"
	[ "$($K -n "$NS" get job mongo-audit-users -o jsonpath='{.status.succeeded}' 2>/dev/null)" != 1 ] || return 0
	$K -n "$NS" delete job mongo-audit-users --ignore-not-found
	apply_release "$PREVIOUS" "$WORK/digests-previous"
	$K -n "$NS" wait --for=condition=complete job/mongo-audit-users --timeout=300s
}

wait_node_agents() {
	local workload
	for workload in $($K -n trading-model-node get daemonset -o name); do
		$K -n trading-model-node rollout status "$workload" --timeout=300s
	done
}

# First deploy of release N-1, as deploy.yml on an empty cluster.
deploy() {
	log "release N-1: node agents (SPIRE agent, SPIFFE CSI driver, promtail)"
	$K kustomize "$PREVIOUS/deploy/k8s/overlays/staging/node-agents" | $K apply -f -
	# CSI driver registered first, or audit-logger passes its progress deadline (run 43331271388);
	# spire-agent needs the overlay's spire-server, not waited for here.
	$K -n trading-model-node rollout status daemonset/spiffe-csi-driver --timeout=300s
	# hostPath dirs are root:root and fsGroup skips hostPath: the trainer (uid 10001) must write (#1246).
	docker exec "${CLUSTER}-control-plane" install -d -o 10001 -g 10001 /var/local/kind-rwx/trainer-checkpoints
	$K apply -f "$ROOT/tests/k8s/kind-fixtures.yaml"
	# Receivers before Alertmanager, or AlertmanagerNotificationsFailing fires.
	alert_credentials
	log "release N-1: staging overlay, images pinned by digest"
	apply_release "$PREVIOUS" "$WORK/digests-previous"
	# A missing CA fails here, not 10 min later (run 43331271388). Ingress (ACME) certificates
	# need internet: left out. None before TLS (v3.1.0-rc.1).
	local certs
	# None before TLS (v3.1.0-rc.1, KIND_OVERLAY=staging-local).
	certs="$($K -n "$NS" get certificate -o name | grep -vE '/(api|grafana)-trading-model-tls$' || true)"
	[ -z "$certs" ] || $K -n "$NS" wait --for=condition=Ready $certs --timeout=300s
	previous_mongo_root
	previous_mongo_rs
	$K -n "$NS" create configmap binance-stub \
		--from-file=server.mjs="$ROOT/tests/e2e/binance-stub/server.mjs" \
		--dry-run=client -o yaml | $K apply -f -
	$K -n "$NS" apply -f "$ROOT/tests/k8s/binance-stub.yaml"
	log "waiting for MySQL, then applying the migrations of release N-1"
	# 600 s/300 s: margins over run 42498902230 (cold N-1 deploy 4 m 25 s) for slower runners.
	$K -n "$NS" rollout status statefulset/mysql --timeout=600s
	migrations "$PREVIOUS"
	log "waiting for every workload"
	for workload in $($K -n "$NS" get deployment,statefulset -o name); do
		$K -n "$NS" rollout status "$workload" --timeout=600s
	done
	wait_node_agents
}

# Applied migrations: "<id> <checksum>" per line.
applied_migrations() {
	mysql_root "SELECT id, checksum FROM financial_scraper._migrations ORDER BY id"
}

# Pod template of every Deployment (images, hashed ConfigMaps), one JSON line each.
templates() {
	local dep
	for dep in $(release_script deployments); do
		echo "$dep $($K -n "$NS" get deployment "$dep" -o json | jq -cS .spec.template)"
	done
}

# One release attempt in the order of deploy.yml: migrations, revisions
# recorded, replicas released, overlay of this checkout pinned to the digests
# of `$1`, rollout (base timeout `$2`, default 180s), smoke test.
release() {
	migrations "$ROOT" || return 1
	release_script record "$NS" "$WORK/revisions" || return 1
	release_script release-replicas "$NS" || return 1
	apply_release "$ROOT" "$1" || return 1
	release_script wait "$NS" "${2:-180s}" || return 1
	release_script redis-last "$NS" <"$WORK/app.yaml" || return 1
	# Binds the users to their client certificates once mysql-0 serves the cert-manager certificate.
	migrations "$ROOT" user-only || return 1
	deploy_script smoke-test || return 1
	release_script forget "$NS"
}

# shellcheck source=tests/k8s/probe-availability.sh
. "$(dirname "${BASH_SOURCE[0]}")/probe-availability.sh"

# Upgrade to N under the probe (edge-proxy → trader-trainer Lease handover ADR-0067, and
# financial-scraper): fails above PROBE_MAX_FAILURES (0) or on a missing BTCUSDT 1m candle.
release_under_probe() {
	local rc=0
	rm -rf "$WORK/probe-logs"
	mkdir -p "$WORK/probe-logs"
	_release_under_probe || rc=$?
	[ "$rc" = 0 ] || probe_failure_report
	return "$rc"
}

# Logs followed from before `release`: the rollout deletes the N-1 pods and their logs.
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
	local stop="$WORK/probe.stop" out="$WORK/probe.count" max="${PROBE_MAX_FAILURES:-0}" pid gap_pid start rc=0 began svc pod
	local requests failures row candles gap need
	# Issue #2529, accepted cut (owner, 2026-11-30): when Redis goes optional (N-1) → required (N),
	# N-1 pods lose Redis and leave the endpoints before N is ready; a few 503 allowed, this crossing only.
	if [ -z "${PROBE_MAX_FAILURES:-}" ] && grep -A1 'name: REDIS_TLS_MODE' "$PREVIOUS/deploy/k8s/infra/redis.yaml" 2>/dev/null | grep -q 'value: optional' &&
		grep -A1 'name: REDIS_TLS_MODE' "$ROOT/deploy/k8s/infra/redis.yaml" | grep -q 'value: required'; then
		max=5
	fi
	rm -f "$stop" "$out" "$out.err"
	echo "0 0" >"$out"
	probe_wait_ready || return 1
	# After the wait: the candle window below must not include it.
	began=$SECONDS
	for svc in api-gateway financial-scraper; do
		for pod in $($K -n "$NS" get pods -l "app.kubernetes.io/component=$svc" -o name); do
			$K -n "$NS" logs -f "$pod" --all-containers --prefix >"$WORK/probe-logs/${pod#pod/}.log" 2>&1 &
		done
	done
	probe_availability "$stop" "$out" 2> >(tee "$out.err" >&2) &
	pid=$!
	# A failure under errexit must not leave the probe or log followers running.
	# shellcheck disable=SC2064
	trap "touch '$stop'; kill $pid \$(jobs -p) 2>/dev/null || true; trap - RETURN" RETURN
	start="$(mysql_root "SELECT UTC_TIMESTAMP(3)" | tr -d '\r')"
	[ -n "$start" ] || {
		log "could not read the window start from MySQL"
		return 1
	}
	# Recreate pause (issue #2849): seconds (2 s steps) risk-execution has no ready pod.
	(
		down=0
		while [ ! -e "$stop" ]; do
			[ "$($K -n "$NS" get deployment risk-execution -o jsonpath='{.status.readyReplicas}' 2>/dev/null)" -ge 1 ] 2>/dev/null || down=$((down + 2))
			sleep 2
		done
		echo "$down" >"$WORK/risk-down"
	) &
	gap_pid=$!
	release "$WORK/digests-current" || rc=$?
	touch "$stop"
	wait "$pid" || true
	wait "$gap_pid" || true
	log "  risk-execution had no ready pod for about $(cat "$WORK/risk-down" 2>/dev/null || echo '?') s during the upgrade (Recreate)"
	read -r requests failures <"$out"
	log "  availability during the upgrade: $requests requests, $failures failed (threshold $max)"
	summary "Availability probe during the upgrade to N (edge-proxy, $PROBE_ROUTES): $requests requests, $failures failed (threshold $max)"
	[ "$rc" = 0 ] || return "$rc"
	[ "$requests" -gt 0 ] || {
		log "the availability probe sent no request"
		return 1
	}
	[ "$failures" -le "$max" ] || {
		# 000 is a timeout or refused connection (a route without ready pod); 4xx/5xx come from the route itself.
		log "the upgrade dropped $failures request(s) (threshold $max); status codes: $(sed -n 's/^probe: .* answered //p' "$out.err" | sort | uniq -c | tr -s ' 
' ' ')"
		return 1
	}
	# shortcut: sees candle open times only (collector backfills: a healed scrape is not seen),
	# measure created_at if it matters. Need floor(window/60)-1, at least 1; wait 90 s for a
	# replaced collector that missed :00 (run 42528580742).
	need=$(((SECONDS - began) / 60 - 1))
	[ "$need" -ge 1 ] || need=1
	local deadline=$((SECONDS + 90))
	while :; do
		row="$(mysql_root "SELECT COUNT(CASE WHEN timestamp >= '$start' THEN 1 END), COALESCE(MAX(TIMESTAMPDIFF(SECOND, prev, timestamp)), 0) FROM (SELECT timestamp, LAG(timestamp) OVER (ORDER BY timestamp) AS prev FROM financial_scraper.market_candles WHERE symbol='BTCUSDT' AND interval_value='1m' AND timestamp >= '$start' - INTERVAL 2 MINUTE) c" | tr -d '\r')"
		read -r candles gap <<<"$row"
		[[ "$candles" =~ ^[0-9]+$ && "$gap" =~ ^[0-9]+$ ]] || {
			log "candle check failed: MySQL answered '$row'"
			return 1
		}
		{ [ "$candles" -lt "$need" ] && [ "$SECONDS" -lt "$deadline" ]; } || break
		sleep 5
	done
	log "  BTCUSDT 1m candles during the upgrade: $candles (need $need), largest gap ${gap}s"
	[ "$candles" -ge "$need" ] || {
		log "too few market candles during the upgrade: $candles < $need"
		return 1
	}
	[ "$gap" -le 60 ] || {
		log "a market candle was missed during the upgrade (gap ${gap}s > 60 s)"
		return 1
	}
}

# Upgrade N-1 → N as deploy.yml (#413): forced failure + rollback (N-1 templates, N-1
# migrations kept, ADR-0040: no `down`), migrate-down 1 and up, then N with smoke test.
upgrade() {
	local started=$SECONDS before_templates before_migrations
	# Admin step: ClusterRoles and bindings come from the admin; the identities only deploy.
	identities || return 1
	before_templates="$(templates)"
	before_migrations="$(applied_migrations)"
	[ -n "$before_migrations" ] || {
		log "release N-1 applied no migration"
		return 1
	}
	[ "$(exporter_users)" = 0 ] || {
		log "release N-1 already has the MySQL exporter user: the upgrade would not prove issue #698"
		return 1
	}
	# deploy.yml preflight (#805): server-side dry-run with both identities, changes nothing.
	log "preflight: dry-run of release N with the deploy identities (deploy-release.sh dry-run)"
	render_kind "$ROOT" "$WORK/digests-current" "$WORK/preflight.yaml" || return 1
	release_script dry-run "$NS" "$ROOT/deploy/k8s/overlays/staging/node-agents" <"$WORK/preflight.yaml" || {
		log "the preflight dry-run of release N failed"
		return 1
	}
	[ "$(templates)" = "$before_templates" ] || {
		log "the preflight dry-run changed a Deployment"
		return 1
	}
	log "upgrade N-1 → N with a forced failure: api-gateway pinned to a digest that does not exist"
	sed 's/^api-gateway .*/api-gateway sha256:0000000000000000000000000000000000000000000000000000000000000000/' \
		"$WORK/digests-current" >"$WORK/digests-broken"
	# Short timeout: this rollout never completes (#486). Its ::error:: is expected: demoted.
	if release "$WORK/digests-broken" 30s 2>&1 | sed -u 's/^::error::/expected failure: /'; then
		log "an upgrade whose api-gateway image does not exist passed"
		return 1
	fi
	# A re-run of deploy.yml records again before its own rollback: it must find N-1, not N (issue #1192).
	release_script record "$NS" "$WORK/revisions-rerun" >/dev/null
	cmp -s "$WORK/revisions" "$WORK/revisions-rerun" || {
		log "a re-run after the failed upgrade records other revisions than N-1"
		diff "$WORK/revisions" "$WORK/revisions-rerun" || true
		return 1
	}
	log "  the upgrade failed: rollback on failure (deploy-release.sh rollback)"
	# rollback waits for every restored resource; a Deployment new in N is deleted, so no global wait
	release_script rollback "$NS" "$WORK/revisions"
	[ -z "$($K -n "$NS" get configmap deploy-revisions --ignore-not-found -o name)" ] || {
		log "configmap/deploy-revisions left after a successful rollback: the next deploy would roll back to N-1"
		return 1
	}
	# db-migrate-user ran before the overlay: the exporter user exists only if the new Secret
	# keys were applied before the Job (#698). MySQL is not rolled back.
	$K -n "$NS" rollout status statefulset/mysql --timeout=600s
	[ "$(exporter_users)" = 1 ] || {
		log "no MySQL exporter user after the first upgrade attempt: run-migrations.sh did not apply the new Secret keys before db-migrate-user"
		return 1
	}
	log "  MySQL exporter user created before the overlay restarted MySQL"
	local dep template expected
	while read -r dep template; do
		expected="$(echo "$before_templates" | sed -n "s/^$dep //p")"
		[ -n "$expected" ] || continue # new in release N: deleted by the rollback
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
		grep -qx "$name $digest" "$WORK/digests-previous" || {
			log "image $image is not the N-1 digest of $name"
			return 1
		}
	done
	# ConfigMaps still exist and at least one carries the N-1 marker.
	local config marked=0
	for config in $(templates | cut -d' ' -f2- | jq -r '.. | objects | (.configMapRef, .configMap) | objects | .name' | sort -u); do
		$K -n "$NS" get configmap "$config" >/dev/null || {
			log "ConfigMap $config of release N-1 is gone"
			return 1
		}
		[ "$($K -n "$NS" get configmap "$config" -o jsonpath='{.data.KIND_RELEASE_MARKER}')" != previous ] ||
			marked=$((marked + 1))
	done
	[ "$marked" -gt 0 ] || {
		log "no ConfigMap the Deployments read carries the N-1 marker: the configuration is not N-1's"
		return 1
	}
	local missing
	missing="$(comm -23 <(echo "$before_migrations" | sort) <(applied_migrations | sort))"
	[ -z "$missing" ] || {
		log "migrations of release N-1 no longer applied after the rollback: $missing"
		return 1
	}
	SMOKE_SKIP="model-evaluator risk-execution decision-consumer" deploy_script smoke-test # new in N: deleted by the rollback
	log "  rollback: every Deployment back on its N-1 pod template (image digests, $marked N-1 ConfigMaps), N-1 migrations applied"
	log "migrate-down 1, then the migrations again"
	local applied last
	applied="$(applied_migrations)"
	last="$(echo "$applied" | tail -1 | cut -f1)"
	MIGRATE_IMAGE=ghcr.io/trading-model/db-migrate:latest deploy_script migrate-down 1
	[ "$(applied_migrations)" = "$(echo "$applied" | sed '$d')" ] || {
		log "migrate-down 1 did not undo exactly $last: $(applied_migrations | cut -f1 | tr '\n' ' ')"
		return 1
	}
	migrations "$ROOT"
	[ "$(applied_migrations)" = "$applied" ] || {
		log "the migrations after migrate-down 1 differ from before: $(applied_migrations | cut -f1 | tr '\n' ' ')"
		return 1
	}
	log "  $last rolled back and applied again, same checksums"
	# #2377: migration 012 (market_trades.id widening) runs in the probed window on 3 M rows.
	log "market_trades: id back to INT, 3 M rows, 012 pending again for the upgrade under probe"
	local chunk widen="012_widen_market_trades_id_online"
	mysql_root "DELETE FROM financial_scraper._migrations WHERE id = '$widen'; ALTER TABLE financial_scraper.market_trades MODIFY COLUMN id INT NOT NULL AUTO_INCREMENT" || return 1
	for chunk in 0 1 2 3 4 5; do
		mysql_root "INSERT /*+ SET_VAR(cte_max_recursion_depth = 500000) */ INTO financial_scraper.market_trades (symbol, market, source, trade_id, price, quantity, side, timestamp) WITH RECURSIVE n (i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 500000) SELECT 'FILLUSDT', 'crypto', 'binance', $chunk * 500000 + i, 1, 1, 'buy', UTC_TIMESTAMP(3) - INTERVAL 1 DAY FROM n" || return 1
	done
	# staging-local (#2882): redis-0 held by `partition: 1`; redis-last must update it through
	# Sentinel failovers without losing a journal entry.
	$K -n "$NS" patch statefulset redis -p '{"spec":{"updateStrategy":{"rollingUpdate":{"partition":1}}}}'
	local journal_before journal_after
	journal_before="$(journal_len)" || return 1
	log "upgrade N-1 → N, availability probed through edge-proxy"
	verify_collection_gap "upgrade N-1 → N" release_under_probe || {
		log "the upgrade to release N failed, dropped requests, or stopped the market data 30 s or more"
		return 1
	}
	[ "$($K -n "$NS" get pod redis-0 -o jsonpath='{.metadata.labels.controller-revision-hash}')" = \
		"$($K -n "$NS" get statefulset redis -o jsonpath='{.status.updateRevision}')" ] &&
		journal_after="$(journal_len)" && [ "$journal_after" -ge "$journal_before" ] &&
		wait_for 300 '[ "$(risk_outbox_len)" = 0 ]' || {
		log "partitioned redis-0 not on the template of N, journal entries lost (${journal_after:-?} after $journal_before) or risk-execution outbox not drained"
		return 1
	}
	log "  partitioned redis-0 on the template of N, journal $journal_before entries before, $journal_after after, risk-execution outbox empty"
	local widened
	widened="$(mysql_root "SELECT CONCAT(COLUMN_TYPE, ' ', (SELECT COUNT(*) FROM financial_scraper.market_trades WHERE symbol = 'FILLUSDT'), ' ', (SELECT COUNT(*) FROM financial_scraper._migrations WHERE id = '$widen')) FROM information_schema.columns WHERE table_schema = 'financial_scraper' AND table_name = 'market_trades' AND column_name = 'id'" | tr -d '\r')"
	[ "$widened" = "bigint unsigned 3000000 1" ] || {
		log "market_trades after $widen under the probe: '$widened', expected 'bigint unsigned 3000000 1'"
		return 1
	}
	# #2057 (ADR-0088): db-index-build reaches MySQL (NetworkPolicy); deploy does not wait for it.
	log "db-index-build: idx_*_symbol_ts built, idx_*_symbol dropped"
	wait_for 600 '[ "$(symbol_ts_indexes)" = "2 0" ]' || {
		$K -n "$NS" logs job/db-index-build --tail=30 || true
		log "db-index-build left '$(symbol_ts_indexes)' (built, old) instead of '2 0'"
		return 1
	}
	log "collector handover on release N: rolling restart, the Lease goes to the new pod (ADR-0057)"
	verify_collection_gap "restart N → N" collector_handover || return 1
	# The restore drill dumps market_trades: back to the collector's rows only.
	mysql_root "DELETE FROM financial_scraper.market_trades WHERE symbol = 'FILLUSDT'" || return 1
	# Exporters up, or verify-release rolls back on MySQLDown / RedisDown (#698); mongodb_up = 1
	# proves the `exporter` user on every member (ADR-0067).
	log "exporters up after the upgrade: min(mysql_up) = min(redis_up) = min(mongodb_up) = 1, no MySQLDown / RedisDown / MongoDBDown"
	wait_for 180 '[ "$(prometheus_value "min(mysql_up)")" = 1 ] && [ "$(prometheus_value "min(redis_up)")" = 1 ] &&
		[ "$(prometheus_value "min(mongodb_up)")" = 1 ] &&
		[ -z "$(prometheus_value "ALERTS{alertname=~\"MySQLDown|RedisDown|MongoDBDown\"}")" ]' || {
		log "  min(mysql_up)=$(prometheus_value 'min(mysql_up)') min(redis_up)=$(prometheus_value 'min(redis_up)') min(mongodb_up)=$(prometheus_value 'min(mongodb_up)')"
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

# deploy.yml rollback=true (#3021): schema guard refuses an unknown schema, then (after
# migrate-down, as the runbook) N-1 applied whole, no migration. Ends back on N. wait,
# smoke-test, forget come from N-1's checkout (#3070); its smoke-test bounded to 5 min.
full_rollback() {
	local drift unknown migrations_before out
	log "full rollback N → N-1 (deploy.yml rollback=true)"
	mysql_root "INSERT INTO financial_scraper._migrations (id, name, checksum) VALUES ('999_unknown_to_n1', 'x', 'x')" || return 1
	if release_script schema-check "$NS" "$PREVIOUS/scripts/migrations" 2>/dev/null; then
		log "schema-check accepted a live schema newer than N-1"
		return 1
	fi
	mysql_root "DELETE FROM financial_scraper._migrations WHERE id = '999_unknown_to_n1'" || return 1
	unknown="$(comm -23 <(applied_migrations | cut -f1 | sort) <(ls "$PREVIOUS/scripts/migrations" | sed -n 's/\.up\.sql$//p' | sort) | wc -l)"
	[ "$unknown" = 0 ] || MIGRATE_IMAGE=ghcr.io/trading-model/db-migrate:latest deploy_script migrate-down "$unknown"
	release_script schema-check "$NS" "$PREVIOUS/scripts/migrations" || return 1
	migrations_before="$(applied_migrations)"
	out="$WORK/full-rollback.log"
	{
		release_script record "$NS" "$WORK/revisions" &&
			release_script release-replicas "$NS" &&
			apply_release "$PREVIOUS" "$WORK/digests-previous" &&
			release_script prune-network-policies "$NS" <"$WORK/app.yaml" &&
			(cd "$PREVIOUS" && use_kube && bash deploy/k8s/scripts/deploy-release.sh wait "$NS") &&
			release_script redis-last "$NS" <"$WORK/app.yaml" &&
			(cd "$PREVIOUS" && use_kube && K8S_NAMESPACE="$NS" SMOKE_SKIP="model-evaluator risk-execution decision-consumer" timeout 300 bash deploy/k8s/scripts/deploy-k8s.sh smoke-test ||
				{ [ $? != 124 ] || log "N-1 smoke test still running after 300 s: stopped"; false; }) &&
			(cd "$PREVIOUS" && use_kube && bash deploy/k8s/scripts/deploy-release.sh forget "$NS")
	} 2>&1 | tee "$out"
	[ "${PIPESTATUS[0]}" = 0 ] || return 1
	! grep -qi 'db-migrate\|migrations applied' "$out" && [ "$(applied_migrations)" = "$migrations_before" ] || {
		log "the full rollback ran a migration"
		return 1
	}
	# $WORK/app.yaml is N-1's render: any NetworkPolicy or CronJob still differing from it stayed on N.
	drift="$($K diff -f "$WORK/app.yaml" 2>/dev/null | grep -E '^diff .*(NetworkPolicy|CronJob).' || true)"
	[ -z "$drift" ] || {
		log "NetworkPolicies or CronJobs not back on N-1: $drift"
		return 1
	}
	log "  N-1 applied whole, no migration run; back to N"
	release "$WORK/digests-current"
}

# MySQL's clock (UTC, millisecond), the reference of collection_gap.
mysql_now() {
	mysql_root "SELECT UTC_TIMESTAMP(3)"
}

# Longest gap (s) between BTCUSDT order books (one per scrape) since `$1`; empty below two.
collection_gap() {
	mysql_root "SELECT MAX(TIMESTAMPDIFF(MICROSECOND, prev, ts)) / 1000000 FROM (SELECT timestamp AS ts, LAG(timestamp) OVER (ORDER BY timestamp) AS prev FROM financial_scraper.market_order_books WHERE symbol = 'BTCUSDT' AND timestamp >= '$1') AS cycles"
}

# Runs rollout `$2...` (named `$1`); fails on a market data gap of 30 s or more (#702, ADR-0057).
verify_collection_gap() {
	local label="$1" since rolled gap
	shift
	since="$(mysql_now)"
	"$@" || return 1
	# The old pod gone, it drained and released the Lease: from now on only the new one collects.
	wait_for 120 '[ "$($K -n "$NS" get pods -l app.kubernetes.io/component=financial-scraper-collector -o name | wc -l)" -eq 1 ]' || {
		log "  $label: the old collector pod is still there"
		return 1
	}
	rolled="$(mysql_now)"
	# Two cycles of the new pod after the rollout: the gap is fully measured.
	wait_for 120 "[ \"\$(mysql_root \"SELECT COUNT(*) FROM financial_scraper.market_order_books WHERE symbol = 'BTCUSDT' AND timestamp > '$rolled'\")\" -ge 2 ]" || {
		log "  $label: no market data after the rollout"
		return 1
	}
	gap="$(collection_gap "$since")"
	log "  $label: longest market data gap ${gap} s (limit 30 s)"
	summary "Collector handover ($label): longest market data gap ${gap} s"
	awk -v g="${gap:-999}" 'BEGIN { exit !(g < 30) }'
}

# Restarts the collector Lease holder as a release does (ADR-0057).
collector_handover() {
	$K -n "$NS" rollout restart deployment/financial-scraper-collector &&
		$K -n "$NS" rollout status deployment/financial-scraper-collector --timeout=300s
}

mysql_count() {
	$K -n "$NS" exec mysql-0 -- sh -c \
		"mysql -uroot -p\"\$MYSQL_ROOT_PASSWORD\" -N financial_scraper -e 'SELECT COUNT(*) FROM $1'" 2>/dev/null
}

# Value of the first series of the instant PromQL query `$1`, empty when none.
prometheus_value() {
	$K -n "$NS" exec prometheus-0 -c prometheus -- \
		wget -qO- "http://localhost:9090/api/v1/query?query=$(jq -rn --arg q "$1" '$q | @uri')" |
		jq -r '.data.result[0].value[1] // empty'
}

# MySQL accounts named `exporter` (ADR-0056, created by db-migrate-user).
exporter_users() {
	mysql_root "SELECT COUNT(*) FROM mysql.user WHERE user='exporter'"
}

# Every configured job has active targets, all up (a failed scrape pool has none). `$1`: job left out.
prometheus_targets_down() {
	local config
	config="$($K -n "$NS" exec prometheus-0 -c prometheus -- wget -qO- 'http://localhost:9090/api/v1/status/config')" || return 1
	$K -n "$NS" exec prometheus-0 -c prometheus -- 		wget -qO- 'http://localhost:9090/api/v1/targets?state=active' |
		CONFIG="$config" IGNORE="${1:-}" node -e 'const t=JSON.parse(require("fs").readFileSync(0,"utf8")).data.activeTargets;
			const jobs=[...JSON.parse(process.env.CONFIG).data.yaml.matchAll(/job_name: *(\S+)/g)].map((m)=>m[1].replace(/^["\x27]|["\x27]$/g,""));
			const seen=new Set(t.map((x)=>x.labels.job));
			const missing=jobs.filter((j)=>!seen.has(j) && j!==process.env.IGNORE);
			const down=t.filter((x)=>x.health!=="up" && x.labels.job!==process.env.IGNORE);
			for (const j of missing) console.error(`${j}: no active target (scrape pool not created?)`);
			for (const x of down) console.error(`${x.labels.job}: ${x.health} ${x.lastError}`);
			process.exit(jobs.length>0 && missing.length===0 && down.length===0 ? 0 : 1)'
}

# One CI job per group (ci.yml matrix), each on a fresh stack: no cross-group dependency.
verify() {
	verify_network
	verify_observability
	verify_backup_group
	log "OK: the staging overlay works on Kubernetes"
}

verify_network() {
	log "market data reaches MySQL (stub → scraper → MySQL)"
	wait_for 300 '[ "$(mysql_count market_candles)" -gt 0 ]'
	log "  candles=$(mysql_count market_candles) trades=$(mysql_count market_trades)"
	verify_egress
	verify_mongo_ingress
	verify_db_ingress
	verify_mysql_tls
	verify_redis_tls
	verify_bus
	[ "${KIND_NODES:-1}" != 3 ] || verify_ha
	log "external path: edge-proxy → api-gateway → trader-trainer"
	$K -n "$NS" port-forward svc/edge-proxy 18449:8080 >/dev/null 2>&1 &
	local forward=$!
	trap 'kill $forward 2>/dev/null || true' RETURN
	wait_for 30 'curl -s -o /dev/null http://localhost:18449/'
	local url="http://localhost:18449/v1/trader-trainer/training-status"
	[ "$(curl -s -o /dev/null -w '%{http_code}' "$url")" = "401" ] || {
		log "a request without API key was not rejected"
		return 1
	}
	wait_for 120 "curl -sf -o /dev/null -H 'x-api-key: $API_KEY' $url"
	log "  training status: $(curl -s -H "x-api-key: $API_KEY" "$url")"
}

# Production topology (KIND_NODES=3, ci-render.mjs CI_RENDER_HA): Redis on 3 nodes, WAIT 1
# (JOURNAL_MIN_REPLICAS=1), Sentinel failover, rolling restart never below 2 ready.
verify_ha() {
	log "Redis HA: 3 pods on 3 nodes, WAIT 1, Sentinel failover"
	# After the upgrade and rollback drills (Redis at 1 pod there): release N again with the HA patches of ci-render.mjs.
	local redis="$K -n $NS exec redis-sentinel-0 -c sentinel --" tls="--tls --cacert /etc/redis-tls/ca.crt --sni redis"
	sentinel() {
		$redis sh -c "REDISCLI_AUTH=\$REDIS_INTERNAL_PASSWORD redis-cli $tls -p 26380 --raw SENTINEL $*"
	}
	# Scale first, no template change: else redis-0 rolls before the sentinels know the replicas.
	$K -n "$NS" scale statefulset/redis statefulset/redis-sentinel --replicas=3 || return 1
	$K -n "$NS" rollout status statefulset/redis --timeout=300s || return 1
	$K -n "$NS" rollout status statefulset/redis-sentinel --timeout=300s || return 1
	wait_for 120 '[ "$(sentinel replicas mymaster | grep -c "^ip$")" -ge 2 ] && sentinel ckquorum mymaster | grep -q "3 usable"' || return 1
	CI_RENDER_HA=1 apply_release "$ROOT" "$WORK/digests-current" || return 1
	release_script redis-last "$NS" <"$WORK/app.yaml" || {
		$K -n "$NS" get pod,pvc -o wide || true
		$K -n "$NS" get events --field-selector type=Warning --sort-by=.lastTimestamp | tail -20 || true
		$K -n "$NS" logs redis-0 -c redis --tail=30 || true
		$K -n "$NS" logs redis-0 -c redis --previous --tail=30 || true
		for s in 0 1 2; do $K -n "$NS" logs "redis-sentinel-$s" -c sentinel --tail=25 || true; done
		sentinel masters || true
		sentinel replicas mymaster || true
		return 1
	}
	[ "$($K -n "$NS" get pod -l app.kubernetes.io/component=redis -o jsonpath='{range .items[*]}{.spec.nodeName}{"\n"}{end}' | sort -u | wc -l)" -eq 3 ] || {
		log "the 3 Redis pods are not on 3 nodes"
		return 1
	}
	master() {
		local ip
		ip="$($redis sh -c "REDISCLI_AUTH=\$REDIS_INTERNAL_PASSWORD redis-cli $tls -p 26380 --raw SENTINEL get-master-addr-by-name mymaster" | head -n 1)"
		$K -n "$NS" get pod -l app.kubernetes.io/component=redis -o jsonpath="{range .items[?(@.status.podIP==\"$ip\")]}{.metadata.name}{end}"
	}
	local old new
	old="$(master)"
	[ -n "$old" ] || { log "Sentinel names no Redis master"; return 1; }
	# A bus user's SADD (idempotent member), then the replicas that hold it.
	[ "$($K -n "$NS" exec "$old" -c redis -- sh -c "c() { REDISCLI_AUTH=\$REDIS_AUDIT_LOGGER_PASSWORD redis-cli $tls -p 6380 --user audit-logger --raw \"\$@\"; }; c SADD trading-model:message-manager:journal-groups 'dlq.entry.added|audit-logger' >/dev/null && c WAIT 1 5000")" -ge 1 ] || {
		log "WAIT 1 on $old: no replica acknowledged"
		return 1
	}
	$K -n "$NS" delete pod "$old" --wait=false
	wait_for 180 '[ -n "$(master)" ] && [ "$(master)" != "'"$old"'" ]' || { log "Sentinel did not elect another master than $old"; return 1; }
	new="$(master)"
	$K -n "$NS" rollout status statefulset/redis --timeout=300s
	log "  master $old -> $new, 3 pods back"
	# api-gateway: HPA in production (no HPA in CI, so back to 1 replica after), spread DoNotSchedule on 3 nodes.
	log "rolling restart of api-gateway (3 replicas): at least 2 ready throughout"
	$K -n "$NS" scale deployment/api-gateway --replicas=3
	$K -n "$NS" rollout status deployment/api-gateway --timeout=300s
	$K -n "$NS" rollout restart deployment/api-gateway
	local low=3 ready
	until $K -n "$NS" rollout status deployment/api-gateway --timeout=5s >/dev/null 2>&1; do
		ready="$($K -n "$NS" get deployment api-gateway -o jsonpath='{.status.readyReplicas}')"
		[ "${ready:-0}" -ge "$low" ] || low="${ready:-0}"
	done
	[ "$low" -ge 2 ] || { log "api-gateway fell to $low ready pods during the rolling restart"; return 1; }
	log "  never below $low ready pods"
	$K -n "$NS" scale deployment/api-gateway --replicas=1
}

verify_observability() {
	verify_traces
	log "Prometheus scrapes every target over mTLS (SVID)"
	wait_for 180 prometheus_targets_down
	# Metrics of SpireSvidSigningFailing; the batch RPC needs an agent call, hence the restart.
	$K -n trading-model-node rollout restart daemonset/spire-agent
	$K -n trading-model-node rollout status daemonset/spire-agent --timeout=300s
	wait_for 180 '[ -n "$(prometheus_value spire_server_server_ca_sign_x509_svid)" ]'
	wait_for 180 '[ -n "$(prometheus_value spire_server_rpc_svid_v1_svid_batch_new_x509svid)" ]'
	log "Loki receives the pod logs (promtail)"
	wait_for 180 "$K -n $NS get --raw /api/v1/namespaces/$NS/services/loki:http/proxy/loki/api/v1/label/component/values | grep -q audit-logger"
	verify_spire_server_outage
	verify_alerts
	verify_release
	verify_canary
}

wait_spire_server_healthy() {
	wait_for 60 "$K -n $NS exec deployment/spire-server -c spire-server -- /opt/spire/bin/spire-server healthcheck -socketPath /run/spire/server-sockets/api.sock"
}

# #3599 (ADR-0085): short outage, mTLS works on cached SVIDs (4 h TTL: expiry not covered).
verify_spire_server_outage() {
	log "spire-server stopped for 2 min: services ready, mTLS scrapes up"
	$K -n "$NS" scale deployment/spire-server --replicas=0
	$K -n "$NS" wait --for=delete pod -l app.kubernetes.io/component=spire-server --timeout=120s
	sleep 120
	local deployment deployments
	deployments="$($K -n "$NS" get deployment -o name)"
	for deployment in $deployments; do
		$K -n "$NS" rollout status "$deployment" --timeout=10s
	done
	wait_for 60 'prometheus_targets_down spire-server'
	$K -n "$NS" scale deployment/spire-server --replicas=1
	$K -n "$NS" rollout status deployment/spire-server --timeout=300s
	wait_spire_server_healthy
	wait_for 60 prometheus_targets_down
	log "  spire-server back and healthy"
}

# SKIP_BACKUP_DRILL=true: PRs touching no backup code. Identity check stops mysql-0: last.
verify_backup_group() {
	if [ "${SKIP_BACKUP_DRILL:-}" = "true" ]; then
		log "restore drill skipped (SKIP_BACKUP_DRILL=true)"
	else
		verify_backup
	fi
	verify_identity_without_mysql
}

# #802 (ADR-0065): without MySQL the SPIRE server restarts on SQLite and pods get SVIDs.
verify_identity_without_mysql() {
	local mysql_replicas
	mysql_replicas="$($K -n "$NS" get statefulset mysql -o jsonpath='{.spec.replicas}')"
	log "SVIDs without MySQL: statefulset mysql scaled to 0 (was $mysql_replicas)"
	$K -n "$NS" scale statefulset mysql --replicas=0
	$K -n "$NS" wait --for=delete pod mysql-0 --timeout=300s
	$K -n "$NS" rollout restart deployment/spire-server
	$K -n "$NS" rollout status deployment/spire-server --timeout=300s
	wait_spire_server_healthy
	# A datastore read: the entries are served from SQLite, not MySQL.
	wait_for 60 "$K -n $NS exec deployment/spire-server -c spire-server -- /opt/spire/bin/spire-server entry count -socketPath /run/spire/server-sockets/api.sock | grep -Eq '[1-9]'"
	log "  SPIRE server healthy without MySQL"
	$K -n "$NS" rollout restart deployment/audit-logger
	$K -n "$NS" rollout status deployment/audit-logger --timeout=300s
	local pod pods
	# Terminating pods skipped; captured first so a kubectl failure stops the step.
	pods="$($K -n "$NS" get pod -l app.kubernetes.io/component=audit-logger -o go-template --template '{{range .items}}{{if not .metadata.deletionTimestamp}}{{.metadata.name}}{{"\n"}}{{end}}{{end}}')"
	[ -n "$pods" ] || {
		log "no audit-logger pod found"
		return 1
	}
	for pod in $pods; do
		$K -n "$NS" exec "$pod" -c audit-logger -- test -s /run/spire/svid/svid.pem || {
			log "$pod restarted without MySQL has no SVID"
			return 1
		}
		log "  $pod has its SVID"
	done
	log "  restarted audit-logger pods got their SVID"
	$K -n "$NS" scale statefulset mysql --replicas="$mysql_replicas"
	$K -n "$NS" rollout status statefulset/mysql --timeout=600s
	log "  MySQL back ($mysql_replicas replicas)"
}

# #599: Jaeger trace spans api-gateway and trader-trainer (port-forward: not filtered by
# NetworkPolicies). Looked up by the sent ID: tells lost propagation from no trace.
traces_span_services() {
	# The trace ID is the one verify_traces sends in `traceparent`: looking it up
	# tells a lost propagation (api-gateway spans only) from an absent trace.
	curl -sf "http://localhost:18686/api/traces/$TRACE_ID" |
		node -e '
			const [trace] = JSON.parse(require("fs").readFileSync(0, "utf8")).data ?? [];
			const names = [...new Set(Object.values(trace?.processes ?? {}).map((p) => p.serviceName))];
			console.error(`trace=${process.argv[1]} widest=${names.join(",")}`);
			process.exit(names.includes("api-gateway") && names.includes("trader-trainer") ? 0 : 1)' "$TRACE_ID"
}

verify_traces() {
	log "a request through edge-proxy gives a Jaeger trace spanning api-gateway and trader-trainer"
	$K -n "$NS" port-forward svc/edge-proxy 18451:8080 >/dev/null 2>&1 &
	local edge=$!
	$K -n "$NS" port-forward svc/jaeger 18686:16686 >/dev/null 2>&1 &
	local jaeger=$!
	local result=0 codes=""
	TRACE_ID="$(od -An -N16 -tx1 /dev/urandom | tr -d ' \n')"
	wait_for 30 'curl -s -o /dev/null http://localhost:18451/ && curl -s -o /dev/null http://localhost:18686/' || result=1
	# 100 % sampled: one trace. The query avoids the gateway cache (smoke GETs the same path, #3139).
	if [ "$result" = 0 ]; then
		codes="$(for _ in $(seq 30); do
			curl -s -o /dev/null -w '%{http_code}\n' -H "x-api-key: $API_KEY" \
				-H "traceparent: 00-$TRACE_ID-00f067aa0ba902b7-01" \
				"http://localhost:18451/v1/trader-trainer/training-status?trace=$TRACE_ID"
		done | sort | uniq -c | tr '\n' ' ')"
	fi
	# Exporter 5 s + tail_sampling 10 s + batch 1 s.
	if [ "$result" = 0 ] && wait_for 120 traces_span_services; then
		log "  $(traces_span_services 2>&1)"
	else
		traces_span_services || true
		log "  http codes: ${codes:-none}"
		log "  trader-trainer traces in Jaeger: $(curl -s "http://localhost:18686/api/traces?service=trader-trainer&limit=50&lookback=1h" | node -e 'try{console.log((JSON.parse(require("fs").readFileSync(0,"utf8")).data??[]).length)}catch{console.log("unreadable")}')"
		result=1
	fi
	# No RETURN trap: it would replace the one of verify (traps are global).
	kill "$edge" "$jaeger" 2>/dev/null || true
	return "$result"
}

# ci-render.mjs drops internet egress; kindnet enforces it. Control pod without policy.
verify_egress() {
	local url="https://example.com"
	log "internet egress: refused to the collector, allowed without policy"
	retry 3 $K run egress-control -n default --rm -i --restart=Never --quiet \
		--image="$CURL_IMAGE" -- curl -s -o /dev/null -m 10 "$url" || {
		log "  the control pod has no internet: the check proves nothing"
		return 1
	}
	if $K -n "$NS" exec deploy/financial-scraper-collector -c financial-scraper-collector -- \
		node -e "fetch('$url',{signal:AbortSignal.timeout(5000)}).then(()=>process.exit(0),()=>process.exit(1))"; then
		log "  the collector reached $url: NetworkPolicy not enforced"
		return 1
	fi
}

# Throwaway pod `$1` with labels `$2` (none when empty) running the JSON command `$4` in image
# `$3`. Restricted Pod Security: the security context is spelled out.
probe_pod() {
	$K -n "$NS" run "$1" --rm -i --restart=Never --quiet --image="$3" ${2:+--labels="$2"} --overrides="{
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

# mongosh ping of host `$3` from probe pod `$1` / labels `$2`.
mongo_ping() {
	local img uri
	img="$(grep -m1 -oE 'mongo(:[^@ ]+)?@sha256:[0-9a-f]+' "$ROOT/deploy/k8s/infra/mongo-audit.yaml")"
	# Probe only checks reachability under NetworkPolicy; the CA is not mounted in this pod.
	uri="mongodb://$3:27017/?directConnection=true&tls=true&tlsAllowInvalidCertificates=true&serverSelectionTimeoutMS=5000&connectTimeoutMS=5000"
	probe_pod "$1" "$2" "$img" "[\"mongosh\", \"--quiet\", \"$uri\", \"--eval\", \"db.adminCommand({ping: 1}).ok\"]"
}

# #727: only listed components reach 27017; the allowed control proves it is the NetworkPolicy.
verify_mongo_ingress() {
	local host=mongo-audit-0.mongo-audit-headless component=mongodb-audit-init
	log "MongoDB 27017: refused to an unlisted pod, allowed to the init Job label"
	retry 3 mongo_ping mongo-probe-allowed "app.kubernetes.io/component=$component" "$host" >/dev/null || {
		log "  a $component pod could not reach $host: the check proves nothing"
		return 1
	}
	if mongo_ping mongo-probe-denied "" "$host" >/dev/null 2>&1; then
		log "  a pod without component label reached $host:27017"
		return 1
	fi
}

# TCP connect to host:port `$3`, with bash of the MySQL image (#747).
tcp_probe() {
	local img
	img="$(grep -m1 -oE 'mysql(:[^@ ]+)?@sha256:[0-9a-f]+' "$ROOT/deploy/k8s/infra/mysql.yaml")"
	probe_pod "$1" "$2" "$img" "[\"timeout\", \"5\", \"bash\", \"-c\", \"exec 3<>/dev/tcp/${3%:*}/${3#*:}\"]"
}

# #747: same for MySQL, Redis and api-gateway.
verify_db_ingress() {
	local target host label
	log "MySQL 3306, Redis 26380 and api-gateway 3000: refused to an unlisted pod, allowed to a listed component (issue #813)"
	for target in mysql-primary:3306:financial-scraper redis-sentinel-0.redis-sentinel-headless:26380:audit-logger api-gateway:3000:edge-proxy; do
		label="${target##*:}"
		host="${target%:*}"
		retry 3 tcp_probe db-probe-allowed "app.kubernetes.io/component=$label" "$host" >/dev/null || {
			log "  a $label pod could not reach $host: the check proves nothing"
			return 1
		}
		if tcp_probe db-probe-denied "" "$host" >/dev/null 2>&1; then
			log "  a pod without component label reached $host"
			return 1
		fi
	done
}

# #930 (ADR-0047): TLS by name on 6380/26380; clear ports answer only when REDIS_TLS_MODE=optional.
verify_redis_tls() {
	local mode node cli user tls="--tls --cacert /etc/redis-tls/ca.crt --sni redis"
	log "Redis TLS: certificate verified by name, clear ports follow REDIS_TLS_MODE"
	$K -n "$NS" wait --for=condition=Ready certificate/redis-tls --timeout=120s
	mode="$($K -n "$NS" exec redis-0 -c redis -- printenv REDIS_TLS_MODE)"
	for node in redis-0:redis:6379:6380 redis-sentinel-0:sentinel:26379:26380; do
		IFS=: read -r pod container plain secure <<<"$node"
		# Sentinels have no ha user (requirepass only): the data nodes take the ha user.
		user=""; [ "$container" = redis ] && user="--user ha"
		cli="REDISCLI_AUTH=\$REDIS_INTERNAL_PASSWORD redis-cli $user"
		[ "$($K -n "$NS" exec "$pod" -c "$container" -- sh -c "$cli $tls -p $secure PING")" = PONG ] || {
			log "  no TLS session verified by name on $pod:$secure"
			return 1
		}
		if $K -n "$NS" exec "$pod" -c "$container" -- sh -c "$cli -p $plain PING" >/dev/null 2>&1; then
			[ "$mode" = optional ] || {
				log "  clear port $pod:$plain answers with REDIS_TLS_MODE=$mode"
				return 1
			}
		else
			[ "$mode" = required ] || {
				log "  clear port $pod:$plain refused with REDIS_TLS_MODE=$mode: the check proves nothing"
				return 1
			}
		fi
	done
	log "  REDIS_TLS_MODE=$mode, TLS session verified on the data node and the sentinel"
}

# Entries of journal streams audit-logger reads in N-1 and N, summed (on redis-0, as audit-logger).
journal_len() {
	# shellcheck disable=SC2016 # expanded in the pod
	$K -n "$NS" exec redis-0 -c redis -- sh -c 'for t in dlq.entry.added training.model.published risk.order.transitioned; do
		REDISCLI_AUTH=$REDIS_AUDIT_LOGGER_PASSWORD redis-cli --tls --cacert /etc/redis-tls/ca.crt --sni redis -p 6380 --user audit-logger XLEN "trading-model:message-manager:journal:$t"; done' |
		awk '!/^[0-9]+$/ { bad = 1 } { s += $1 } END { if (bad || NR != 3) exit 1; print s }'
}

# Events risk-execution keeps in its outbox file until the bus accepts them (config/audit.ts).
risk_outbox_len() {
	$K -n "$NS" exec deployment/risk-execution -c risk-execution -- node -e 'const f="/data/risk-execution/risk-event-outbox.json",s=require("fs");console.log(s.existsSync(f)?JSON.parse(s.readFileSync(f)).length:0)'
}

# ADR-0073 (#1835): model-evaluator consumes with its ACL user, audit-dlq reaches dead streams.
verify_bus() {
	local key=trading-model:message-manager:journal:training.model.published
	log "bus: BusConsumer of model-evaluator, audit-dlq in audit-logger"
	wait_for 120 "$K -n $NS exec redis-0 -c redis -- sh -c 'REDISCLI_AUTH=\$REDIS_MODEL_EVALUATOR_PASSWORD redis-cli --tls --cacert /etc/redis-tls/ca.crt --sni redis -p 6380 --user model-evaluator XINFO CONSUMERS $key model-evaluator' | grep -q '^model-evaluator-'"
	# N-1 workers may have read it: assert on the group, not this pod's counter.
	wait_for 600 "$K -n $NS exec redis-0 -c redis -- sh -c 'REDISCLI_AUTH=\$REDIS_MODEL_EVALUATOR_PASSWORD redis-cli --tls --cacert /etc/redis-tls/ca.crt --sni redis -p 6380 --user model-evaluator XINFO GROUPS $key' | awk 'prev==\"name\"{g=(\$0==\"model-evaluator\")} g&&prev==\"entries-read\"{r=\$0} g&&prev==\"pending\"{p=\$0} g&&prev==\"lag\"{l=\$0} {prev=\$0} END{exit !(r>=1 && p==0 && l==0)}'" || {
		$K -n "$NS" exec redis-0 -c redis -- sh -c "REDISCLI_AUTH=\$REDIS_MODEL_EVALUATOR_PASSWORD redis-cli --tls --cacert /etc/redis-tls/ca.crt --sni redis -p 6380 --user model-evaluator XINFO GROUPS $key" 2>&1 | tail -40
		$K -n "$NS" get pods -o wide | grep -E 'redis|model-evaluator|trader-trainer'
		$K -n "$NS" logs deploy/trader-trainer -c trader-trainer --tail=60 2>&1 | grep -iE "train|publish|error" | grep -v ENOTFOUND | tail -30
		return 1
	}
	$K -n "$NS" exec deploy/audit-logger -c audit-logger -- node services/audit-logger/dist/application/dlq-cli.js kind list training.model.published
}

# #767 (ADR-0060), from the tls-reload sidecar: verified by name; plain and certificate-less
# root connections refused.
verify_mysql_tls() {
	local tls="--ssl-mode=VERIFY_IDENTITY --ssl-ca=/etc/mysql-tls/ca.crt" cert="--ssl-cert=/etc/mysql-client-root/tls.crt --ssl-key=/etc/mysql-client-root/tls.key"
	local run="$K -n $NS exec mysql-0 -c tls-reload -- mysql -h mysql-primary -N -e"
	log "MySQL TLS: certificate verified by name, plain and certificate-less connections refused"
	$K -n "$NS" wait --for=condition=Ready certificate/mysql-tls certificate/mysql-client-root certificate/mysql-client-scraper --timeout=120s
	[ -n "$($run "SHOW STATUS LIKE 'Ssl_cipher'" -uroot $tls $cert | cut -f2)" ] || {
		log "  no TLS session with a client certificate and --ssl-mode=VERIFY_IDENTITY on mysql-primary"
		return 1
	}
	[ "$($run 'SELECT @@require_secure_transport' -uroot $tls $cert)" = 1 ] || {
		log "  require_secure_transport is not ON"
		return 1
	}
	if $run 'SELECT 1' -uroot --ssl-mode=DISABLED >/dev/null 2>&1; then
		log "  plain connection accepted"
		return 1
	fi
	if $run 'SELECT 1' -uroot $tls >/dev/null 2>&1; then
		log "  TLS connection without client certificate accepted"
		return 1
	fi
	log "  TLS session verified, plain and certificate-less connections refused"
}

# Runs deploy-k8s.sh against the kind cluster, as deploy.yml does.
deploy_script() {
	# As the "Configure gateway canary key" step of deploy.yml: written by the admin, read by deploy-app (issue #2791).
	$K -n "$NS" create secret generic gateway-canary-key --from-literal=GATEWAY_CANARY_KEY="$API_KEY" --dry-run=client -o yaml | $K apply -f - >/dev/null
	(cd "$ROOT" && use_kube &&
		K8S_NAMESPACE="$NS" bash deploy/k8s/scripts/deploy-k8s.sh "$@")
}

# The post-rollout gate of deploy.yml: every service answers /health/ready.
smoke() {
	log "deploy smoke test (deploy-k8s.sh smoke-test)"
	deploy_script smoke-test
}

# Canary gate of deploy.yml: passes with traffic, must fail without.
verify_canary() {
	log "canary gate on api-gateway, traffic through edge-proxy"
	$K -n "$NS" port-forward svc/edge-proxy 18450:8080 >/dev/null 2>&1 &
	local forward=$! traffic=""
	trap 'kill ${traffic:-} ${forward:-} 2>/dev/null || true; deploy_script canary-cleanup api-gateway >/dev/null 2>&1 || true' RETURN
	wait_for 30 'curl -s -o /dev/null http://localhost:18450/'
	# 12 requests every 5 s (limit 100/min per client per pod). Bursts + pause > edge-proxy
	# keepalive_timeout (4 s) force new connections, else the canary starves (#724).
	(while :; do
		for _ in 1 2 3 4 5 6 7 8 9 10 11 12; do
			curl -s -o /dev/null -H "x-api-key: $API_KEY" http://localhost:18450/v1/trader-trainer/training-status &
		done
		wait
		sleep 5
	done) >/dev/null 2>&1 &
	traffic=$!
	export CANARY_IMAGE_REPO=ghcr.io/trading-model CANARY_GATE_SECONDS=60 CANARY_MIN_REQUESTS=20
	deploy_script canary api-gateway latest 10
	deploy_script canary-cleanup api-gateway
	kill "$traffic"
	traffic=""
	log "  without traffic the canary gate must fail"
	if CANARY_GATE_SECONDS=20 deploy_script canary api-gateway latest 10; then
		log "a canary that served no request passed the gate"
		return 1
	fi
	log "  canary gate: passes with traffic, fails without"
}

# Alertmanager receivers pointed at the in-cluster sink (tests/k8s/alert-sink.yaml).
alert_credentials() {
	$K get namespace "$NS" >/dev/null 2>&1 || $K create namespace "$NS"
	$K -n "$NS" apply -f "$ROOT/tests/k8s/alert-sink.yaml"
	$K -n "$NS" create secret generic alertmanager-credentials \
		--from-literal=SLACK_WEBHOOK_URL=http://alert-sink:8080/slack \
		--from-literal=DEADMAN_URL=http://alert-sink:8080/deadman \
		--from-literal=PUSHOVER_USER_KEY=kind \
		--from-literal=PUSHOVER_TOKEN=kind \
		--dry-run=client -o yaml | $K apply -f -
}

# Watchdog must reach the dead man's switch URL.
verify_alerts() {
	log "alerting: Prometheus → Alertmanager → receivers (Watchdog, no critical alert)"
	alert_credentials
	$K -n "$NS" rollout status deployment/alert-sink --timeout=180s
	# The optional Secret volume is filled by the kubelet's next sync.
	wait_for 300 "$K -n $NS exec deployment/alert-sink -- bun -e 'const r = await (await fetch(\"http://localhost:8080/received\")).json(); process.exit(r.some((x) => x.path === \"/deadman\" && x.alerts.includes(\"Watchdog\")) ? 0 : 1)'"
	log "  Watchdog delivered to the dead man's switch"
	# No critical alert on a healthy stack: checked by verify_release (deploy-k8s.sh verify-release).
}

# Functional gate of deploy.yml, one pass.
verify_release() {
	log "release gate (deploy-k8s.sh verify-release)"
	# The upgrade can fire SLOAvailabilityFastBurn: wait up to 8 min; a persistent alert fails.
	local waited=0
	while [[ -n "$(deploy_script firing-critical 2>/dev/null)" ]] && (( waited < 480 )); do
		sleep 30
		waited=$((waited + 30))
	done
	VERIFY_WINDOW_SECONDS=0 deploy_script verify-release
}

# The writable primary of the MongoDB replica set labelled `$1`.
mongo_primary() {
	local pod
	for pod in $($K -n "$NS" get pods -l "app.kubernetes.io/component=$1" -o jsonpath='{.items[*].metadata.name}'); do
		if [ "$($K -n "$NS" exec "$pod" -- mongosh --quiet --tls --tlsCAFile /keyfile/ca.crt --eval 'db.hello().isWritablePrimary' 2>/dev/null)" = "true" ]; then
			echo "$pod"
			return 0
		fi
	done
	return 1
}

mongo_eval() {
	# As `root` (ADR-0067); the password is in the pod's env.
	$K -n "$NS" exec "$(mongo_primary "$1")" -- sh -c 'mongosh --quiet --tls --tlsCAFile /keyfile/ca.crt -u root -p "$MONGO_ROOT_PASSWORD" --authenticationDatabase admin --eval "$1"' sh "$2"
}

mysql_root() {
	$K -n "$NS" exec mysql-0 -c mysql -- sh -c "MYSQL_PWD=\"\$MYSQL_ROOT_PASSWORD\" mysql -uroot -N -e \"$1\""
}

# "<idx_*_symbol_ts count> <idx_*_symbol count>" on the indexed market tables (ADR-0088).
symbol_ts_indexes() {
	mysql_root "SELECT CONCAT(COUNT(DISTINCT CASE WHEN index_name IN ('idx_candles_symbol_ts','idx_tickers_symbol_ts') THEN index_name END), ' ', COUNT(DISTINCT CASE WHEN index_name IN ('idx_candles_symbol','idx_tickers_symbol') THEN index_name END)) FROM information_schema.statistics WHERE table_schema = 'financial_scraper'" | tr -d '\r'
}

# sha256 of the SPIRE trust bundle: unchanged as long as the CA keys are.
spire_bundle() {
	$K -n "$NS" exec deployment/spire-server -c spire-server -- \
		/opt/spire/bin/spire-server bundle show -socketPath /run/spire/server-sockets/api.sock | sha256sum | cut -d' ' -f1
}

runner() {
	$K -n "$NS" exec restore-runner -- sh -c "$1"
}

inspector() {
	$K -n "$NS" exec backup-inspector -- sh -c "$1"
}

# `status` from the pod (service SVID); kill-switch[/rearm] body `$2` via edge-proxy (ADR-0059).
risk_admin() {
	if [ "$1" = status ]; then
		$K -n "$NS" exec deployment/risk-execution -c risk-execution -- node -e 'const f=require("fs"),d="/run/spire/svid/",[m,u]=process.argv.slice(1);const q=require("https").request(u,{method:m,headers:{"content-type":"application/json"},cert:f.readFileSync(d+"svid.pem"),key:f.readFileSync(d+"svid_key.pem"),rejectUnauthorized:false},r=>r.pipe(process.stdout));q.on("error",()=>process.exit(1));q.end()' GET https://localhost:3000/admin/status
		return
	fi
	$K -n "$NS" port-forward svc/edge-proxy 18452:8080 >/dev/null 2>&1 &
	local forward=$!
	trap "kill $forward 2>/dev/null || true; trap - RETURN" RETURN
	wait_for 30 'curl -s -o /dev/null http://localhost:18452/'
	curl -sf -H "x-api-key: $API_KEY" -H content-type:application/json -d "${2:-}" "http://localhost:18452/v1/risk-execution/admin/$1"
}

# The real audit trail: tests/backup/audit-chain.js on the `audit` database
# (JSON: count, first, last, digest, broken).
audit_chain() {
	mongo_eval mongodb-audit "const AUDIT_DB = 'audit'; $(cat "$ROOT/tests/backup/audit-chain.js")"
}

# dlq-cli delete of an unknown id publishes an audit event (ACL: subscribed topic); exit 1 expected.
seed_audit_event() {
	$K -n "$NS" exec deployment/audit-logger -c audit-logger -- \
		node services/audit-logger/dist/application/dlq-cli.js drill delete training.model.published none >/dev/null 2>&1 || true
}

# Market data is not chained (#992): publish an event every 30 s until `$1` exceeds `$2`.
audit_grows() {
	local waited=0
	until [ "$(audit_chain | json_field "$1")" -gt "$2" ] 2>/dev/null; do
		if [ "$waited" -ge 300 ]; then
			log "the audit chain did not grow in 300 s ($1 still not above $2)"
			return 1
		fi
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
	for pod in $($K -n "$NS" get pods -l app.kubernetes.io/component=audit-logger -o jsonpath='{.items[*].metadata.name}'); do
		$K -n "$NS" exec "$pod" -c audit-logger -- node -e 'const f=require("fs"),d="/run/spire/svid/";require("https").get(process.argv[1],{cert:f.readFileSync(d+"svid.pem"),key:f.readFileSync(d+"svid_key.pem"),rejectUnauthorized:false},r=>{r.pipe(process.stdout);process.exitCode=r.statusCode<300?0:1}).on("error",()=>process.exit(1))' https://localhost:3000/metrics 2>/dev/null |
			awk -v name="$1" '$1 == name {print int($2)}'
	done
}

# Stopped during a restore (BACKUP_DR.md): writes would break the replay. restore-k8s.sh
# handles the SPIRE server itself (ADR-0065).
MONGO_WRITERS="audit-logger"
MYSQL_WRITERS="financial-scraper financial-scraper-collector"

# Creates job `$1` from CronJob `$2` and waits for it.
run_cronjob() {
	$K -n "$NS" create job "$1" --from="cronjob/$2" || return 1
	if ! $K -n "$NS" wait --for=condition=complete "job/$1" --timeout=600s; then
		$K -n "$NS" logs "job/$1" --tail=60 || true
		return 1
	fi
}

no_clear_files() {
	local clear
	clear="$(inspector "find /backups -type f ! -name '*.age' ! -path '/backups/metrics/*'")" || return 1
	[ -z "$clear" ] || {
		log "$1: $clear"
		return 1
	}
}

# Chain JSON `$1` has no break; `$2` is the failure message.
audit_intact() {
	[ "$(echo "$1" | json_field broken)" = "null" ] || {
		log "$2: $1"
		return 1
	}
}

# Restore drill (ADR-0031): seed, db-backup (age, off-site S3), more writes, writers stopped,
# instant recorded, one later write, db-backup-incremental, data and volumes destroyed, then
# restore from the off-site copy only (backup-data never mounted) with --until the instant.
verify_backup() {
	drill_begin kind
	log "restore drill: seeding known data"
	mongo_eval mongodb-audit "db.getSiblingDB('restore_drill').markers.insertMany([{_id: 1}, {_id: 2}, {_id: 3}])" >/dev/null
	# Its password changes after the instant (issue #1050): the restore must keep the current one.
	mongo_eval mongodb-audit "const a = db.getSiblingDB('admin'); try { a.dropUser('drill') } catch (e) {} a.createUser({user: 'drill', pwd: 'drill-old', roles: []})" >/dev/null
	mysql_root "CREATE DATABASE restore_drill; CREATE TABLE restore_drill.markers (id INT PRIMARY KEY); INSERT INTO restore_drill.markers VALUES (1), (2), (3);"
	# Past retention (1827 days) and in the dump: restore-k8s.sh must purge it (issue #743).
	mysql_root "INSERT INTO financial_scraper.market_tickers (symbol, market, source, open, high, low, last, volume, timestamp, close_time) VALUES ('DRILLEXP', 'spot', 'drill', 1, 1, 1, 1, 1, NOW() - INTERVAL 2000 DAY, NOW() - INTERVAL 2000 DAY);"
	local bundle_before
	bundle_before="$(spire_bundle)"
	# risk:admin + risk:rearm only now: in the Secret from the N-1 deploy on, the upgrade under probe dropped requests (N-1 refuses the unknown scope).
	$K -n "$NS" patch secret trading-model-secrets -p "{\"stringData\":{\"AUTH_TOKENS\":\"dev:read+risk:admin+risk:rearm:$API_KEY\"}}" >/dev/null
	$K -n "$NS" rollout restart deployment/api-gateway >/dev/null
	$K -n "$NS" rollout status deployment/api-gateway --timeout=240s >/dev/null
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
	$K -n "$NS" apply -f "$ROOT/tests/k8s/backup-s3.yaml"
	$K -n "$NS" rollout status deployment/backup-s3 --timeout=120s
	local key recipient
	key="$(docker run --rm --entrypoint age-keygen ghcr.io/trading-model/backup-tools:latest 2>/dev/null)"
	recipient="$(echo "$key" | sed -n 's/^# public key: //p')"
	$K -n "$NS" create configmap backup-encryption --from-literal=BACKUP_AGE_RECIPIENTS="$recipient" \
		--dry-run=client -o yaml | $K apply -f -
	$K -n "$NS" delete job backup-ci --ignore-not-found
	local step_started=$SECONDS target
	# ADR-0094: backup-runner execs into the database pods only.
	for target in mysql-0:yes mongo-audit-2:yes redis-0:no; do
		[ "$($K -n "$NS" auth can-i create "pods/${target%:*}" --subresource=exec \
			--as="system:serviceaccount:$NS:backup-runner" || true)" = "${target#*:}" ] || {
			log "backup-runner exec right on ${target%:*} is not '${target#*:}'"
			return 1
		}
	done
	$K -n "$NS" delete job backup-volumes-ci --ignore-not-found
	run_cronjob backup-volumes-ci db-backup-volumes || return 1
	run_cronjob backup-ci db-backup || return 1
	drill_record backup_daily $((SECONDS - step_started))
	$K -n "$NS" logs job/backup-ci | grep -E '✓|✗|⚠' | sed 's/^/  /'
	$K -n "$NS" delete pod restore-runner backup-inspector --ignore-not-found
	$K -n "$NS" apply -f "$ROOT/tests/k8s/restore-runner.yaml"
	$K -n "$NS" wait --for=condition=ready pod/restore-runner pod/backup-inspector --timeout=120s
	# Paths inside `sh -c`: Git Bash rewrites bare /path arguments.
	no_clear_files "unencrypted backup files" || return 1
	inspector "grep -qx 'backup_encrypted 1' /backups/metrics/backup.prom"
	inspector "grep -qx 'backup_last_status{component=\"offsite\"} 1' /backups/metrics/backup.prom"
	local offsite
	offsite="$($K -n "$NS" exec deployment/backup-s3 -- sh -c "find /data/backups/staging -name '*.age' | wc -l")"
	# 5 dumps + 2 PITR starting points + run manifest.
	[ "$offsite" -ge 8 ] || {
		log "only $offsite encrypted file(s) copied off-site (expected 8)"
		return 1
	}
	local listed
	listed="$(inspector "find /backups/manifests -name 'manifest_*.json.age' | wc -l")"
	[ "$listed" -ge 1 ] || {
		log "the backup run wrote no manifest: restore-k8s.sh would find nothing to restore"
		return 1
	}
	log "  every file is age-encrypted, $offsite copied off-site, run manifest written"
	risk_admin kill-switch/rearm '{"scope":"symbol","symbol":"BTCUSDT","reason":"after the backup"}' >/dev/null
	log "point-in-time: writes after the daily dump (markers, audit events)"
	local audit_dumped
	audit_dumped="$(audit_chain | json_field last)"
	mongo_eval mongodb-audit "db.getSiblingDB('restore_drill').markers.insertOne({_id: 4})" >/dev/null
	mysql_root "INSERT INTO restore_drill.markers VALUES (4);"
	# Audit events written by audit-logger after the dump.
	audit_grows last "$audit_dumped"
	log "restore drill: writers stopped ($MONGO_WRITERS $MYSQL_WRITERS), as BACKUP_DR.md requires"
	local writer
	local -A replicas
	for writer in $MONGO_WRITERS $MYSQL_WRITERS; do
		replicas[$writer]="$($K -n "$NS" get deployment "$writer" -o jsonpath='{.spec.replicas}')"
		$K -n "$NS" scale deployment "$writer" --replicas=0
	done
	# The collector drains its backlog on shutdown (grace 360 s).
	for writer in $MONGO_WRITERS $MYSQL_WRITERS; do
		$K -n "$NS" wait --for=delete pod -l "app.kubernetes.io/component=$writer" --timeout=420s || true
		if [ -n "$($K -n "$NS" get pod -l "app.kubernetes.io/component=$writer" -o name)" ]; then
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
	mongo_eval mongodb-audit "db.getSiblingDB('restore_drill').markers.insertOne({_id: 5})" >/dev/null
	mongo_eval mongodb-audit "db.getSiblingDB('admin').updateUser('drill', {pwd: 'drill-new'})" >/dev/null
	mysql_root "INSERT INTO restore_drill.markers VALUES (5);"
	log "  instant $until: audit chain up to sequence $(echo "$audit_pitr" | json_field last) (dump: $audit_dumped)"
	log "point-in-time: binlog and oplog archives (db-backup-incremental CronJob)"
	$K -n "$NS" delete job backup-incremental-ci --ignore-not-found
	step_started=$SECONDS
	run_cronjob backup-incremental-ci db-backup-incremental || return 1
	drill_record backup_incremental $((SECONDS - step_started))
	$K -n "$NS" logs job/backup-incremental-ci | grep -E '✓|✗|⚠' | sed 's/^/  /'
	no_clear_files "unencrypted or partial backup files" || return 1
	for component in mysql-binlog mongodb-audit-oplog; do
		inspector "grep -qx 'backup_last_status{component=\"$component\",run=\"incremental\"} 1' /backups/metrics/backup-incremental.prom" || {
			log "incremental archive of $component did not succeed"
			return 1
		}
		inspector "grep -qx 'backup_pitr_gap{component=\"$component\",run=\"incremental\"} 0' /backups/metrics/backup-incremental.prom" || {
			log "$component: chain reported broken (backup_pitr_gap) or not reported"
			return 1
		}
	done
	inspector "grep -qx 'backup_last_status{component=\"offsite\",run=\"incremental\"} 1' /backups/metrics/backup-incremental.prom"
	log "  archives encrypted and off-site"
	# From here on, the backup-data volume counts as lost with the cluster.
	$K -n "$NS" delete pod backup-inspector --wait=false
	drill_disaster
	step_started=$SECONDS
	log "restore drill: disaster (audit database, markers, MySQL volume deleted, SPIRE volume deleted)"
	mongo_eval mongodb-audit "db.getSiblingDB('restore_drill').dropDatabase()" >/dev/null
	mongo_eval mongodb-audit "db.getSiblingDB('audit').dropDatabase()" >/dev/null
	[ "$(audit_chain | json_field count)" = "0" ] || {
		log "the audit database survived its drop: the drill tests nothing"
		return 1
	}
	# The MySQL volume itself: empty `mysql` schema (no migrator/retention/exporter), new server_uuid.
	$K -n "$NS" scale statefulset/mysql --replicas=0
	$K -n "$NS" wait --for=delete pod/mysql-0 --timeout=120s
	$K -n "$NS" delete pvc mysql-data-mysql-0 --wait=true
	$K -n "$NS" scale statefulset/mysql --replicas=1
	$K -n "$NS" rollout status statefulset/mysql --timeout=300s
	migrations "$ROOT" user-only || return 1
	local claim
	claim="$($K -n "$NS" get pvc spire-server-data -o json |
		node -e 'const p=JSON.parse(require("fs").readFileSync(0,"utf8"));
			console.log(JSON.stringify({apiVersion:"v1",kind:"PersistentVolumeClaim",
				metadata:{name:p.metadata.name,labels:p.metadata.labels},
				spec:{accessModes:p.spec.accessModes,resources:p.spec.resources}}))')"
	$K -n "$NS" scale deployment/spire-server --replicas=0
	$K -n "$NS" wait --for=delete pod -l app.kubernetes.io/component=spire-server --timeout=120s || true
	$K -n "$NS" delete pvc spire-server-data --wait=true
	echo "$claim" | $K -n "$NS" apply -f -
	$K -n "$NS" scale deployment/spire-server --replicas=1
	$K -n "$NS" rollout status deployment/spire-server --timeout=300s
	wait_spire_server_healthy
	[ "$(spire_bundle)" != "$bundle_before" ] || {
		log "the SPIRE server kept its CA after losing its volume: the drill tests nothing"
		return 1
	}
	drill_record disaster $((SECONDS - step_started))
	log "restore drill: total loss, backup-data unused: scripts/fetch-offsite.sh --pitr from the off-site bucket"
	local claims
	claims="$($K -n "$NS" get pod restore-runner -o jsonpath='{.spec.volumes[*].persistentVolumeClaim.claimName}')"
	[ -z "$claims" ] || {
		log "restore-runner mounts $claims: the drill would not restore from the off-site copy"
		return 1
	}
	local started fetch_seconds restore_seconds fetched dir
	started=$SECONDS
	runner "bash /scripts/fetch-offsite.sh --pitr --dest /restore"
	fetch_seconds=$((SECONDS - started))
	drill_record fetch_offsite "$fetch_seconds"
	# 5 dumps + 2 PITR starting points + run manifest, then the archives.
	fetched="$(runner "find /restore -type f \( -name '*.archive.gz.age' -o -name 'financial_scraper_*.sql.gz.age' -o -name 'checkpoints_*.age' -o -name 'risk_*.age' -o -name 'data_*.tar.age' -o -name 'keys_*.age' -o -name '*.pitr.age' -o -name 'manifest_*.json.age' \) | wc -l")"
	[ "$fetched" -eq 8 ] && runner "test -s /restore/manifests/manifest_*.json.age" || {
		log "fetch-offsite.sh fetched $fetched file(s) of the run instead of 8 (5 dumps, 2 PITR starting points, run manifest)"
		return 1
	}
	for dir in mysql/binlog mongodb/oplog/mongodb-audit; do
		[ "$(runner "find /restore/$dir -type f -name '*.gz.age' | wc -l")" -ge 1 ] || {
			log "fetch-offsite.sh --pitr fetched no archive into $dir"
			return 1
		}
	done
	# An instant the archives do not reach yet: refused before touching data.
	local refused
	if refused="$(echo "$key" | $K -n "$NS" exec -i restore-runner -- sh -c \
		"umask 077 && cat > /tmp/identity && BACKUP_DIR=/restore BACKUP_AGE_IDENTITY=/tmp/identity K8S_NAMESPACE=$NS \
		bash /scripts/restore-k8s.sh --dry-run --components mongodb-audit,mysql --until $(date -u +%Y-%m-%dT%H:%M:%SZ) 2>&1; \
		rc=\$?; rm -f /tmp/identity; exit \$rc")"; then
		log "restore-k8s.sh --until accepted an instant after the last archive: $refused"
		return 1
	fi
	[ "$(echo "$refused" | grep -cE 'do not reach the requested instant|before the requested instant')" -eq 2 ] || {
		log "restore-k8s.sh --until refused for another reason: $refused"
		return 1
	}
	log "  run and archives fetched, an instant past the archives is refused"
	log "restore drill: scripts/restore-k8s.sh --until $until on the fetched run"
	started=$SECONDS
	# Identity via stdin, deleted after; output kept for per-component durations.
	local restore_log
	restore_log="$(mktemp)"
	echo "$key" | $K -n "$NS" exec -i restore-runner -- sh -c \
		"umask 077 && cat > /tmp/identity && BACKUP_DIR=/restore BACKUP_AGE_IDENTITY=/tmp/identity K8S_NAMESPACE=$NS \
		bash /scripts/restore-k8s.sh --components mongodb-audit,mysql,checkpoints,spire,risk --until $until; rc=\$?; rm -f /tmp/identity; exit \$rc" |
		tee "$restore_log"
	restore_seconds=$((SECONDS - started))
	drill_record_components "$restore_log"
	rm -f "$restore_log"
	drill_record restore_total_host "$restore_seconds"
	log "  off-site fetch ${fetch_seconds} s, restore ${restore_seconds} s (total $((fetch_seconds + restore_seconds)) s)"
	log "restore drill: checking the restored data"
	step_started=$SECONDS
	# Markers 1-3 from the dump, 4 from the replay, never 5 (after the instant).
	local markers
	markers="$(mongo_eval mongodb-audit "print(db.getSiblingDB('restore_drill').markers.find().sort({_id: 1}).toArray().map((m) => m._id).join(','))")"
	[ "$markers" = "1,2,3,4" ] || {
		log "MongoDB mongodb-audit: drill markers $markers instead of 1,2,3,4"
		return 1
	}
	# The dump holds drill-old: the restore must keep the Secret-era password (issue #1050).
	$K -n "$NS" exec "$(mongo_primary mongodb-audit)" -- mongosh --quiet --tls --tlsCAFile /keyfile/ca.crt -u drill -p drill-new --authenticationDatabase admin \
		--eval "db.runCommand({connectionStatus: 1}).authInfo.authenticatedUsers.length" | grep -qx 1 || {
		log "MongoDB mongodb-audit: the user changed after the dump no longer authenticates with its current password"
		return 1
	}
	local mysql_markers
	mysql_markers="$(mysql_root "SELECT GROUP_CONCAT(id ORDER BY id) FROM restore_drill.markers")"
	[ "$mysql_markers" = "1,2,3,4" ] || {
		log "MySQL: drill markers $mysql_markers instead of 1,2,3,4"
		return 1
	}
	[ "$(mysql_root "SELECT COUNT(*) FROM mysql.user WHERE user IN ('migrator','retention','exporter')" | tr -d '')" = "3" ] || {
		log "MySQL: migrator, retention or exporter missing after the restore"
		return 1
	}
	[ "$(mysql_count market_candles)" -gt 0 ] || {
		log "MySQL: market_candles was not restored"
		return 1
	}
	[ "$(mysql_root "SELECT COUNT(*) FROM financial_scraper.market_tickers WHERE symbol='DRILLEXP'" | tr -d '\r')" = "0" ] || {
		log "MySQL: the row past its retention came back with the restore (post-restore purge missing)"
		return 1
	}
	[ "$(spire_bundle)" = "$bundle_before" ] || {
		log "the SPIRE trust bundle differs: the CA keys were not restored"
		return 1
	}
	risk_admin status | grep -q '"BTCUSDT":"restore_drill"' || {
		log "risk-execution: the kill switch engaged before the backup is off after the restore"
		return 1
	}
	# Events written after the dump too, same hashes.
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
	log "  audit trail restored up to the instant: $(echo "$audit_restored" | json_field count) events" \
		"(sequence $audit_dumped at the dump, $(echo "$audit_restored" | json_field last) restored), same hashes, chain verified"
	# Operator command (issue #322): same checks a real restore gets, read-only.
	log "restore drill: scripts/verify-restore-k8s.sh on the restored data"
	# The run manifest, decrypted in the runner, gives it the row counts of the dump.
	local mdir verify_out comp
	mdir="$(mktemp -d)"
	mkdir "$mdir/manifests"
	echo "$key" | $K -n "$NS" exec -i restore-runner -- sh -c \
		"umask 077 && cat > /tmp/identity && age -d -i /tmp/identity /restore/manifests/manifest_*.json.age; rc=\$?; rm -f /tmp/identity; exit \$rc" \
		>"$mdir/manifests/manifest_drill.json"
	for comp in mysql mongodb-audit; do
		grep "\"component\":\"$comp\"" "$mdir/manifests/manifest_drill.json" | grep -q '"rows":{' || {
			log "the run manifest has no rows for $comp: the row count at the dump failed silently"
			return 1
		}
	done
	verify_out="$(BACKUP_DIR="$mdir" K8S_NAMESPACE="$NS" bash "$ROOT/scripts/verify-restore-k8s.sh" 2>&1)" || {
		log "verify-restore-k8s.sh failed on a correctly restored cluster: $verify_out"
		return 1
	}
	echo "$verify_out" | grep -q "rows (manifest" || {
		log "verify-restore-k8s.sh compared no row counts: $verify_out"
		return 1
	}
	# Negative test: a manifest counting more rows than restored (partial restore) must fail.
	sed -i 's/"audit.audit_events":[0-9]*/"audit.audit_events":999999999/' "$mdir/manifests/manifest_drill.json"
	if BACKUP_DIR="$mdir" K8S_NAMESPACE="$NS" bash "$ROOT/scripts/verify-restore-k8s.sh" >/dev/null 2>&1; then
		log "verify-restore-k8s.sh accepted a table with fewer rows than the manifest"
		return 1
	fi
	rm -rf "$mdir"
	log "  row counts of the manifest compared; a table below the manifest fails"
	# Negative test: one altered audit event must make it fail (then put back).
	local audit_hash
	audit_hash="$(mongo_eval mongodb-audit "const e = db.getSiblingDB('audit').audit_events.find().sort({chainSequence: -1}).limit(1).next(); print(e.dataHash)" | tail -1)"
	mongo_eval mongodb-audit "db.getSiblingDB('audit').audit_events.updateOne({dataHash: '$audit_hash'}, {\$set: {dataHash: 'tampered'}})" >/dev/null
	if K8S_NAMESPACE="$NS" bash "$ROOT/scripts/verify-restore-k8s.sh" >/dev/null 2>&1; then
		log "verify-restore-k8s.sh accepted an altered audit event"
		mongo_eval mongodb-audit "db.getSiblingDB('audit').audit_events.updateOne({dataHash: 'tampered'}, {\$set: {dataHash: '$audit_hash'}})" >/dev/null || true
		return 1
	fi
	mongo_eval mongodb-audit "db.getSiblingDB('audit').audit_events.updateOne({dataHash: 'tampered'}, {\$set: {dataHash: '$audit_hash'}})" >/dev/null
	log "  verify-restore-k8s.sh passes on the restore and fails on an altered audit event"
	# TTL indexes came back with mongorestore (no --noIndexRestore) and purge.
	# audit_events is a hash chain: only its index is checked, never a document.
	local ttl_audit
	ttl_audit="$(mongo_eval mongodb-audit "print(db.getSiblingDB('audit').audit_events.getIndexes().filter((i) => i.expireAfterSeconds === 0).length)" | tail -1)"
	if [ "$ttl_audit" != 1 ]; then
		log "TTL index missing after restore (audit: $ttl_audit)"
		return 1
	fi
	log "  TTL index of audit_events restored"
	# Agents hold SVIDs of the wiped CA until they re-bootstrap (ADR-0065): restart them, or
	# writers cannot mount the Workload API socket.
	drill_record verify_data $((SECONDS - step_started))
	step_started=$SECONDS
	log "restore drill: SPIRE agents re-attested against the restored CA"
	$K -n trading-model-node rollout restart daemonset/spire-agent
	wait_node_agents
	drill_record spire_agents_reattest $((SECONDS - step_started))
	step_started=$SECONDS
	log "restore drill: writers restarted"
	for writer in $MONGO_WRITERS $MYSQL_WRITERS; do
		$K -n "$NS" scale deployment "$writer" --replicas="${replicas[$writer]}"
	done
	for writer in $MONGO_WRITERS $MYSQL_WRITERS; do
		$K -n "$NS" rollout status deployment "$writer" --timeout=300s
	done
	local restored_last
	restored_last="$(audit_chain | json_field last)"
	# New events must extend the restored chain, not start a new one.
	audit_grows last "$restored_last"
	local audit_after
	audit_after="$(audit_chain)"
	audit_intact "$audit_after" "audit-logger broke the chain after the restore" || return 1
	log "  audit-logger extends the restored chain (sequence $(echo "$audit_after" | json_field last))"
	# audit-logger's own verifier (ADR-0027) must agree.
	wait_for 120 '[ -n "$(audit_metric audit_chain_verified_sequence)" ] && ! audit_metric audit_chain_verified_sequence | grep -qx 0'
	audit_metric audit_chain_broken | grep -qvx 0 && {
		log "audit-logger finds the restored chain broken"
		return 1
	}
	log "  audit-logger verified the restored chain up to $(audit_metric audit_chain_verified_sequence | sort -n | tail -1)"
	log "  MongoDB (audit), MySQL and the SPIRE CA restored"
	log "  workloads still get trusted SVIDs: Prometheus scrapes every target over mTLS"
	wait_for 300 prometheus_targets_down
	drill_record verify_services $((SECONDS - step_started))
	$K -n "$NS" delete pod restore-runner --wait=false
	# Budget 1200 s: ~5x the first CI recovery window (252 s), see drill-timings.sh.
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
	$K -n "$NS" get events --field-selector type=Warning --sort-by=.lastTimestamp | tail -40 || true
	for pod in $($K -n "$NS" get pods --no-headers | awk '{split($2, r, "/")} r[1] != r[2] || $3 != "Running" {print $1}'); do
		echo "===== $pod"
		$K -n "$NS" logs "$pod" --all-containers --tail=60 || true
		# Why the last container died (exit code, reason) and what it said.
		$K -n "$NS" describe pod "$pod" | grep -E -A6 "Last State:" || true
		for c in $($K -n "$NS" get pod "$pod" -o jsonpath='{range .status.containerStatuses[?(@.restartCount>0)]}{.name} {end}'); do
			$K -n "$NS" logs "$pod" -c "$c" --previous --tail=30 2>&1 || true
		done
	done
	echo "===== mysql-0 (mysql)"
	$K -n "$NS" logs mysql-0 -c mysql --tail=60 2>&1 | cut -c1-300 || true
	# The databases of pods that look healthy: a restarted member may not serve.
	for pod in mongo-audit-0; do
		echo "===== $pod"
		$K -n "$NS" logs "$pod" -c mongodb --tail=40 2>&1 | cut -c1-300 || true
		echo "----- $pod mongodb-bootstrap"
		$K -n "$NS" logs "$pod" -c mongodb-bootstrap --tail=40 2>&1 | cut -c1-300 || true
		$K -n "$NS" exec "$pod" -c mongodb -- mongosh --quiet --tls --tlsCAFile /keyfile/ca.crt --eval 'JSON.stringify(rs.status())' 2>&1 | cut -c1-600 || true
	done
	echo "===== loki-0 (loki), promtail warnings, loki labels"
	$K -n "$NS" logs loki-0 -c loki --tail=200 2>&1 | cut -c1-300 || true
	$K -n "$NS" logs loki-0 -c loki --previous --tail=100 2>&1 | cut -c1-300 || true
	$K -n trading-model-node logs ds/promtail --tail=200 2>&1 | grep -E "level=(warn|error)" | cut -c1-300 | tail -40 || true
	$K -n "$NS" get --raw /api/v1/namespaces/$NS/services/loki:http/proxy/loki/api/v1/labels 2>&1 || true
	echo "===== spire-server (spire-entries)"
	$K -n "$NS" logs deploy/spire-server -c spire-entries --tail=40 2>&1 || true
	$K -n trading-model-node logs daemonset/spire-agent --tail=40 || true
	# The market data path and the audit trail, even when their pods look healthy (verify checks them).
	for workload in binance-stub financial-scraper-collector financial-scraper audit-logger api-gateway trader-trainer otel-collector; do
		echo "===== deployment/$workload"
		$K -n "$NS" logs "deployment/$workload" --all-containers --tail=80 2>&1 | grep -v 'x509 context' || true
	done
	prometheus_diagnostics
	echo "===== market data in MySQL"
	mysql_root "SELECT 'candles', COUNT(*) FROM financial_scraper.market_candles UNION ALL SELECT 'trades', COUNT(*) FROM financial_scraper.market_trades" 2>&1 || true
	mysql_diagnostics
}

# Which route and status code feed an SLO alert: non-zero 5xx over 1 h, SLI error ratios, firing alerts.
prometheus_diagnostics() {
	echo "===== Prometheus: 5xx by job/path/status (1 h), SLI error ratios, firing alerts"
	local q url="http://localhost:9090/api/v1" row='"\(.metric | to_entries | map("\(.key)=\(.value)") | join(" ")) \(.value[1])"'
	for q in 'sum by (job, path, status) (increase(http_requests_total{status=~"5..",path!~"/ping|/health/ready|/metrics"}[1h]))' \
		'slo:sli_error:ratio_rate5m' 'slo:sli_error:ratio_rate1h'; do
		echo "--- $q"
		$K -n "$NS" exec prometheus-0 -c prometheus -- wget -T 10 -qO- "$url/query?query=$(jq -rn --arg q "$q" '$q | @uri')" 2>&1 |
			jq -r ".data.result[] | select((.value[1] | tonumber) > 0) | $row" 2>&1 | head -40 || true
	done
	echo "--- alerts firing"
	$K -n "$NS" exec prometheus-0 -c prometheus -- wget -T 10 -qO- "$url/alerts" 2>&1 |
		jq -r '.data.alerts[] | select(.state == "firing") | "\(.labels | to_entries | map("\(.key)=\(.value)") | join(" ")) activeAt=\(.activeAt)"' 2>&1 | head -40 || true
}

# What mysqld sees in the pod: which option files it can read, and why not.
mysql_diagnostics() {
	[ "$($K -n "$NS" get pod mysql-0 -o jsonpath='{.status.containerStatuses[?(@.name=="mysql")].ready}' 2>/dev/null)" = "true" ] && return 0
	echo "===== mysql-0 diagnostics"
	$K -n "$NS" get pod mysql-0 -o jsonpath='{.spec.securityContext}{"\n"}{.spec.containers[0].securityContext}{"\n"}{.status.containerStatuses[0].imageID}{"\n"}' || true
	$K -n "$NS" exec mysql-0 -c mysql -- sh -c '
		set -x
		id
		ls -la /etc/my.cnf /etc/mysql /etc/mysql/conf.d/ /usr/share/mysql-8.4/english/errmsg.sys
		cat /etc/my.cnf | grep -v "^#"
		cat /proc/1/cmdline | tr "\0" " "; echo
		env | grep -E "^(HOME|MYSQL_HOME|MYSQL_TEST|USER)=" || true
		mysqld --print-defaults
		my_print_defaults mysqld client
		mysqladmin --print-defaults
		ls -la /var/run/mysqld /var/lib/mysql/mysql.sock
		grep -E " /etc| /usr| / " /proc/mounts
		mysqld --print-defaults; echo "rc=$?"
		mysqld --verbose --help 2>&1 | grep -E "^(basedir|datadir|socket|lc-messages-dir|character-sets-dir) "
		grep -E "^(Seccomp|NoNewPrivs|Cap)" /proc/self/status
		uname -r
	' 2>&1 || true
	# A host AppArmor profile (usr.sbin.mysqld on GitHub runners) confining mysqld shows here.
	$K -n "$NS" exec mysql-0 -c mysql -- cat /proc/1/attr/current 2>&1 || true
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
images | load | cluster | deploy | upgrade | smoke | verify | verify_egress | verify_mongo_ingress | verify_db_ingress | verify_mysql_tls | verify_redis_tls | verify_canary | verify_identity_without_mysql | verify_release | verify_alerts | verify_backup | verify_traces | dump | delete) "$1" ;;
*)
	echo "usage: $0 [all|images|load|cluster|deploy|upgrade|smoke|verify|verify_group <network|observability|backup>|verify_egress|verify_mongo_ingress|verify_db_ingress|verify_mysql_tls|verify_redis_tls|verify_canary|verify_identity_without_mysql|verify_release|verify_alerts|verify_backup|dump|delete]" >&2
	exit 64
	;;
esac
