#!/usr/bin/env bash
# The steps of deploy.yml that change or check the cluster, shared with the `k8s`
# CI job (tests/k8s/run-kind.sh), so the path deploy.yml runs is the one CI tests.
# The services are the Helm chart deploy/helm/trading-model (release `trading-model`,
# stored in ConfigMaps: HELM_DRIVER=configmap); the databases and observability
# are the kustomize overlay deploy/k8s/overlays/<env>, plus the observability charts
# it renders with `helm template`. kubectl and helm use the current context.
#
#   release.sh render <overlay-dir> <registry> <digests-file> [<tag>]
#       Prints the overlay with every first-party image pinned by digest ("<image> <sha256:...>" per line),
#       then the observability charts (deploy/k8s/infra/*-values.yaml, then <overlay-dir>/{monitoring,grafana}-values.yaml).
#   release.sh apply <ns> < app-scope.yaml
#       Applies the render on stdin without the Redis StatefulSets once they exist (`redis-last`
#       rolls them). All of it when one of them does not exist yet (first deploy).
#   release.sh wait-infra <ns>
#       Waits for MySQL and Redis and the client certificates the migration hooks mount.
#   release.sh app <ns> <registry> <digests-file> <env>... [-- <helm args>]
#       helm upgrade --install --wait of the chart with values.yaml, then values-<env>.yaml
#       of each <env>, the release digests and the signal registry. The hooks run the migrations.
#       Its images are pulled on every node first (DaemonSet image-prepull, deleted after).
#   release.sh stop-statefulsets <ns>
#       Deletes the trader-trainer and risk-execution StatefulSets before a return to a revision with Deployments.
#   release.sh template <registry> <digests-file> <env>... [-- <helm args>]
#       The same chart, rendered (cluster prerequisites check).
#   release.sh mysql-users <ns> <registry> <digests-file> <env>... [-- <helm args>]
#       The db-migrate-user Job of the chart alone: binds the MySQL users to their client
#       certificates, or recreates them on an empty MySQL (restore).
#   release.sh record-redis <ns> > file | rollback-redis <ns> <file>
#       Revision of the Redis StatefulSet before a release; back to it after a failure.
#   release.sh redis-last <ns> < app-scope.yaml
#       After `app`: applies the Redis StatefulSets of the render and waits for their rollout.
#   release.sh index-build <ns> <image>
#       Applies the db-index-build Job (ADR-0088) and goes on: the build outlasts the deploy.
#   release.sh apply-secrets <ns> < secret.yaml
#       Applies Secret trading-model-secrets, decrypted from the SOPS file of the overlay, before the migrations.
#   release.sh cluster-prereqs
#       Applies the Prometheus Operator CRDs and the cert-manager CSI driver, pinned (cluster admin).
#   release.sh pre-migrate-backup <ns> <job> <environment>
#       MySQL dump from the db-backup CronJob before the migrations, waited for.
#   release.sh schema-check <ns> <migrations-dir> <release-migrations-dir>
#       Rollback input of deploy.yml: fails when the live schema has migrations the checkout lacks and the
#       release's file of one has a `-- contract:` line or is missing (ADR-0040: N-1 runs on an expanded schema).
#   release.sh prune-network-policies <ns> < app-scope.yaml
#       Rollback input of deploy.yml: deletes the overlay NetworkPolicies the render lacks.
#   release.sh prune-promtail
#       After the node agents: deletes the Promtail objects Alloy replaced (#4688).
#   release.sh prune-prometheus-operator <ns>
#       Before the overlay: deletes the Prometheus Operator, its Prometheus and Alertmanager (#4699).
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
		if (doc != "" && (doc ~ /(^|\n)kind: StatefulSet\n/ && doc ~ /(^|\n)  name: redis\n/) == keep) { printf "%s%s", sep, doc; sep = "---\n" }
		doc = ""
	}
	/^---[ \t]*$/ { flush(); next }
	{ doc = doc $0 "\n" }
	END { flush() }'
}

# Redis rolls last (`redis-last`): the services' ACL users (ADR-0047) only work against the Redis
# of their own release. Applied here too when one of its StatefulSets does not exist yet.
apply_infra() {
	local ns="$1" render sts
	render="$(cat)"
	for sts in $(redis_statefulsets 1 <<<"$render" | sed -n 's/^  name: //p'); do
		kubectl get statefulset "$sts" -n "$ns" >/dev/null 2>&1 || {
			kubectl apply -n "$ns" -f - <<<"$render"
			return
		}
	done
	redis_statefulsets 0 <<<"$render" | kubectl apply -n "$ns" -f -
}

redis_last() {
	local ns="$1" render sts
	render="$(redis_statefulsets 1)"
	# The pod mounts Secret redis-tls (ADR-0047), issued from the Certificate the overlay just applied.
	kubectl wait --for=condition=Ready certificate/redis-tls -n "$ns" --timeout="$((300 * FACTOR))s" || return 1
	kubectl apply -f - <<<"$render" || return 1
	for sts in $(sed -n 's/^  name: //p' <<<"$render"); do
		kubectl rollout status "statefulset/$sts" -n "$ns" --timeout="$((300 * FACTOR))s" || return 1
	done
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

# Pulls the images of the chart on every node while the old pods still serve: a Recreate pod
# (trainer, scraper, risk-execution) otherwise stays down while the kubelet pulls one image after
# the other, 3 min on staging-local (issue #4261). A failed pull is left to the upgrade to report.
prepull() {
	local ns="$1" end=$((SECONDS + 300 * FACTOR)) ok=""
	helm template trading-model "$CHART" "${HELM_ARGS[@]}" | sed -n 's/^ *image: //p' | sort -u | jq -Rn '
		{runAsNonRoot: true, runAsUser: 65534, allowPrivilegeEscalation: false,
			capabilities: {drop: ["ALL"]}, seccompProfile: {type: "RuntimeDefault"}} as $sc |
		[inputs] as $images | {apiVersion: "apps/v1", kind: "DaemonSet", metadata: {name: "image-prepull"},
			spec: {selector: {matchLabels: {app: "image-prepull"}}, template: {metadata: {labels: {app: "image-prepull"}},
				spec: {automountServiceAccountToken: false, terminationGracePeriodSeconds: 0,
					initContainers: ($images | to_entries | map({name: "pull-\(.key)", image: .value,
						imagePullPolicy: "IfNotPresent", command: ["true"], securityContext: $sc})),
					containers: [{name: "pulled", image: $images[0], imagePullPolicy: "IfNotPresent",
						command: ["sleep", "3600"], securityContext: $sc}]}}}}' |
		kubectl apply -n "$ns" -f - || return 1
	# 5 min per factor: the "pre-pull 5" share of the deploy.yml job budget.
	while ((SECONDS < end)); do
		kubectl rollout status daemonset/image-prepull -n "$ns" --timeout=10s >/dev/null 2>&1 && ok=1 && break
		[[ ! $(kubectl get pods -n "$ns" -l app=image-prepull \
			-o jsonpath='{.items[*].status.initContainerStatuses[*].state.waiting.reason}') =~ ErrImagePull|BackOff|InvalidImageName ]] || break
	done
	kubectl delete daemonset/image-prepull -n "$ns" --ignore-not-found --wait=false || return 1
	[ -n "$ok" ] || echo "::warning::release.sh: images not all pulled before the rollout: the Recreate pods wait for them"
}

# Stops the StatefulSets of trader-trainer and risk-execution before a return to a revision that renders them as
# Deployments: Helm creates the Deployment before it removes the StatefulSet, and both would write the same
# ReadWriteOnce PVC during the graceful stop (issue #5025).
stop_statefulsets() {
	kubectl delete statefulset trader-trainer risk-execution -n "$1" --ignore-not-found --cascade=foreground --wait
}

# A failed upgrade (hook, rollout, timeout) goes back to the previous revision, after
# stop_statefulsets; a first install is uninstalled.
app() {
	local ns="$1"
	shift
	helm_args "$@" && prepull "$ns" || return 1
	# N-1 ran these two as Deployments on the same ReadWriteOnce PVC: Helm creates the StatefulSet before it
	# removes the Deployment, so stop the Deployment first (ADR-0094).
	kubectl delete deployment trader-trainer risk-execution -n "$ns" --ignore-not-found --cascade=foreground --wait || return 1
	helm upgrade --install trading-model "$CHART" -n "$ns" --wait "${HELM_ARGS[@]}" && return 0
	# Only a revision left failed or pending is rolled back: a failure before any revision (render error) leaves N-1 intact.
	case "$(helm status trading-model -n "$ns" -o json 2>/dev/null | jq -r '.info.status // empty')" in
	failed | pending-*)
		if [ "$(helm history trading-model -n "$ns" -o json | jq length)" -lt 2 ]; then
			helm uninstall trading-model -n "$ns" --wait
		else
			local rb=()
			[[ " $* " == *" --no-hooks "* ]] && rb=(--no-hooks)
			stop_statefulsets "$ns" && helm rollback trading-model -n "$ns" --wait --timeout "$((15 * FACTOR))m" "${rb[@]}"
		fi
		;;
	esac
	return 1
}

template() {
	helm_args "$@" || return 1
	helm template trading-model "$CHART" "${HELM_ARGS[@]}"
}

wait_infra() {
	local ns="$1" sts cert t="--timeout=$((300 * FACTOR))s"
	for sts in mysql redis; do
		kubectl rollout status "statefulset/$sts" -n "$ns" "$t" || return 1
	done
	# Mounted by the migration hooks (issue #767) and the bus clients (ADR-0047). Waits on the
	# Certificate (cert-manager object), not on its Secret.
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
	# Same pod as db-migrate-down (image, user, TLS) without its rollback count; 24 h: ~10 M rows
	# outlast db-migrate (ADR-0088), and a retry or rerun skips what exists.
	kubectl create -n "$ns" --dry-run=client -o json -f "$ROOT/deploy/k8s/jobs/migration-job-down.yaml" |
		jq --arg image "$image" '
			.metadata.name = "db-index-build"
			| .metadata.annotations.description = "Builds the paged read indexes online"
			| .spec.backoffLimit = 3 | .spec.activeDeadlineSeconds = 86400
			| .spec.template.metadata.labels["app.kubernetes.io/component"] = "db-index-build"
			| .spec.template.spec.containers[0] |= (.name = "index-build" | .image = $image
				| .args = ["index-build"] | del(.env[] | select(.name == "ROLLBACK_COUNT")))' |
		kubectl apply -n "$ns" -f -
}

apply_secrets() {
	kubectl apply -n "$1" -f -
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
	kubectl kustomize --load-restrictor LoadRestrictionsNone "$wrapper" >"$rendered" &&
		monitoring "$overlay" "$(sed -n 's/^  namespace: //p' "$rendered" | head -1)" >>"$rendered" || { rm -f "$rendered"; return 1; }
	sed "s#/trading-model/blob/main/#/trading-model/blob/$ref/#g" "$rendered"
	rm -f "$rendered"
}

# The observability charts, pinned, and what they read from the files compose mounts too:
# alert rules, Alertmanager config, Grafana provisioning.
monitoring() {
	local overlay="$1" ns="$2" infra="$ROOT/deploy/k8s/infra" charts="$ROOT/deploy/k8s/charts" extra=() gextra=() sum
	[ ! -f "$overlay/monitoring-values.yaml" ] || extra=(-f "$overlay/monitoring-values.yaml")
	[ ! -f "$overlay/grafana-values.yaml" ] || gextra=(-f "$overlay/grafana-values.yaml")
	# No config reloader (issue #850): a change of values or rules rolls the pod.
	helm template monitoring "$charts/prometheus-31.3.1.tgz" -n "$ns" \
		-f "$infra/monitoring-values.yaml" "${extra[@]}" --set "kube-state-metrics.namespaces=$ns" \
		--set-string "server.podAnnotations.checksum/config=$(cat "$infra/monitoring-values.yaml" "${extra[@]:1}" "$infra/config/alerting.yml" | sha256sum | cut -c1-16)" \
		--set-string "alertmanager.podAnnotations.checksum/alertmanager-config=$(sha256sum <"$infra/config/alertmanager.yml" | cut -c1-16)" || return 1
	sum=$(cat "$infra/config/datasources.yml" "$infra"/dashboards/* | sha256sum | cut -c1-16)
	helm template monitoring "$charts/grafana-14.9.0.tgz" -n "$ns" -f "$infra/grafana-values.yaml" "${gextra[@]}" \
		--set-string "podAnnotations.checksum/provisioning=$sum" || return 1
	helm template blackbox-exporter "$charts/prometheus-blackbox-exporter-12.1.1.tgz" -n "$ns" \
		-f "$infra/blackbox-values.yaml" || return 1
	echo ---
	kubectl create configmap prometheus-rules -n "$ns" --from-file=alerting.yml="$infra/config/alerting.yml" --dry-run=client -o yaml
	printf -- '---\napiVersion: v1\nkind: Secret\nmetadata:\n  name: alertmanager-config\n  namespace: %s\nstringData:\n  alertmanager.yml: |\n' "$ns"
	sed 's/^/    /' "$infra/config/alertmanager.yml"
	echo ---
	kubectl create configmap grafana-datasources -n "$ns" --from-file="$infra/config/datasources.yml" --dry-run=client -o yaml
	echo ---
	kubectl create configmap grafana-dashboards -n "$ns" --from-file="$infra/dashboards" --dry-run=client -o yaml
}

# Helm never upgrades CRDs: the Prometheus Operator ones at the operator version of the chart
# (server-side: too big for apply). The CSI driver issues the SPIFFE certificates of the pods and the
# admission policy binds them to the pod's ServiceAccount (ADR-0011).
cluster_prereqs() {
	helm template prometheus-operator-crds "$ROOT/deploy/k8s/charts/prometheus-operator-crds-33.0.2.tgz" | kubectl apply --server-side --force-conflicts -f - || return 1
	helm template cert-manager-csi-driver "$ROOT/deploy/k8s/charts/cert-manager-csi-driver-v0.16.1.tgz" \
		-n cert-manager -f "$ROOT/deploy/k8s/csi-driver/values.yaml" | kubectl apply -f - || return 1
	kubectl apply -f "$ROOT/deploy/k8s/admission/policy.yaml"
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
	local ns="$1" dir="$2" rdir="$3" applied unknown id
	kubectl get statefulset mysql -n "$ns" >/dev/null 2>&1 || return 0
	applied=$(kubectl exec mysql-0 -n "$ns" -c mysql -- sh -c 'MYSQL_PWD="$MYSQL_ROOT_PASSWORD" mysql -uroot -N -e "SELECT id FROM financial_scraper._migrations"') || return 1
	unknown=$(comm -23 <(tr -d '\r' <<<"$applied" | sort) <(cd "$dir" && ls | sed -n 's/\.up\.sql$//p' | sort))
	# A missing file is a refusal too: nothing proves the migration additive.
	unknown=$(for id in $unknown; do
		grep -qE '^\s*-- contract: \S' "$rdir/$id.up.sql" 2>/dev/null || [ ! -f "$rdir/$id.up.sql" ] && echo "$id"
	done || true)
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

# Promtail was replaced by Alloy (#4586); `kubectl apply` of the node agents never deletes it.
prune_promtail() {
	kubectl -n trading-model-node delete --ignore-not-found daemonset/promtail serviceaccount/promtail configmap/promtail service/promtail &&
		kubectl delete --ignore-not-found clusterrole/promtail clusterrolebinding/promtail
}

# The Prometheus Operator was removed (#4699): `kubectl apply` of the overlay never deletes what it
# created. The CRs go first, so the operator deletes the StatefulSets it made; CRDs stay (N-1 needs them).
prune_prometheus_operator() {
	local ns="$1"
	kubectl get crd prometheuses.monitoring.coreos.com >/dev/null 2>&1 &&
		kubectl -n "$ns" delete --ignore-not-found --wait=true prometheus,alertmanager,prometheusrule --all
	kubectl -n "$ns" delete --ignore-not-found deployment/monitoring-operator service/monitoring-operator \
		serviceaccount/monitoring-operator rolebinding/prometheus-operator service/monitoring-alertmanager \
		service/monitoring-prometheus secret/alertmanager-monitoring-generated &&
		kubectl delete --ignore-not-found clusterrole/prometheus-operator &&
		kubectl -n "$ns" delete --ignore-not-found pvc -l app.kubernetes.io/name=prometheus,operator.prometheus.io/name=monitoring &&
		kubectl -n "$ns" delete --ignore-not-found pvc -l app.kubernetes.io/name=alertmanager,alertmanager=monitoring
}

# Revision of the Redis StatefulSet before the release ("redis <ControllerRevision>"): the
# chart rolls back through Helm, Redis through `rollback-redis`.
record_redis() {
	echo "redis $(kubectl get statefulset redis -n "$1" --ignore-not-found -o jsonpath='{.status.updateRevision}')"
}

# Every recorded Redis StatefulSet the release changed back to its revision, then waited for.
rollback_redis() {
	local ns="$1" sts rev live n failed=0
	while read -r sts rev; do
		live=$(kubectl get statefulset "$sts" -n "$ns" --ignore-not-found -o jsonpath='{.status.updateRevision}')
		[ -n "$rev" ] && [ -n "$live" ] && [ "$rev" != "$live" ] || continue
		n=$(kubectl get controllerrevision "$rev" -n "$ns" -o jsonpath='{.revision}') &&
			kubectl rollout undo "statefulset/$sts" -n "$ns" --to-revision="$n" &&
			kubectl rollout status "statefulset/$sts" -n "$ns" --timeout="$((300 * FACTOR))s" || failed=1
	done <"$2"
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
		bash "$ROOT/deploy/k8s/scripts/wait-job.sh" "$ns" db-migrate-user 180
}

# GET https URL $3 from container $2 of $1 with the pod's own SVID (node: the images ship no curl).
svid_get() {
  kubectl exec -n "$NAMESPACE" "$1" -c "$2" -- node /app/probe.js "$3"
}

cmd_migrate_down() {
  local count="${1:-1}"

  # No default: `latest` may lack the .down.sql of the migrations to roll back.
  if [[ -z "${MIGRATE_IMAGE:-}" && -n "${MIGRATE_TAG:-}" ]]; then
    # Same resolution and keyless signature check as the deploy.yml step "Resolve and verify image digests".
    local reg="${IMAGE_REGISTRY:?set IMAGE_REGISTRY (ghcr.io/<owner>) to resolve MIGRATE_TAG}" digest
    digest=$(docker buildx imagetools inspect "$reg/db-migrate:$MIGRATE_TAG" --format '{{.Manifest.Digest}}') || exit 1
    cosign verify "$reg/db-migrate@$digest" \
      --certificate-oidc-issuer https://token.actions.githubusercontent.com \
      --certificate-identity-regexp "^https://github\.com/${GITHUB_REPOSITORY:?set GITHUB_REPOSITORY (owner/repo)}/\.github/workflows/release\.yml@refs/tags/v" >/dev/null || exit 1
    MIGRATE_IMAGE="$reg/db-migrate@$digest"
  fi
  : "${MIGRATE_IMAGE:?set MIGRATE_IMAGE (db-migrate digest) or MIGRATE_TAG (vX.Y.Z) of the release that applied the migrations}"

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
# issue #2791). Prints the key on success (verify-release reuses it); logs go to stderr. Shared by smoke-test and verify-release.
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
    # failed release (run 43367462523), and Redis rolls last, right before this test.
    # Each answer within 5 s: a NetworkPolicy drop otherwise waits out the TCP connect (~2 min, issue #3070).
    local code="" try
    for try in $(seq 1 12); do
      # node, not curl: the service images (node alpine) ship no curl.
      code=$(kubectl exec -n "$NAMESPACE" deployment/api-gateway -c api-gateway -- \
        node -e 'const f=require("fs"),d="/var/run/secrets/spiffe.io/";require(process.argv[1].split(":")[0]).get(process.argv[1],{cert:f.readFileSync(d+"tls.crt"),key:f.readFileSync(d+"tls.key"),ca:f.readFileSync(d+"ca.crt"),timeout:5000},r=>{r.pipe(process.stdout);process.exitCode=r.statusCode<300?0:1}).on("timeout",()=>process.exit(1)).on("error",()=>process.exit(1))' "$url" >/dev/null 2>&1 && echo 200 || true)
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

  # Redis must know each bus user (redis.sh bus_user): a pod on an older template
  # lacks the newer ones while every readiness probe stays green (issue #2882).
  local users="" user pod
  for user in $(sed -n 's/^\tbus_user \([a-z-]*\) .*/\1/p' "$ROOT/deploy/k8s/infra/redis.sh"); do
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

# A rollout stops the scraper pod before starting the new one (Recreate, a gap of
# about a minute); this checks the result. Success is the new
# pod persisting candles again (fs_candles_persisted_total > 0: the
# counter starts at 0 in a new pod, and MarketDataStale watches its increase).
# MARKET_DATA_RECOVERY_TIMEOUT seconds (default 600); on timeout exit 1, or only
# warn with MARKET_DATA_RECOVERY_MODE=warn.
cmd_verify_market_data() {
  local timeout="${MARKET_DATA_RECOVERY_TIMEOUT:-600}" mode="${MARKET_DATA_RECOVERY_MODE:-fail}"
  local deadline=$((SECONDS + timeout)) persisted="" metrics="" last_err="no attempt made"
  log "Waiting up to ${timeout}s for financial-scraper to persist candles..."
  while [[ "$SECONDS" -lt "$deadline" ]]; do
    if metrics="$(svid_get deployment/financial-scraper financial-scraper https://localhost:3000/metrics 2>&1)"; then
      persisted="$(printf '%s\n' "$metrics" | awk '/^fs_candles_persisted_total/ {s += $NF} END {print s + 0}')"
      last_err="no fs_candles_persisted_total candle yet (0 persisted)"
    else
      persisted=0
      last_err="/metrics unreadable: ${metrics}"
    fi
    if [[ "${persisted:-0}" -gt 0 ]]; then
      log "financial-scraper persisted ${persisted} candle(s): market data is flowing again."
      return 0
    fi
    sleep 10
  done
  if [[ "$mode" == "warn" ]]; then
    echo "::warning::financial-scraper persisted no candle within ${timeout}s after the release: ${last_err} (runbook-market-data-stale.md)"
    return 0
  fi
  err "financial-scraper persisted no candle within ${timeout}s after the release: ${last_err} (runbook-market-data-stale.md)."
  exit 1
}

# Query `$1` (URL-encoded PromQL) on the in-cluster Prometheus; prints the JSON
# answer. Fails when Prometheus does not answer: a missing signal is not a pass.
prom_query() {
  kubectl exec -n "$NAMESPACE" prometheus-server-0 -c prometheus-prometheus -- \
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
  svid_get pod/risk-execution-0 risk-execution https://localhost:3000/admin/status \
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
  # there (verify-market-data), so skip the data check and MarketDataStale.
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
stop-statefulsets) [ $# -eq 1 ] || usage; stop_statefulsets "$1" ;;
template) [ $# -ge 3 ] || usage; template "$@" ;;
mysql-users) [ $# -ge 4 ] || usage; mysql_users "$@" ;;
redis-last) [ $# -eq 1 ] || usage; redis_last "$1" ;;
record-redis) [ $# -eq 1 ] || usage; record_redis "$1" ;;
rollback-redis) [ $# -eq 2 ] || usage; rollback_redis "$1" "$2" ;;
index-build) [ $# -eq 2 ] || usage; index_build "$1" "$2" ;;
apply-secrets) [ $# -eq 1 ] || usage; apply_secrets "$1" ;;
cluster-prereqs) [ $# -eq 0 ] || usage; cluster_prereqs ;;
pre-migrate-backup) [ $# -eq 3 ] || usage; pre_migrate_backup "$@" ;;
schema-check) [ $# -eq 3 ] || usage; schema_check "$1" "$2" "$3" ;;
prune-network-policies) [ $# -eq 1 ] || usage; prune_network_policies "$1" ;;
prune-promtail) [ $# -eq 0 ] || usage; prune_promtail ;;
prune-prometheus-operator) [ $# -eq 1 ] || usage; prune_prometheus_operator "$1" ;;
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
