#!/usr/bin/env bash
# =============================================================================
#  deploy-k8s.sh — Kubernetes Deployment Script for Trading Model
#  Usage:
#    ./deploy-k8s.sh [-n <namespace>] apply           # Apply all manifests (dev cluster only, ALLOW_DEV_APPLY=1)
#    ./deploy-k8s.sh [-n <namespace>] apply <service> # Apply a single service
#    ./deploy-k8s.sh [-n <namespace>] status          # Show deployment status
#    ./deploy-k8s.sh [-n <namespace>] migrate-down [count|all]
#    ./deploy-k8s.sh [-n <namespace>] canary <service> [image-tag] [percentage]
#    ./deploy-k8s.sh [-n <namespace>] canary-all <image-tag> <percentage> <service>...
#    ./deploy-k8s.sh [-n <namespace>] smoke-test      # Run smoke tests
#    ./deploy-k8s.sh [-n <namespace>] verify-market-data  # Wait until the collector persists candles again (ADR-0057)
#    ./deploy-k8s.sh [-n <namespace>] verify-release  # API call, fresh data, no critical alert, over a window
#  Namespace: K8S_NAMESPACE env or -n/--namespace (default: trading-model)
# =============================================================================

set -euo pipefail
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
K8S_DIR="${SCRIPT_DIR}"
NAMESPACE="${K8S_NAMESPACE:-trading-model}"

log()  { echo "[$(date '+%H:%M:%S')] $*"; }
err()  { echo "[$(date '+%H:%M:%S')] ERROR: $*" >&2; }

# Resolve a container image reference (repo:tag) to an immutable @sha256 digest.
# Uses crane when available, falling back to docker buildx imagetools inspect.
resolve_image_digest() {
  local repo="$1" tag="$2"
  if command -v crane &>/dev/null; then
    local digest
    if digest="$(crane digest "$repo:$tag" 2>/dev/null)"; then
      echo "$digest"
      return 0
    fi
  fi
  if command -v docker &>/dev/null; then
    local digest
    if digest="$(docker buildx imagetools inspect "$repo:$tag" --format '{{.Manifest.Digest}}' 2>/dev/null)"; then
      echo "$digest"
      return 0
    fi
  fi
  return 1
}

# jobs/ packages scripts/backup-k8s.sh from outside its directory, which the
# default kustomize load restrictor rejects (kubectl apply -k cannot relax it).
kustomize_build() {
  kubectl kustomize --load-restrictor LoadRestrictionsNone "$1"
}

check_prereqs() {
  if ! command -v kubectl &>/dev/null; then
    err "kubectl is required. Install: https://kubernetes.io/docs/tasks/tools/"
    exit 1
  fi
  # `cluster-info` reads kube-system, which the namespaced deploy identity cannot (ADR-0041)
  if ! kubectl auth can-i get deployments -n "$NAMESPACE" &>/dev/null; then
    err "Cannot connect to Kubernetes cluster. Check your kubeconfig."
    exit 1
  fi
}

# apply renders the base with :latest tags and none of the deploy.yml gates
# (SealedSecrets, audit anchor, Object Lock, age recipients, alerting).
# Only a local development cluster may use it, and only on request.
require_dev_cluster() {
  local ctx
  ctx="$(kubectl config current-context 2>/dev/null || true)"
  if [[ "${ALLOW_DEV_APPLY:-}" != "1" || ! "$ctx" =~ ^(kind-|k3d-|minikube$|docker-desktop$) ]]; then
    err "apply is for local development clusters only (context '${ctx:-none}')."
    err "Set ALLOW_DEV_APPLY=1 on a kind-*, k3d-*, minikube or docker-desktop context."
    err "Staging and production deploy through .github/workflows/deploy.yml (docs/deployment/DEPLOY.md)."
    exit 1
  fi
}

cmd_apply() {
  local service="${1:-}"
  require_dev_cluster

  if [[ -n "$service" ]]; then
    log "Applying manifests for service: $service"
    # Rendered, not applied file by file: the Deployment reads a ConfigMap
    # whose name carries a hash only kustomize computes (issue #410). The
    # scraper collector reads financial-scraper-config: applied together.
    kustomize_build "${K8S_DIR}/" |
      kubectl apply -n "$NAMESPACE" -l "app.kubernetes.io/component in (${service},${service}-collector)" -f -
  else
    # Node agents first (SPIRE agent, SPIFFE CSI driver, promtail): the
    # workloads mount the agent socket through the CSI driver.
    log "Applying node agents (trading-model-node)..."
    kustomize_build "${K8S_DIR}/node-agents" | kubectl apply -f -
    log "Applying all Trading Model manifests..."
    # Immutable pod template: recreated (idempotent) by the apply (issue #727).
    kubectl delete job -n "$NAMESPACE" mongo-audit-users --ignore-not-found
    kustomize_build "${K8S_DIR}/" | kubectl apply -f -
  fi

  log "Deployment applied. Waiting for rollouts..."

  local rollout_failed=0
  if [[ -n "$service" ]]; then
    if ! kubectl rollout status -n "$NAMESPACE" "deployment/${service}" --timeout=120s; then
      err "Rollout of $service failed or timed out."
      rollout_failed=1
    fi
  else
    for dep in $(bash "$(dirname "${BASH_SOURCE[0]}")/deploy-release.sh" deployments); do
      if ! kubectl rollout status -n "$NAMESPACE" "deployment/${dep}" --timeout=120s; then
        err "Rollout of $dep failed or timed out."
        rollout_failed=1
      fi
    done
  fi

  if [[ "$rollout_failed" -ne 0 ]]; then
    err "One or more deployments failed to roll out."
    exit 1
  fi

  log "Deployment complete."
}

cmd_status() {
  log "=== Pod Status ==="
  kubectl get pods -n "$NAMESPACE" -o wide

  log ""
  log "=== Service Status ==="
  kubectl get services -n "$NAMESPACE"

  log ""
  log "=== HPA Status ==="
  kubectl get hpa -n "$NAMESPACE"

  log ""
  log "=== PDB Status ==="
  kubectl get pdb -n "$NAMESPACE"

  log ""
  log "=== Ingress Status ==="
  kubectl get ingress -n "$NAMESPACE"
}

cmd_migrate_down() {
  local count="${1:-1}"

  if [[ "$count" != "all" && ! "$count" =~ ^[1-9][0-9]*$ ]]; then
    err "Invalid rollback count: $count (use a positive integer or 'all')"
    exit 1
  fi

  log "Preparing database rollback (count=$count)..."

  # Provision `migrator` first (after a password rotation, or on a cluster no
  # deploy has reached yet, the rollback would fail with Access denied).
  bash "$(dirname "${BASH_SOURCE[0]}")/run-migrations.sh" "$NAMESPACE" user-only

  # The migrations come from the db-migrate image. Pin MIGRATE_IMAGE to the
  # digest of the release whose migrations are rolled back (an older image
  # lacks the .down.sql of newer migrations).
  # ROLLBACK_COUNT lives in its own ConfigMap, required by the job.
  kubectl create configmap migration-rollback -n "$NAMESPACE" \
    --from-literal=ROLLBACK_COUNT="$count" \
    --dry-run=client -o yaml | kubectl apply -f -

  # Clean up any previous down job.
  kubectl delete job -n "$NAMESPACE" db-migrate-down --ignore-not-found &>/dev/null || true

  log "Starting migration rollback job..."
  # activeDeadlineSeconds follows the wait-job.sh timeout (DEPLOY_TIMEOUT_FACTOR, issue #760).
  sed -e "s#ghcr.io/trading-model/db-migrate:latest#${MIGRATE_IMAGE:-ghcr.io/trading-model/db-migrate:latest}#" \
    "${K8S_DIR}/jobs/migration-job-down.yaml" |
    awk -v f="${DEPLOY_TIMEOUT_FACTOR:-1}" '/^ *activeDeadlineSeconds: *[0-9]+ *$/ { sub(/[0-9]+ *$/, $2 * f) } 1' |
    kubectl apply -n "$NAMESPACE" -f -

  log "Waiting for migration rollback to complete..."
  bash "${K8S_DIR}/scripts/wait-job.sh" "$NAMESPACE" db-migrate-down 180

  log "Migration rollback complete."
  kubectl logs -n "$NAMESPACE" job/db-migrate-down --tail=20 2>/dev/null
}

# Services without request metrics: their canary gate can only check readiness.
# Declared here (comma-separated) so the exemption is explicit and logged.
# Set for services that get no steady traffic: "no signal" there is not a failure.
# Services with traffic keep the rule "no signal is a failure".
CANARY_READINESS_ONLY="${CANARY_READINESS_ONLY:-}"

# Sums http_requests_total from a /metrics payload on stdin and prints
# "<total> <errors>" (4xx/5xx). Kubelet probes and Prometheus scrapes are
# excluded: only real traffic counts.
canary_request_counts() {
  awk '
    /^http_requests_total\{/ {
      if ($0 ~ /path="\/(health[^"]*|ping|metrics)"/) next
      total += $NF
      if ($0 ~ /status="[45]/) errors += $NF
    }
    END { printf "%d %d\n", total, errors }'
}

abort_canary() {
  local canary_name="$1"
  shift
  err "$*"
  kubectl delete deployment -n "$NAMESPACE" "$canary_name" --ignore-not-found
  exit 1
}

# True when the service's gate checks readiness only (CANARY_READINESS_ONLY).
canary_readiness_only() {
  [[ ",${CANARY_READINESS_ONLY// /}," == *",${1},"* ]]
}

# Creates the canary, waits for readiness and for the Service to route to it.
# Exits (after deleting the canary) on failure: run it in a subshell to isolate.
canary_start() {
  local service="${1:-}"
  local image_tag="${2:-}"
  local percentage="${3:-10}"

  if [[ -z "$service" ]]; then
    err "Usage: $0 canary <service> [image-tag] [percentage]"
    exit 1
  fi

  local canary_name="${service}-canary"
  local total_replicas
  total_replicas=$(kubectl get deployment -n "$NAMESPACE" "$service" -o jsonpath='{.spec.replicas}')
  if [[ -z "$total_replicas" || "$total_replicas" -lt 1 ]]; then
    err "Primary deployment '$service' not found or has 0 replicas in namespace $NAMESPACE"
    exit 1
  fi
  local canary_replicas=$(( total_replicas * percentage / 100 ))
  [[ "$canary_replicas" -lt 1 ]] && canary_replicas=1

  # Resolve image: prefer immutable @sha256 digest over mutable tag.
  local repo="${CANARY_IMAGE_REPO:-ghcr.io/trading-model}/${service}"
  local image_ref="${repo}:latest"
  if [[ -n "${CANARY_DIGESTS_FILE:-}" ]]; then
    # deploy.yml: only the cosign-verified digest, never a tag.
    local digest
    digest="$(awk -v s="$service" '$1 == s { print $2 }' "$CANARY_DIGESTS_FILE")"
    if [[ -z "$digest" ]]; then
      err "No verified digest for ${service} in ${CANARY_DIGESTS_FILE}"
      exit 1
    fi
    image_ref="${repo}@${digest}"
  elif [[ -n "$image_tag" ]]; then
    local digest
    if digest="$(resolve_image_digest "$repo" "$image_tag")"; then
      image_ref="${repo}@${digest}"
      log "Pinned ${service} canary image to digest ${digest}"
    else
      image_ref="${repo}:${image_tag}"
      log "WARNING: could not resolve a digest for ${service}:${image_tag} — falling back to tag"
    fi
  fi

  # A canary left by an earlier run may carry another (immutable) selector.
  kubectl delete deployment -n "$NAMESPACE" "$canary_name" --ignore-not-found --wait=true

  # Built in one pass from the primary: same pod spec, the NEW image, fresh
  # metadata (no last-applied-configuration, revision or uid). Pods keep the
  # component label the Service selects, so the canary takes its share of live
  # traffic; track=canary keeps its ReplicaSet apart from the primary's.
  log "Creating canary $canary_name for $service ($canary_replicas replicas, image $image_ref)"
  # Explicit check: errexit is ignored when the caller tests cmd_canary.
  local manifest
  if ! manifest=$(kubectl get deployment -n "$NAMESPACE" "$service" -o json \
    | jq --arg name "$canary_name" --arg svc "$service" --arg image "$image_ref" \
         --argjson replicas "$canary_replicas" '
        if any(.spec.template.spec.containers[]; .name == $svc) then . else
          error("deployment \($svc) has no container named \($svc)") end
        | .metadata = {name: $name, labels: ((.metadata.labels // {}) + {track: "canary"})}
        | del(.status)
        | .spec.replicas = $replicas
        | .spec.selector.matchLabels.track = "canary"
        | .spec.template.metadata.labels.track = "canary"
        | .spec.template.spec.containers |= map(if .name == $svc then .image = $image else . end)
      '); then
    abort_canary "$canary_name" "Could not build the $canary_name manifest from deployment/$service."
  fi
  echo "$manifest" | kubectl apply -n "$NAMESPACE" -f -

  if ! kubectl rollout status -n "$NAMESPACE" "deployment/${canary_name}" --timeout=180s; then
    abort_canary "$canary_name" "Canary $canary_name failed to become ready. Cleaning up and aborting."
  fi

  # The traffic share is only claimed once the Service actually routes to the canary.
  local routed=0 ready=0
  for _ in 1 2 3 4 5 6; do
    read -r routed ready < <(kubectl get endpointslices -n "$NAMESPACE" \
        -l "kubernetes.io/service-name=${service}" -o json \
      | jq -r --arg prefix "${canary_name}-" '
          [.items[].endpoints[]? | select(.conditions.ready != false)]
          | "\(map(select((.targetRef.name // "") | startswith($prefix))) | length) \(length)"')
    [[ "$routed" -gt 0 ]] && break
    sleep 5
  done
  if [[ "$routed" -eq 0 ]]; then
    abort_canary "$canary_name" "Service $service does not route to $canary_name: the canary would receive no traffic."
  fi
  log "Service $service routes to $canary_name: ${routed}/${ready} ready endpoints (~$(( routed * 100 / ready ))% of traffic)"

  # edge-proxy pools keep-alive connections to the gateway, opened before the canary existed:
  # they only reach the primary. Fresh pods (surge, maxUnavailable 0) open new ones that kube-proxy spreads.
  if [[ "$service" == "api-gateway" ]]; then
    if ! kubectl rollout restart -n "$NAMESPACE" deployment/edge-proxy       || ! kubectl rollout status -n "$NAMESPACE" deployment/edge-proxy --timeout=180s; then
      abort_canary "$canary_name" "edge-proxy restart failed: the canary would be judged on stale connections."
    fi
  fi
}

# Observation gate of one started canary. Exits (after deleting the canary) on failure.
canary_check() {
  local service="$1"
  local canary_name="${service}-canary"
  local gate_seconds="${CANARY_GATE_SECONDS:-120}"
  local min_requests="${CANARY_MIN_REQUESTS:-20}"
  local error_threshold="${CANARY_ERROR_THRESHOLD_PCT:-5}"

  if canary_readiness_only "$service"; then
    log "WARNING: $service gate is readiness-only (CANARY_READINESS_ONLY): ready and routed, no traffic or error-rate check."
    return 0
  fi

  local total_reqs=0 error_reqs=0 pod metrics reqs errs
  for pod in $(kubectl get pods -n "$NAMESPACE" -l "app.kubernetes.io/component=${service},track=canary" -o name); do
    if ! metrics=$(kubectl exec -n "$NAMESPACE" "$pod" -c "$service" -- \
        node -e 'const f=require("fs"),d="/run/spire/svid/";require("https").get(process.argv[1],{cert:f.readFileSync(d+"svid.pem"),key:f.readFileSync(d+"svid_key.pem"),rejectUnauthorized:false},r=>{r.pipe(process.stdout);process.exitCode=r.statusCode<300?0:1}).on("error",()=>process.exit(1))' \
        https://localhost:3000/metrics 2>/dev/null); then
      abort_canary "$canary_name" "Canary pod ${pod#pod/} did not serve /metrics."
    fi
    read -r reqs errs < <(canary_request_counts <<<"$metrics")
    total_reqs=$(( total_reqs + reqs ))
    error_reqs=$(( error_reqs + errs ))
  done

  log "Canary $canary_name served ${total_reqs} requests, ${error_reqs} errors (probes and scrapes excluded)."
  # No signal is a failure: a gate that saw no traffic has verified nothing.
  if [[ "$total_reqs" -lt "$min_requests" || "$total_reqs" -eq 0 ]]; then
    abort_canary "$canary_name" "Canary $canary_name saw ${total_reqs} requests in ${gate_seconds}s (CANARY_MIN_REQUESTS=${min_requests}): nothing was verified. Send traffic during the gate, or tune CANARY_MIN_REQUESTS / CANARY_GATE_SECONDS for this environment."
  fi
  local error_pct=$(( error_reqs * 100 / total_reqs ))
  if [[ "$error_pct" -gt "$error_threshold" ]]; then
    abort_canary "$canary_name" "Canary $canary_name error rate ${error_pct}% exceeds threshold (${error_threshold}%). Rolling back."
  fi
}

# Scales a passed canary to 0.
canary_finish() {
  local canary_name="${1}-canary"
  # Scale canary to 0 after successful gate — no traffic drain needed.
  log "Scaling canary $canary_name to 0 replicas."
  kubectl scale deployment -n "$NAMESPACE" "$canary_name" --replicas=0

  log "Canary $canary_name gate passed."
  log "Canary $canary_name kept (scaled to 0). Remove it with: $0 canary-cleanup ${1}"
}

cmd_canary() {
  local service="${1:-}"
  canary_start "$service" "${2:-}" "${3:-10}"
  canary_readiness_only "$service" || {
    log "Observing ${service}-canary for ${CANARY_GATE_SECONDS:-120}s..."
    sleep "${CANARY_GATE_SECONDS:-120}"
  }
  canary_check "$service"
  canary_finish "$service"
  log "Full rollout can proceed."
}

# All canaries created in parallel, observed over ONE CANARY_GATE_SECONDS window,
# every failure reported, every canary removed when one fails.
cmd_canary_all() {
  local image_tag="${1:-}" percentage="${2:-10}"
  shift 2 || true
  local services=("$@")
  if [[ "${#services[@]}" -eq 0 ]]; then
    err "Usage: $0 canary-all <image-tag> <percentage> <service>..."
    exit 1
  fi
  local svc failed=0 observe=0
  local -A pids=()
  for svc in "${services[@]}"; do
    ( canary_start "$svc" "$image_tag" "$percentage" ) &
    pids[$svc]=$!
  done
  for svc in "${services[@]}"; do
    wait "${pids[$svc]}" || failed=$(( failed + 1 ))
    canary_readiness_only "$svc" || observe=1
  done
  if [[ "$failed" -eq 0 && "$observe" -eq 1 ]]; then
    log "Observing ${#services[@]} canaries for ${CANARY_GATE_SECONDS:-120}s..."
    sleep "${CANARY_GATE_SECONDS:-120}"
  fi
  if [[ "$failed" -eq 0 ]]; then
    for svc in "${services[@]}"; do
      ( canary_check "$svc" ) || failed=$(( failed + 1 ))
    done
  fi
  if [[ "$failed" -gt 0 ]]; then
    err "$failed canary gate(s) failed: removing every canary."
    for svc in "${services[@]}"; do cmd_canary_cleanup "$svc"; done
    exit 1
  fi
  for svc in "${services[@]}"; do canary_finish "$svc"; done
  log "All canary gates passed. Full rollout can proceed."
}

cmd_canary_cleanup() {
  local service="${1:-}"
  if [[ -z "$service" ]]; then
    err "Usage: $0 canary-cleanup <service>"
    exit 1
  fi
  local canary_name="${service}-canary"
  if kubectl get deployment -n "$NAMESPACE" "$canary_name" &>/dev/null; then
    log "Removing canary deployment $canary_name"
    kubectl delete deployment -n "$NAMESPACE" "$canary_name" --ignore-not-found
  fi
}

CANARY_API_PATH="/v1/trader-trainer/training-status"

# Authenticated GET of CANARY_API_PATH through edge-proxy with the key of Secret gateway-canary-key
# (deploy.yml, GitHub environment secret GATEWAY_CANARY_KEY: the secret part of a gateway API key,
# so deploy-app need not read trading-model-secrets, issue #2791). Prints the key on success
# (verify-release reuses it); logs go to stderr. Shared by smoke-test and verify-release.
canary_api_check() {
  local key code
  key="$(kubectl get secret -n "$NAMESPACE" gateway-canary-key -o jsonpath='{.data.GATEWAY_CANARY_KEY}' | base64 -d)"
  if [[ -z "$key" ]]; then
    err "  ✗ no gateway API key in Secret gateway-canary-key (GATEWAY_CANARY_KEY)"
    return 1
  fi
  # The key goes through stdin, never on a command line or in a log.
  code="$(printf '%s' "$key" | kubectl exec -i -n "$NAMESPACE" deployment/api-gateway -c api-gateway -- \
    node -e 'let k="";process.stdin.on("data",d=>k+=d).on("end",()=>require("http").get(process.argv[1],{headers:{"x-api-key":k}},r=>{console.log(r.statusCode);r.resume()}).on("error",()=>console.log("000")))' "http://edge-proxy:8080${CANARY_API_PATH}")" || code="000"
  if [[ "$code" != "200" ]]; then
    err "  ✗ GET ${CANARY_API_PATH} through edge-proxy with the key of Secret gateway-canary-key answered ${code}, expected 200"
    return 1
  fi
  log "  ✓ API through edge-proxy: 200" >&2
  printf '%s' "$key"
}

cmd_smoke_test() {
  log "Running smoke tests..."

  local services=() svc
  for svc in $(bash "$(dirname "${BASH_SOURCE[0]}")/deploy-release.sh" deployments); do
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
  # shortcut: clear port only (REDIS_TLS_MODE optional); add --tls with the required step (ADR-0047).
  local users="" user pod
  for user in $(sed -n 's/^\tbus_user \([a-z-]*\) .*/\1/p' "$K8S_DIR/infra/redis-ha.sh"); do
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

  canary_api_check >/dev/null || failed=$((failed + 1))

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
    if metrics="$(kubectl exec -n "$NAMESPACE" deployment/financial-scraper-collector -c financial-scraper-collector -- \
        node -e 'const f=require("fs"),d="/run/spire/svid/";require("https").get(process.argv[1],{cert:f.readFileSync(d+"svid.pem"),key:f.readFileSync(d+"svid_key.pem"),rejectUnauthorized:false},r=>{r.pipe(process.stdout);process.exitCode=r.statusCode<300?0:1}).on("error",()=>process.exit(1))' \
        https://localhost:3000/metrics 2>&1)"; then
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
  kubectl exec -n "$NAMESPACE" deployment/risk-execution -c risk-execution -- \
    node -e 'const f=require("fs"),d="/run/spire/svid/";require("https").get(process.argv[1],{cert:f.readFileSync(d+"svid.pem"),key:f.readFileSync(d+"svid_key.pem"),rejectUnauthorized:false},r=>{r.pipe(process.stdout);process.exitCode=r.statusCode<300?0:1}).on("error",()=>process.exit(1))' https://localhost:3000/admin/status \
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

  key="$(canary_api_check)" || return 1
  local path="$CANARY_API_PATH"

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

# ─── Main ─────────────────────────────────────────────────────────────────────

check_prereqs

while [[ $# -gt 0 ]]; do
  case "$1" in
    -n|--namespace)
      if [[ $# -lt 2 ]]; then
        err "-n/--namespace requires a value"
        exit 1
      fi
      NAMESPACE="$2"
      shift 2
      ;;
    *)
      break
      ;;
  esac
done

case "${1:-help}" in
  apply)
    cmd_apply "${2:-}"
    ;;
  status)
    cmd_status
    ;;
  migrate-down)
    cmd_migrate_down "${2:-1}"
    ;;
  canary)
    cmd_canary "${2:-}" "${3:-}" "${4:-10}"
    ;;
  canary-all)
    shift
    cmd_canary_all "$@"
    ;;
  canary-cleanup)
    cmd_canary_cleanup "${2:-}"
    ;;
  smoke-test)
    cmd_smoke_test
    ;;
  verify-market-data)
    cmd_verify_market_data
    ;;
  verify-release)
    cmd_verify_release
    ;;
  firing-critical)
    critical_alerts '%2Calertname!%3D%22Watchdog%22' | sort -u
    ;;
  *)
    echo "Trading Model K8s Deploy Script"
    echo ""
    echo "Usage:"
    echo "  $0 [-n namespace] apply [service]       Apply manifests"
    echo "  $0 [-n namespace] status                Show cluster status"
    echo "  $0 [-n namespace] migrate-down [N|all]  Rollback N DB migrations (default: 1)"
    echo "  $0 [-n namespace] canary <srv> [tag] [pct]     Canary deployment"
    echo "  $0 [-n namespace] canary-all <tag> <pct> <srv>...  Canaries in parallel, one gate window"
    echo "  $0 [-n namespace] canary-cleanup <srv>  Remove canary deployment"
    echo "  $0 [-n namespace] smoke-test            Run smoke tests"
    echo "  $0 [-n namespace] verify-market-data    Wait for the collector to persist candles again"
    echo "  $0 [-n namespace] verify-release        API via edge-proxy, fresh data, no critical alert (VERIFY_WINDOW_SECONDS)"
    echo "  $0 [-n namespace] firing-critical       List the critical alerts firing now (Watchdog excluded)"
    echo "Namespace defaults to trading-model (env: K8S_NAMESPACE)."
    exit 1
    ;;
esac
