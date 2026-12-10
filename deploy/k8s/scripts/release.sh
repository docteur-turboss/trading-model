#!/usr/bin/env bash
# The steps of deploy.yml that change or check the cluster, shared with the `k8s`
# CI job (tests/k8s/run-kind.sh), so the path deploy.yml runs is the one CI tests.
# The services are the Helm chart deploy/helm/trading-model (release `trading-model`,
# stored in ConfigMaps: HELM_DRIVER=configmap); the databases, observability and
# SPIRE are the kustomize overlay deploy/k8s/overlays/<env>. kubectl and helm use
# the current context.
#
#   release.sh render <overlay-dir> <registry> <digests-file> [<tag>]
#       Prints the overlay with every first-party image pinned by digest ("<image> <sha256:...>" per line).
#   release.sh apply <ns> < app-scope.yaml
#       Applies the render on stdin without the Redis StatefulSets once they exist (`redis-last`
#       rolls them). All of it on a first deploy, or when REDIS_TLS_MODE changes (issue #2529).
#   release.sh wait-infra <ns>
#       Waits for MySQL and Redis and the client certificates the migration hooks mount.
#   release.sh app <ns> <registry> <digests-file> <env>... [-- <helm args>]
#       helm upgrade --install --atomic --wait of the chart with values.yaml, then values-<env>.yaml
#       of each <env>, the release digests and the signal registry. The hooks run the migrations.
#   release.sh template <registry> <digests-file> <env>... [-- <helm args>]
#       The same chart, rendered (preflight dry-run, cluster prerequisites).
#   release.sh mysql-users <ns> <registry> <digests-file> <env>... [-- <helm args>]
#       The db-migrate-user Job of the chart alone: binds the MySQL users to their client
#       certificates, or recreates them on an empty MySQL (restore).
#   release.sh record-redis <ns> > file | rollback-redis <ns> <file>
#       Revisions of the Redis StatefulSets before a release; back to them after a failure.
#   release.sh redis-last <ns> < app-scope.yaml
#       After `app`: applies the Redis StatefulSets of the render and waits for their rollout (see redis_last).
#   release.sh index-build <ns> <image>
#       Applies the db-index-build Job (ADR-0088) and goes on: the build outlasts the deploy.
#   release.sh apply-secrets <ns> < secret.yaml
#       Applies Secret trading-model-secrets, decrypted from the SOPS file of the overlay, before the migrations.
#   release.sh dry-run <ns> <node-agents-dir> < rendered.yaml
#       Preflight (issue #805): `kubectl apply --dry-run=server` of the overlay and chart render on
#       stdin, cluster scope + node agents with CLUSTER_KUBECONFIG, the rest with the current context
#       (ADR-0041). Nothing is changed; Jobs are left out (the hooks recreate them).
#   release.sh pre-migrate-backup <ns> <job> <environment>
#       MySQL dump from the db-backup CronJob before the migrations, waited for.
#   release.sh schema-check <ns> <migrations-dir>
#       Rollback input of deploy.yml: fails when the live schema has migrations the checkout lacks.
#   release.sh prune-network-policies <ns> < app-scope.yaml
#       Rollback input of deploy.yml: deletes the overlay NetworkPolicies the render lacks.
#   release.sh smoke-test <ns> | verify-market-data <ns> | verify-release <ns> | firing-critical <ns>
#       Post-deploy gates: health of every service, market data back, the release window.
#   release.sh migrate-down <ns> [N|all]
#       Rolls back N migrations (MIGRATE_IMAGE: the db-migrate image that applied them).
#
# GRAFANA_ALLOWED_CIDRS: comma-separated CIDRs; `render` sets them as whitelist-source-range of grafana-ingress (issue #1630).
# DEPLOY_TIMEOUT_FACTOR: integer the timeouts are multiplied by (default 1; a slow
# cluster such as the local kind staging).
set -euo pipefail

FACTOR="${DEPLOY_TIMEOUT_FACTOR:-1}"
[[ $FACTOR =~ ^[1-9][0-9]*$ ]] || {
	echo "release.sh: DEPLOY_TIMEOUT_FACTOR must be a positive integer, got $FACTOR" >&2
	exit 64
}
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../../.." && pwd)"
CHART="$ROOT/deploy/helm/trading-model"
export HELM_DRIVER=configmap

# Redis and its sentinels: the services' credentials (ADR-0047) only work
# against the nodes of their own release.
STATEFULSETS="redis redis-sentinel"

log() { echo "[$(date '+%H:%M:%S')] $*"; }
err() { echo "[$(date '+%H:%M:%S')] ERROR: $*" >&2; }

# Deployments of the chart: the keys of `services` in values.yaml.
deployments() {
	awk '/^services:/ { f = 1; next } /^[^ #]/ { f = 0 } f && /^  [a-z-]+:$/ { sub(/:$/, ""); print $1 }' "$CHART/values.yaml"
}

# Documents of the render on stdin that are (keep=1) or are not (keep=0) a Redis StatefulSet.
redis_statefulsets() {
	awk -v keep="$1" '
	function flush() {
		if (doc != "" && (doc ~ /(^|\n)kind: StatefulSet\n/ && doc ~ /(^|\n)  name: (redis|redis-sentinel)\n/) == keep) { printf "%s%s", sep, doc; sep = "---\n" }
		doc = ""
	}
	/^---[ \t]*$/ { flush(); next }
	{ doc = doc $0 "\n" }
	END { flush() }'
}

live_tls_mode() {
	kubectl get statefulset redis -n "$1" --ignore-not-found \
		-o jsonpath='{.spec.template.spec.containers[?(@.name=="redis")].env[?(@.name=="REDIS_TLS_MODE")].value}'
}

# `partition: 1` (staging-local) would keep redis-0 on `required` (port 0) under clear-text
# sentinels, where its startup probe never passes: it rolls without a failover. redis-sentinel-0
# too: on `required` (clear port closed) no clear-text client of N-1 would reach it.
redis_unpartition() {
	local sts
	for sts in $STATEFULSETS; do
		kubectl patch statefulset "$sts" -n "$1" -p '{"spec":{"updateStrategy":{"rollingUpdate":{"partition":0}}}}' || return 1
	done
}

apply_infra() {
	local ns="$1" render live next
	render="$(cat)"
	# A Job's pod template is immutable: the apply fails on a finished init Job whose template
	# changed (issues #727 and #771). It is idempotent and runs again from the overlay.
	kubectl delete job mongo-audit-users -n "$ns" --ignore-not-found || return 1
	live="$(live_tls_mode "$ns")" || return 1
	next="$(redis_statefulsets 1 <<<"$render" | awk '/name: REDIS_TLS_MODE$/ && !seen { getline; print $2; seen = 1 }')"
	if [ -n "$live" ] && [ "$live" = "$next" ]; then
		redis_statefulsets 0 <<<"$render" | kubectl apply -f -
		return
	fi
	kubectl apply -f - <<<"$render" || return 1
	[ "$live" != required ] || [ "$next" != optional ] || redis_unpartition "$ns"
}
# Tag of the Redis image in the template of statefulset/redis.
redis_tag() {
	local image
	image=$(kubectl get statefulset redis -n "$1" -o jsonpath='{.spec.template.spec.containers[?(@.name=="redis")].image}') || return 1
	image=${image%%@*}
	echo "${image##*:}"
}

# A replica of an older Redis cannot load the RDB of a newer one (8.12 writes v17, unknown to 8.10), yet
# its PING probe passes, so a rolling update would end on a master without its data (issue #3794). When a
# live pod runs a newer Redis than the template (whoever applied it: apply_overlay, redis_last, rollout
# undo, which may already be rolling redis-2), every Redis pod restarts at once from its AOF, then every
# sentinel (none names an old IP), and the replicas sync from the new master.
redis_cold_restart_on_downgrade() {
	local ns="$1" next live
	[ "$(kubectl get statefulset redis -n "$ns" -o jsonpath='{.spec.replicas}')" -gt 1 ] || return 0
	next=$(redis_tag "$ns") || return 1
	for live in $(kubectl get pods -n "$ns" -l app.kubernetes.io/component=redis -o jsonpath='{.items[*].spec.containers[?(@.name=="redis")].image}'); do
		live=${live%%@*} live=${live##*:}
		[ "$live" != "$next" ] && printf '%s\n' "$next" "$live" | sort -V -C || continue
		echo "Redis pod on $live, template $next: all pods restarted from the AOF, no failover"
		kubectl delete pod -n "$ns" -l app.kubernetes.io/component=redis &&
			kubectl delete pod -n "$ns" -l app.kubernetes.io/component=redis-sentinel
		return
	done
}

redis_last() {
	local ns="$1" sts
	# The pods mount Secret redis-tls (ADR-0047), issued from the Certificate the overlay
	# just applied: from a release without Redis TLS they would stay in ContainerCreating (issue #1138).
	kubectl wait --for=condition=Ready certificate/redis-tls -n "$ns" --timeout="$((300 * FACTOR))s" || return 1
	redis_unswap "$ns" || return 1
	redis_statefulsets 1 | kubectl apply -f - || return 1
	redis_cold_restart_on_downgrade "$ns" || return 1
	for sts in $STATEFULSETS; do
		kubectl rollout status "statefulset/$sts" -n "$ns" --timeout="$((300 * FACTOR))s" || return 1
	done
	redis_swap "$ns"
}

# redis-cli in container $3 of Redis pod $2, with the password of its start script (redis-ha.sh).
redis_cli() {
	local ns="$1" pod="$2" container="$3"
	shift 3
	# Redis listens in TLS on 6380 only (port 0), the sentinel calls pass -p 26380.
	[ "$container" != redis ] || set -- -p 6380 "$@"
	kubectl exec "$pod" -n "$ns" -c "$container" -- sh -c 'REDISCLI_AUTH="$REDIS_INTERNAL_PASSWORD" exec redis-cli --tls --cacert /etc/redis-tls/ca.crt --sni redis --raw "$@"' sh "$@"
}

repl_offset() {
	redis_cli "$1" "$2" redis --user ha INFO replication | sed -n 's/^master_repl_offset:\([0-9]*\).*/\1/p'
}

# Makes Redis pod $2 the master once it is a synced replica. The old master holds writes (CLIENT
# PAUSE WRITE) until the replica has them all, the sentinel promotes it (SENTINEL FAILOVER), the old
# master turns replica and resumes: a held write gets READONLY and is published again, none is lost
# (ADR-0090). Only an old master whose `ha` user predates ADR-0090 (NOPERM) fails over unpaused: a
# write it takes before the clients follow the switch (failoverDetector) is lost.
failover_to() {
	local ns="$1" pod="$2" old="redis-$((1 - ${2#redis-}))" ip paused="" waited=0 offset
	ip=$(kubectl get pod "$pod" -n "$ns" -o jsonpath='{.status.podIP}') || return 1
	until [ "$(redis_cli "$ns" redis-sentinel-0 sentinel -p 26380 SENTINEL get-master-addr-by-name mymaster | head -n 1)" = "$ip" ]; do
		# Writes are held 30 passes at most.
		if [ "$waited" -ge $((300 * FACTOR)) ] || { [ -n "$paused" ] && [ $((waited - paused)) -ge 30 ]; }; then
			echo "::error::The sentinel did not make $pod the Redis master in $waited s"
			[ -z "$paused" ] || redis_cli "$ns" "$old" redis --user ha CLIENT UNPAUSE >/dev/null
			return 1
		fi
		# Paused only once the sentinel can promote: replica linked and listed (else NOGOODSLAVE).
		if redis_cli "$ns" "$pod" redis --user ha INFO replication | grep '^master_link_status:up' >/dev/null &&
			redis_cli "$ns" redis-sentinel-0 sentinel -p 26380 SENTINEL replicas mymaster | grep -x "$ip" >/dev/null; then
			# Re-armed each pass; expires by itself if this run dies. Any other answer: next pass.
			case "$(redis_cli "$ns" "$old" redis --user ha CLIENT PAUSE 30000 WRITE 2>&1)" in
			OK)
				paused=${paused:-$waited}
				offset=$(repl_offset "$ns" "$pod")
				[ -n "$offset" ] && [ "$offset" = "$(repl_offset "$ns" "$old")" ] &&
					redis_cli "$ns" redis-sentinel-0 sentinel -p 26380 SENTINEL FAILOVER mymaster
				;;
			*NOPERM*) redis_cli "$ns" redis-sentinel-0 sentinel -p 26380 SENTINEL FAILOVER mymaster ;;
			esac
		fi
		sleep 1
		waited=$((waited + 1))
	done
	[ -n "$paused" ] || return 0
	redis_cli "$ns" "$old" redis --user ha REPLICAOF "$ip" 6380 >/dev/null &&
		redis_cli "$ns" "$old" redis --user ha CLIENT UNPAUSE >/dev/null
}

# staging-local holds its single redis-0 by `partition: 1`: it keeps the template, so the ACL users,
# of an older release (issue #2882). Replaced without stopping the master: redis-1 joins on the new
# template, takes the master role, redis-0 is updated as its replica and takes the role back.
redis_swap() {
	local ns="$1" part replicas upd live next t="--timeout=$((300 * FACTOR))s"
	read -r part replicas upd next <<<"$(kubectl get statefulset redis -n "$ns" -o jsonpath='{.spec.updateStrategy.rollingUpdate.partition} {.spec.replicas} {.status.updateRevision} {.spec.template.spec.containers[?(@.name=="redis")].image}')"
	[ "$part" = 1 ] && [ "$replicas" = 1 ] || return 0
	# redis-sentinel-0, held by `partition: 1` too, would keep the TLS mode of N-1 and, across an
	# optional → required change, never reach the TLS-only redis-1 (NOGOODSLAVE): it rolls first,
	# also when redis-0 is already current (left behind by a partial deploy, issue #3870).
	if [ "$(kubectl get pod redis-sentinel-0 -n "$ns" -o jsonpath='{.metadata.labels.controller-revision-hash}')" != \
		"$(kubectl get statefulset redis-sentinel -n "$ns" -o jsonpath='{.status.updateRevision}')" ]; then
		kubectl patch statefulset redis-sentinel -n "$ns" -p '{"spec":{"updateStrategy":{"rollingUpdate":{"partition":0}}}}' &&
			kubectl rollout status statefulset/redis-sentinel -n "$ns" "$t" &&
			kubectl patch statefulset redis-sentinel -n "$ns" -p '{"spec":{"updateStrategy":{"rollingUpdate":{"partition":1}}}}' || return 1
	fi
	[ "$(kubectl get pod redis-0 -n "$ns" -o jsonpath='{.metadata.labels.controller-revision-hash}')" != "$upd" ] || return 0
	echo "redis-0 runs a template older than $upd: replaced through a Sentinel failover"
	live=$(kubectl get pod redis-0 -n "$ns" -o jsonpath='{.spec.containers[?(@.name=="redis")].image}') || return 1
	live=${live%%@*} next=${next%%@*}
	live=${live##*:} next=${next##*:}
	# A replica cannot load the RDB of a newer Redis (8.12 writes v17, unknown to 8.10): back to an older
	# Redis, redis-0 restarts from its AOF (no RDB preamble) and the sentinels after it, so none names its
	# old IP and it starts cold (redis-ha.sh). Redis is down during the restart.
	if [ "$live" != "$next" ] && printf '%s\n' "$next" "$live" | sort -V -C; then
		echo "redis-0 runs Redis $live, the template $next: restarted with the sentinels, no failover"
		redis_unpartition "$ns" &&
			kubectl delete pod redis-0 -n "$ns" &&
			kubectl delete pod -n "$ns" -l app.kubernetes.io/component=redis-sentinel &&
			kubectl rollout status statefulset/redis -n "$ns" "$t" &&
			kubectl rollout status statefulset/redis-sentinel -n "$ns" "$t" &&
			kubectl patch statefulset redis -n "$ns" -p '{"spec":{"updateStrategy":{"rollingUpdate":{"partition":1}}}}'
		return
	fi
	kubectl patch statefulset redis -n "$ns" -p '{"metadata":{"annotations":{"trading-model/redis-swap":"1"}},"spec":{"replicas":2}}' &&
		kubectl rollout status statefulset/redis -n "$ns" "$t" &&
		failover_to "$ns" redis-1 &&
		kubectl patch statefulset redis -n "$ns" -p '{"spec":{"updateStrategy":{"rollingUpdate":{"partition":0}}}}' &&
		kubectl rollout status statefulset/redis -n "$ns" "$t" &&
		redis_unswap "$ns" &&
		kubectl rollout status statefulset/redis -n "$ns" "$t" &&
		# The sentinel would keep the IPs of the replaced pods in its replica list.
		redis_cli "$ns" redis-sentinel-0 sentinel -p 26380 SENTINEL RESET mymaster >/dev/null
}

# Ends a swap (annotation trading-model/redis-swap), also one a stopped run left with the master on
# redis-1: the apply or a rollout undo would restart it first, and one sentinel (quorum 2) never
# fails over by itself. redis-0 takes the master role back, then one pod and `partition: 1`.
redis_unswap() {
	[ "$(kubectl get statefulset redis -n "$1" --ignore-not-found -o jsonpath='{.metadata.annotations.trading-model/redis-swap}')" = 1 ] || return 0
	failover_to "$1" redis-0 &&
		kubectl patch statefulset redis -n "$1" -p '{"metadata":{"annotations":{"trading-model/redis-swap":null}},"spec":{"replicas":1,"updateStrategy":{"rollingUpdate":{"partition":1}}}}'
}

# Helm arguments of `app` and `template`: values-<env>.yaml of each argument up to `--`,
# the digests of the release, the signal registry; what follows `--` is passed as is.
helm_args() {
	local registry="$1" digests="$2" values
	shift 2
	[ -s "$digests" ] || {
		echo "release.sh: no image digest in $digests" >&2
		return 1
	}
	values="$(mktemp)"
	{
		echo "image: {registry: $registry}"
		echo "digests:"
		awk '{ print "  " $1 ": \"" $2 "\"" }' "$digests"
	} >"$values"
	HELM_ARGS=(--timeout "$((20 * FACTOR))m" --set "timeoutFactor=$FACTOR" -f "$CHART/values.yaml")
	while [ $# -gt 0 ] && [ "$1" != -- ]; do
		HELM_ARGS+=(-f "$CHART/values-$1.yaml")
		shift
	done
	[ $# -eq 0 ] || shift
	HELM_ARGS+=(-f "$values" --set-file "signalRegistry=$ROOT/services/financial-scraper/src/config/signal-registry.json" "$@")
}

# A failed upgrade (hook, rollout, timeout) is rolled back by --atomic to the previous revision.
app() {
	local ns="$1" first=()
	shift
	helm_args "$@" || return 1
	# shortcut: the first Helm deploy adopts the objects the kustomize releases applied (--take-ownership),
	# without --atomic: a failed install would uninstall what it adopted. Remove after the first Helm release.
	helm status trading-model -n "$ns" >/dev/null 2>&1 || first=(--take-ownership)
	[ ${#first[@]} -gt 0 ] || first=(--atomic)
	helm upgrade --install trading-model "$CHART" -n "$ns" --wait "${first[@]}" "${HELM_ARGS[@]}"
}

template() {
	helm_args "$@" || return 1
	helm template trading-model "$CHART" "${HELM_ARGS[@]}"
}

wait_infra() {
	local ns="$1" sts cert t="--timeout=$((300 * FACTOR))s"
	for sts in mysql $STATEFULSETS; do
		kubectl rollout status "statefulset/$sts" -n "$ns" "$t" || return 1
	done
	# Mounted by the migration hooks (issue #767) and the bus clients (ADR-0047). Waits on the
	# Certificate (cert-manager object), not on its Secret: deploy-app does not read them (issue #2791).
	for cert in mysql-client-root mysql-client-migrator mysql-client-retention redis-tls; do
		kubectl wait --for=condition=Ready "certificate/$cert" -n "$ns" "$t" || return 1
	done
}

# Last of the migrations: the indexes are not needed to serve, so no deploy waits for them;
# a build still running is left alone.
index_build() {
	local ns="$1" image="$2"
	if [ -n "$(kubectl get job db-index-build -n "$ns" -o jsonpath='{.status.active}' --ignore-not-found)" ]; then
		echo "db-index-build is still running: left alone"
		return 0
	fi
	kubectl delete job db-index-build -n "$ns" --ignore-not-found
	sed "s#ghcr.io/trading-model/db-migrate:latest#$image#" "$ROOT/deploy/k8s/jobs/index-build-job.yaml" | kubectl apply -n "$ns" -f -
}

apply_secrets() {
	kubectl apply -n "$1" -f - || return 1
	# shortcut: a release before SOPS had the Secret written by a controller that owns it, and deleting
	# that owner would garbage-collect it. Remove once every environment runs a SOPS release.
	[ -z "$(kubectl get secret trading-model-secrets -n "$1" -o jsonpath='{.metadata.ownerReferences}')" ] ||
		kubectl patch secret trading-model-secrets -n "$1" --type=json -p '[{"op":"remove","path":"/metadata/ownerReferences"}]'
}

# The manifests name the images ghcr.io/trading-model/<image>: a wrapper
# kustomization next to the overlay rewrites them to <registry>/<image>@digest.
# A release tag (X.Y.Z) also moves the runbook_url links from blob/main/ to blob/vX.Y.Z/
# (issue #939); the sources and the compose/K8s comparison keep main.
render() {
	local overlay="$1" registry="$2" digests="$3" tag="${4:-}" img digest ref=main
	[[ "$tag" =~ ^[0-9]+\.[0-9]+\.[0-9]+ ]] && ref="v$tag"
	local wrapper
	wrapper="$(dirname "$overlay")/.deploy-$(basename "$overlay")"
	[ -s "$digests" ] || {
		echo "release.sh: no image digest in $digests" >&2
		return 1
	}
	mkdir -p "$wrapper"
	{
		echo "apiVersion: kustomize.config.k8s.io/v1beta1"
		echo "kind: Kustomization"
		echo "resources:"
		echo "  - ../$(basename "$overlay")"
		echo "images:"
		while read -r img digest; do
			echo "  - name: ghcr.io/trading-model/$img"
			echo "    newName: $registry/$img"
			echo "    digest: $digest"
		done <"$digests"
		if [ -n "${GRAFANA_ALLOWED_CIDRS:-}" ]; then
			echo "patches:"
			echo "  - target: {kind: Ingress, name: grafana-ingress}"
			echo "    patch: |-"
			echo "      - {op: add, path: /metadata/annotations/nginx.ingress.kubernetes.io~1whitelist-source-range, value: \"$GRAFANA_ALLOWED_CIDRS\"}"
		fi
	} >"$wrapper/kustomization.yaml"
	# jobs/ packages scripts/backup-k8s.sh from outside its directory: the default
	# load restrictor rejects it and kubectl apply -k cannot relax it.
	# Rendered to a file first: a piped kustomize that dies leaves sed with a broken pipe (run 43321359421).
	local rendered
	rendered="$(mktemp)"
	kubectl kustomize --load-restrictor LoadRestrictionsNone "$wrapper" >"$rendered" || { rm -f "$rendered"; return 1; }
	sed "s#/trading-model/blob/main/#/trading-model/blob/$ref/#g" "$rendered"
	rm -f "$rendered"
}

# Without `bind`, the server refuses a RoleBinding whose Role is not persisted yet: a new
# Role is dry-run (its rights are checked), its binding is left to the deploy.
dry_run_apply() {
	local roles
	roles=$(kubectl get roles -n "$1" -o name) || return 1
	awk -v roles=" $(echo $roles) " '
function flush() {
	if (kind == "Role" && !index(roles, "/" name " ")) added[name] = 1
	if (kind == "RoleBinding" && (ref in added)) print "::notice::RoleBinding " name " not dry-run: its Role is new" > "/dev/stderr"
	else if (doc != "" && !(kind == "Job")) { printf "%s%s", sep, doc; sep = "---\n" }
	doc = ""; kind = ""; name = ""; ref = ""
}
/^[^ -]/ { inref = /^roleRef:/ }
inref && /^  name:[ \t]/ { ref = $2 }
/^---[ \t]*$/ { flush(); next }
/^kind:[ \t]/ && kind == "" { kind = $2 }
/^  name:[ \t]/ && name == "" { name = $2 }
{ doc = doc $0 "\n" }
END { flush() }
' | kubectl apply --dry-run=server -n "$1" -f -
}

# Server-side dry-run of what "Apply cluster-scope objects", "Apply SPIFFE node
# components" and "Apply the overlay" send, each with its own identity: admission,
# schemas, immutable fields and RBAC are checked by the API server, nothing is
# persisted. The init Jobs are left out: the real deploy deletes them first.
dry_run() {
	local ns="$1" agents="$2" rendered split out
	: "${CLUSTER_KUBECONFIG:?release.sh dry-run: CLUSTER_KUBECONFIG must name the deploy-cluster kubeconfig}"
	split="$ROOT/scripts/split-cluster-scope.sh"
	rendered="$(cat)"
	[ -n "$rendered" ] || {
		echo "release.sh: no manifest on stdin" >&2
		return 64
	}
	echo "Cluster-scope objects (deploy-cluster):"
	bash "$split" cluster <<<"$rendered" | KUBECONFIG="$CLUSTER_KUBECONFIG" kubectl apply --dry-run=server -f -
	echo "SPIFFE node components (deploy-cluster):"
	agents="$(kubectl kustomize "$agents")"
	KUBECONFIG="$CLUSTER_KUBECONFIG" dry_run_apply "$(sed -n '/^  namespace: /{s///p;q}' <<<"$agents")" <<<"$agents"
	# Only NotFound means "first deploy": Forbidden or an unreachable API fails.
	if ! out=$(KUBECONFIG="$CLUSTER_KUBECONFIG" kubectl get namespace "$ns" -o name 2>&1); then
		grep -q NotFound <<<"$out" || {
			echo "$out" >&2
			return 1
		}
		echo "::warning::Namespace $ns does not exist yet (first deploy): the application part is not dry-run, the deploy creates it"
		return 0
	fi
	echo "Overlay and chart (deploy-app):"
	bash "$split" app <<<"$rendered" | dry_run_apply "$ns"
}

# A destructive migration cannot be undone by migrate-down or the rollback: this dump is the restore point.
# The Job runs the CronJob template of release N-1 (not applied yet): outside production its off-site
# copy may not work with this cluster's store (region fix of #2336, issue #2724), so it stays local.
pre_migrate_backup() {
	local ns="$1" job="$2" env="$3" filter=.
	if ! kubectl get statefulset mysql -n "$ns" >/dev/null 2>&1; then
		echo "First deploy: MySQL not there yet, no backup"
		return 0
	fi
	# The job needs the age recipients and the off-site Secret (BACKUP_REQUIRE_*): production
	# was checked before; elsewhere a missing one skips the backup instead of blocking the deploy.
	if [ "$env" != production ] && ! { kubectl get configmap backup-encryption -n "$ns" &&
		kubectl get secret trading-model-backup-s3 -n "$ns"; } >/dev/null 2>&1; then
		echo "::warning::$env has no backup-encryption ConfigMap or trading-model-backup-s3 Secret: pre-migration backup skipped"
		return 0
	fi
	# An env entry wins over envFrom; METRICS_FILE keeps the daily job's metrics.
	[ "$env" = production ] || filter='{BACKUP_S3_BUCKET: "", BACKUP_REQUIRE_OFFSITE: "false", METRICS_FILE: "/tmp/premigrate.prom"} as $o
		| .spec.template.spec.containers |= map(if .name == "backup"
			then .env = [(.env // [])[] | select($o[.name] == null)] + [$o | to_entries[] | {name: .key, value}] else . end)'
	kubectl create job "$job" --from=cronjob/db-backup -n "$ns" --dry-run=client -o json |
		sed 's/--components [a-z,]*/--components mysql/' | jq "$filter" |
		kubectl apply -n "$ns" -f - || return 1
	bash "$ROOT/deploy/k8s/scripts/wait-job.sh" "$ns" "$job" 1800 || return 1
	{
		echo "MySQL backup finished at $(date -u +%Y-%m-%dT%H:%M:%SZ) (job $job): restore point for restore-k8s.sh --until"
		[ "$env" = production ] || echo "$env: this restore point is local only (volume backup-data), not copied off-site"
	} >>"${GITHUB_STEP_SUMMARY:-/dev/null}"
}

schema_check() {
	local ns="$1" dir="$2" applied unknown
	kubectl get statefulset mysql -n "$ns" >/dev/null 2>&1 || return 0
	applied=$(kubectl exec mysql-0 -n "$ns" -c mysql -- sh -c 'MYSQL_PWD="$MYSQL_ROOT_PASSWORD" mysql -uroot -N -e "SELECT id FROM financial_scraper._migrations"') || return 1
	unknown=$(comm -23 <(tr -d '\r' <<<"$applied" | sort) <(cd "$dir" && ls | sed -n 's/\.up\.sql$//p' | sort))
	[ -z "$unknown" ] || {
		echo "::error::rollback refused: the live schema is newer than this release, it does not know: $(tr '\n' ' ' <<<"$unknown")(migrations are never undone automatically)" >&2
		return 1
	}
}

# Those of the chart are left to Helm.
prune_network_policies() {
	local ns="$1" keep
	keep=$(kubectl apply --dry-run=client --output=name -f - | grep '^networkpolicy' | sort) || return 1
	comm -13 <(echo "$keep") <(kubectl get networkpolicies -n "$ns" -l app.kubernetes.io/part-of=trading-model -o json |
		jq -r '.items[] | select(.metadata.annotations["meta.helm.sh/release-name"] == null) | "networkpolicy.networking.k8s.io/" + .metadata.name' | sort) |
		xargs -r kubectl delete -n "$ns"
}

# Revisions of the Redis StatefulSets before the release ("<sts> <ControllerRevision>"): the
# chart rolls back through Helm, Redis through `rollback-redis`.
record_redis() {
	local sts
	for sts in $STATEFULSETS; do
		echo "$sts $(kubectl get statefulset "$sts" -n "$1" --ignore-not-found -o jsonpath='{.status.updateRevision}')"
	done
}

# Every Redis StatefulSet the release changed back to its recorded revision, then waited for.
rollback_redis() {
	local ns="$1" sts rev n failed=0
	redis_unswap "$ns" || {
		echo "::error::redis-0 did not take the master role back from redis-1: Redis left as is"
		return 1
	}
	while read -r sts rev; do
		[ -n "$rev" ] && [ "$rev" != "$(kubectl get statefulset "$sts" -n "$ns" -o jsonpath='{.status.updateRevision}')" ] || continue
		n=$(kubectl get controllerrevision "$rev" -n "$ns" -o jsonpath='{.revision}') &&
			kubectl rollout undo "statefulset/$sts" -n "$ns" --to-revision="$n" || failed=1
	done <"$2"
	[ "$(live_tls_mode "$ns")" != optional ] || redis_unpartition "$ns" || failed=1
	redis_cold_restart_on_downgrade "$ns" || failed=1
	for sts in $STATEFULSETS; do
		kubectl rollout status "statefulset/$sts" -n "$ns" --timeout="$((300 * FACTOR))s" || failed=1
	done
	return "$failed"
}

# The db-migrate-user Job of the chart alone: binds the MySQL users to their client certificates
# once mysql-0 serves the cert-manager certificate, or recreates them on an empty MySQL (restore).
mysql_users() {
	local ns="$1"
	shift
	local job
	job="$(template "$@" | awk '/^---/ { if (doc ~ /\n  name: db-migrate-user\n/) print doc; doc = ""; next } { doc = doc $0 "\n" }
		END { if (doc ~ /\n  name: db-migrate-user\n/) print doc }' | sed '/helm.sh\/hook/d')" || return 1
	[ -n "$job" ] || return 1
	kubectl delete job db-migrate-user -n "$ns" --ignore-not-found &&
		kubectl apply -n "$ns" -f - <<<"$job" &&
		bash "$ROOT/deploy/k8s/scripts/wait-job.sh" "$ns" db-migrate-user "$((180 * FACTOR))"
}

# GET https URL $3 from container $2 of $1 with the pod's own SVID (node: the images ship no curl).
svid_get() {
  kubectl exec -n "$NAMESPACE" "$1" -c "$2" -- \
    node -e 'const f=require("fs"),d="/run/spire/svid/";require("https").get(process.argv[1],{cert:f.readFileSync(d+"svid.pem"),key:f.readFileSync(d+"svid_key.pem"),rejectUnauthorized:false},r=>{r.pipe(process.stdout);process.exitCode=r.statusCode<300?0:1}).on("error",()=>process.exit(1))' "$3"
}

cmd_migrate_down() {
  local count="${1:-1}"

  # No default: `latest` may lack the .down.sql of the migrations to roll back.
  : "${MIGRATE_IMAGE:?set it to the db-migrate image (digest) of the release that applied the migrations}"

  if [[ "$count" != "all" && ! "$count" =~ ^[1-9][0-9]*$ ]]; then
    err "Invalid rollback count: $count (use a positive integer or 'all')"
    exit 1
  fi

  log "Preparing database rollback (count=$count)..."

  # ROLLBACK_COUNT lives in its own ConfigMap, required by the job.
  kubectl create configmap migration-rollback -n "$NAMESPACE" \
    --from-literal=ROLLBACK_COUNT="$count" \
    --dry-run=client -o yaml | kubectl apply -f -

  # Clean up any previous down job.
  kubectl delete job -n "$NAMESPACE" db-migrate-down --ignore-not-found &>/dev/null || true

  log "Starting migration rollback job..."
  # activeDeadlineSeconds follows the wait-job.sh timeout (DEPLOY_TIMEOUT_FACTOR, issue #760).
  sed -e "s#ghcr.io/trading-model/db-migrate:latest#${MIGRATE_IMAGE}#" \
    "$ROOT/deploy/k8s/jobs/migration-job-down.yaml" |
    awk -v f="${DEPLOY_TIMEOUT_FACTOR:-1}" '/^ *activeDeadlineSeconds: *[0-9]+ *$/ { sub(/[0-9]+ *$/, $2 * f) } 1' |
    kubectl apply -n "$NAMESPACE" -f -

  log "Waiting for migration rollback to complete..."
  bash "$ROOT/deploy/k8s/scripts/wait-job.sh" "$NAMESPACE" db-migrate-down 180

  log "Migration rollback complete."
  kubectl logs -n "$NAMESPACE" job/db-migrate-down --tail=20 2>/dev/null
}

API_CHECK_PATH="/v1/trader-trainer/training-status"

# Authenticated GET of API_CHECK_PATH through edge-proxy with the key of Secret gateway-canary-key
# (deploy.yml, GitHub environment secret GATEWAY_CANARY_KEY: the secret part of a gateway API key,
# so deploy-app need not read trading-model-secrets, issue #2791). Prints the key on success
# (verify-release reuses it); logs go to stderr. Shared by smoke-test and verify-release.
api_check() {
  local key code
  key="$(kubectl get secret -n "$NAMESPACE" gateway-canary-key -o jsonpath='{.data.GATEWAY_CANARY_KEY}' | base64 -d)"
  if [[ -z "$key" ]]; then
    err "  ✗ no gateway API key in Secret gateway-canary-key (GATEWAY_CANARY_KEY)"
    return 1
  fi
  # The key goes through stdin, never on a command line or in a log.
  code="$(printf '%s' "$key" | kubectl exec -i -n "$NAMESPACE" deployment/api-gateway -c api-gateway -- \
    node -e 'let k="";process.stdin.on("data",d=>k+=d).on("end",()=>require("http").get(process.argv[1],{headers:{"x-api-key":k}},r=>{console.log(r.statusCode);r.resume()}).on("error",()=>console.log("000")))' "http://edge-proxy:8080${API_CHECK_PATH}")" || code="000"
  if [[ "$code" != "200" ]]; then
    err "  ✗ GET ${API_CHECK_PATH} through edge-proxy with the key of Secret gateway-canary-key answered ${code}, expected 200"
    return 1
  fi
  log "  ✓ API through edge-proxy: 200" >&2
  printf '%s' "$key"
}

cmd_smoke_test() {
  log "Running smoke tests..."

  local services=() svc
  for svc in $(deployments); do
    [[ $svc == edge-proxy ]] && services+=("$svc:http://$svc:8080/health/ready") || services+=("$svc:https://$svc:3000/health/ready")
  done

  local failed=0
  for entry in "${services[@]}"; do
    local name="${entry%%:*}"
    local url="${entry#*:}"
    # SMOKE_SKIP: services absent from the release being checked (rollback test of tests/k8s/run-kind.sh)
    [[ " ${SMOKE_SKIP:-} " == *" $name "* ]] && continue

    # Up to 12 answers, 5 s apart: one slow Redis connect just after the rollout is not a
    # failed release (run 43367462523), and Redis now rolls last, right before this test:
    # its Sentinel clients need time to resolve the master again (run 43634583251).
    # Each answer within 5 s: a NetworkPolicy drop otherwise waits out the TCP connect (~2 min, issue #3070).
    local code="" try
    for try in $(seq 1 12); do
      # node, not curl: the service images (node alpine) ship no curl.
      code=$(kubectl exec -n "$NAMESPACE" deployment/api-gateway -c api-gateway -- \
        node -e 'const f=require("fs"),d="/run/spire/svid/";require(process.argv[1].split(":")[0]).get(process.argv[1],{cert:f.readFileSync(d+"svid.pem"),key:f.readFileSync(d+"svid_key.pem"),rejectUnauthorized:false,timeout:5000},r=>{r.pipe(process.stdout);process.exitCode=r.statusCode<300?0:1}).on("timeout",()=>process.exit(1)).on("error",()=>process.exit(1))' "$url" >/dev/null 2>&1 && echo 200 || true)
      [[ "$code" == "200" || "$try" -eq 12 ]] && break
      sleep 5
    done
    if [[ "$code" == "200" ]]; then
      log "  ✓ $name is healthy"
    else
      err "  ✗ $name is NOT healthy"
      failed=$((failed + 1))
    fi
  done

  # Every Redis node must know each bus user (redis-ha.sh bus_user): a node on an older template
  # lacks the newer ones while every readiness probe stays green (issue #2882).
  local users="" user pod
  for user in $(sed -n 's/^\tbus_user \([a-z-]*\) .*/\1/p' "$ROOT/deploy/k8s/infra/redis-ha.sh"); do
    [[ " ${SMOKE_SKIP:-} " == *" $user "* ]] || users+=" $user"
  done
  for pod in $(kubectl get pods -n "$NAMESPACE" -l app.kubernetes.io/component=redis -o name); do
    # shellcheck disable=SC2016,SC2086 # expanded in the pod; one argument per user
    if kubectl exec -n "$NAMESPACE" "$pod" -c redis -- sh -c 'for u; do eval "p=\${REDIS_$(echo "$u" | tr a-z- A-Z_)_PASSWORD:-}"; [ "$(REDISCLI_AUTH="$p" redis-cli --tls --cacert /etc/redis-tls/ca.crt --sni redis -p 6380 --user "$u" PING 2>&1)" = PONG ] || { echo "bus user $u refused"; exit 1; }; done' sh $users; then
      log "  ✓ ${pod#pod/} accepts the bus users:$users"
    else
      err "  ✗ ${pod#pod/} refuses a bus user: restart it on the current template (redis-last)"
      failed=$((failed + 1))
    fi
  done

  api_check >/dev/null || failed=$((failed + 1))

  if [[ "$failed" -eq 0 ]]; then
    log "All smoke tests passed!"
  else
    err "$failed service(s) failed smoke tests."
    exit 1
  fi
}

# ADR-0057: the collector Lease passes from the old pod to the new one during
# the rollout (a gap of seconds); this checks the result. Success is the new
# pod persisting candles again (fs_candles_persisted_total > 0: the
# counter starts at 0 in a new pod, and MarketDataStale watches its increase).
# MARKET_DATA_RECOVERY_TIMEOUT seconds (default 600); on timeout exit 1, or only
# warn with MARKET_DATA_RECOVERY_MODE=warn.
cmd_verify_market_data() {
  local timeout="${MARKET_DATA_RECOVERY_TIMEOUT:-600}" mode="${MARKET_DATA_RECOVERY_MODE:-fail}"
  local deadline=$((SECONDS + timeout)) persisted="" metrics="" last_err="no attempt made"
  log "Waiting up to ${timeout}s for the collector to persist candles..."
  while [[ "$SECONDS" -lt "$deadline" ]]; do
    if metrics="$(svid_get deployment/financial-scraper-collector financial-scraper-collector https://localhost:3000/metrics 2>&1)"; then
      persisted="$(printf '%s\n' "$metrics" | awk '/^fs_candles_persisted_total/ {s += $NF} END {print s + 0}')"
      last_err="no fs_candles_persisted_total candle yet (0 persisted)"
    else
      persisted=0
      last_err="/metrics unreadable: ${metrics}"
    fi
    if [[ "${persisted:-0}" -gt 0 ]]; then
      log "Collector persisted ${persisted} candle(s): market data is flowing again."
      return 0
    fi
    sleep 10
  done
  if [[ "$mode" == "warn" ]]; then
    echo "::warning::Collector persisted no candle within ${timeout}s after the release: ${last_err} (runbook-market-data-stale.md)"
    return 0
  fi
  err "Collector persisted no candle within ${timeout}s after the release: ${last_err} (runbook-market-data-stale.md)."
  exit 1
}

# Query `$1` (URL-encoded PromQL) on the in-cluster Prometheus; prints the JSON
# answer. Fails when Prometheus does not answer: a missing signal is not a pass.
prom_query() {
  kubectl exec -n "$NAMESPACE" prometheus-0 -c prometheus -- \
    wget -qO- "http://localhost:9090/api/v1/query?query=$1"
}

# Candles persisted in the last 15 min (0 when the series is absent).
fresh_candles() {
  prom_query 'sum%28increase%28fs_candles_persisted_total%5B15m%5D%29%29' | jq -r '.data.result[0].value[1] // "0"'
}

# Critical alerts firing now, one line each: every label as sorted compact JSON,
# so two alerts of the same name never share a line. $1 = extra label matchers (URL-encoded).
critical_alerts() {
  local alerts global='"alertname":"KillSwitchEngaged".*"scope":"global"'
  alerts="$(prom_query "ALERTS%7Balertstate%3D%22firing%22%2Cseverity%3D%22critical%22${1}%7D" \
    | jq -cS '.data.result[].metric | del(.__name__, .alertstate)')" || return 1
  # A new environment (or a lost volume) starts with the global switch on for
  # state_missing (ADR-0064 §5): the operator re-arms it, a rollback cannot, so never block on it.
  if grep -q "$global" <<<"$alerts" && [[ "$(risk_global_reason)" == "state_missing" ]]; then
    log "  - KillSwitchEngaged (global, state_missing): not blocking, re-arm after checking (runbook-risk-execution)" >&2
    alerts="$(grep -v "$global" <<<"$alerts" || true)"
  fi
  [[ -z "$alerts" ]] || printf '%s\n' "$alerts"
}

# Reason of the global kill switch of risk-execution (GET /admin/status with its
# own SVID, from its pod); empty when off or unreachable.
risk_global_reason() {
  svid_get deployment/risk-execution risk-execution https://localhost:3000/admin/status \
    | jq -r '.killSwitch.global // empty' || true
}

# critical_alerts lines (stdin) as one readable list: name{label=value, ...},...
alert_names() {
  jq -rs 'map(.alertname + (del(.alertname, .severity) | to_entries | map("\(.key)=\(.value)") | join(", ") | if . == "" then "" else "{\(.)}" end)) | unique | join(",")'
}

# One pass of the post-deploy functional checks (see cmd_verify_release).
# $1 = 1 when a missing market-data signal must fail now (last pass or data
# already seen once), 0 while the first scrape may still be pending.
release_checks_once() {
  local strict="$1" key code critical fresh

  key="$(api_check)" || return 1
  local path="$API_CHECK_PATH"

  # Optional: the real ingress host, once defined (VERIFY_EXTERNAL_URL=https://host).
  if [[ -n "${VERIFY_EXTERNAL_URL:-}" ]]; then
    code="$(printf 'x-api-key: %s\n' "$key" | curl -s -o /dev/null -w '%{http_code}' -H @- "${VERIFY_EXTERNAL_URL%/}${path}")" || code="000"
    if [[ "$code" != "200" ]]; then
      err "  ✗ external ${VERIFY_EXTERNAL_URL%/}${path} answered ${code}, expected 200"
      return 1
    fi
    log "  ✓ API through the external ingress: 200"
  fi

  # VERIFY_REQUIRE_FRESH_DATA=false (staging): missing market data only warns
  # there (ADR-0042, verify-market-data), so skip the data check and MarketDataStale.
  local ignored='%2Calertname!%3D%22Watchdog%22'
  if [[ "${VERIFY_REQUIRE_FRESH_DATA:-true}" == "false" ]]; then
    ignored+='%2Calertname!%3D%22MarketDataStale%22'
    log "  - market data not checked (VERIFY_REQUIRE_FRESH_DATA=false)"
  else
    fresh="$(fresh_candles)" || return 1
    # Strict pass: a scrape cycle runs every minute and Prometheus needs two
    # samples for increase(), so give the first ones up to 3 min to show up.
    local tries=0
    while [[ "$strict" == "1" ]] && ! awk -v v="$fresh" 'BEGIN { exit !(v > 0) }' && (( tries++ < 6 )); do
      log "  … no candle counted yet (${fresh}), retrying in 30s"
      sleep 30
      fresh="$(fresh_candles)" || return 1
    done
    if awk -v v="$fresh" 'BEGIN { exit !(v > 0) }'; then
      log "  ✓ market data: ${fresh%.*} candles persisted in the last 15 min"
      FRESH_SEEN=1
    elif [[ "$strict" == "1" ]]; then
      err "  ✗ no candle persisted in the last 15 min"
      return 1
    else
      log "  … no market data persisted yet"
    fi
  fi

  critical="$(critical_alerts "$ignored")" || return 1
  # Alerts already firing before the deploy (deploy.yml records them in
  # VERIFY_BASELINE_FILE) are reported, not blocking: a rollback cannot clear them.
  if [[ -n "$critical" && -s "${VERIFY_BASELINE_FILE:-}" ]]; then
    local before same='([.alertname, .job]) as $k | any($b[]; [.alertname, .job] == $k)'
    # Same alertname + job = same alert: other labels (instance, pod, run...) change between runs.
    critical="$(jq -cS 'del(.run)' <<<"$critical")" || return 1
    before="$(jq -c --slurpfile b "$VERIFY_BASELINE_FILE" "select($same)" <<<"$critical" | alert_names)" || return 1
    [[ -n "$before" ]] && log "  - firing before the deploy, not blocking: ${before}"
    critical="$(jq -c --slurpfile b "$VERIFY_BASELINE_FILE" "select($same | not)" <<<"$critical")" || return 1
  fi
  if [[ -n "$critical" ]]; then
    err "  ✗ critical alert(s) firing: $(alert_names <<<"$critical")"
    return 1
  fi
  log "  ✓ no critical alert firing"
}

# Functional gate after smoke-test: an API call through edge-proxy with a
# gateway key, fresh market data, no critical alert (Watchdog excluded), all
# repeated every VERIFY_INTERVAL_SECONDS (default 60) over VERIFY_WINDOW_SECONDS
# (default 600; 0 = one pass). Any failed pass fails the command, so deploy.yml
# rolls back. Market data may be missing until its first sighting, but must be
# there on the last pass and never disappear after.
cmd_verify_release() {
  local window="${VERIFY_WINDOW_SECONDS:-600}" interval="${VERIFY_INTERVAL_SECONDS:-60}"
  local deadline=$(( SECONDS + window )) last=0
  FRESH_SEEN=0
  log "Verifying the release for ${window}s (every ${interval}s)..."
  while :; do
    (( SECONDS + interval >= deadline )) && last=1
    release_checks_once "$(( last || FRESH_SEEN ))" || { err "Release verification failed."; exit 1; }
    [[ "$last" -eq 1 ]] && break
    sleep "$interval"
  done
  log "Release verified."
}

usage() {
	sed -n '/^#   release.sh/,/^#$/p' "$0" >&2
	exit 64
}

[ $# -ge 1 ] || usage
cmd="$1"
shift
case "$cmd" in
deployments) deployments ;;
render) [ $# -ge 3 ] || usage; render "$@" ;;
apply) [ $# -eq 1 ] || usage; apply_infra "$1" ;;
wait-infra) [ $# -eq 1 ] || usage; wait_infra "$1" ;;
app) [ $# -ge 4 ] || usage; app "$@" ;;
template) [ $# -ge 3 ] || usage; template "$@" ;;
mysql-users) [ $# -ge 4 ] || usage; mysql_users "$@" ;;
redis-last) [ $# -eq 1 ] || usage; redis_last "$1" ;;
record-redis) [ $# -eq 1 ] || usage; record_redis "$1" ;;
rollback-redis) [ $# -eq 2 ] || usage; rollback_redis "$1" "$2" ;;
index-build) [ $# -eq 2 ] || usage; index_build "$1" "$2" ;;
apply-secrets) [ $# -eq 1 ] || usage; apply_secrets "$1" ;;
dry-run) [ $# -eq 2 ] || usage; dry_run "$1" "$2" ;;
pre-migrate-backup) [ $# -eq 3 ] || usage; pre_migrate_backup "$@" ;;
schema-check) [ $# -eq 2 ] || usage; schema_check "$1" "$2" ;;
prune-network-policies) [ $# -eq 1 ] || usage; prune_network_policies "$1" ;;
smoke-test | verify-market-data | verify-release | firing-critical | migrate-down)
	[ $# -ge 1 ] || usage
	NAMESPACE="$1"
	shift
	case "$cmd" in
	smoke-test) cmd_smoke_test ;;
	verify-market-data) cmd_verify_market_data ;;
	verify-release) cmd_verify_release ;;
	firing-critical) critical_alerts '%2Calertname!%3D%22Watchdog%22' | sort -u ;;
	migrate-down) cmd_migrate_down "${1:-1}" ;;
	esac
	;;
*) usage ;;
esac
