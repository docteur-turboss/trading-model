#!/usr/bin/env bash
# =============================================================================
#  init-sealed-secrets.sh — Bootstrap the production SealedSecrets
#
#  Replaces the AgCHANGE_ME_RUN_KUBESEAL_Ag== placeholders in deploy/k8s/secrets/
#  with real, kubeseal-encrypted values. Run this once per cluster before the
#  production overlay can deploy (Mongo will not start without the encryption
#  key, and the app secrets are not decryptable until sealed).
#
#  Requires: kubectl, kubeseal, openssl. The sealed-secrets controller must be
#  installed by scripts/install-sealed-secrets.sh (namespace CONTROLLER_NAMESPACE,
#  default sealed-secrets, ADR-0035; Deployment and Service CONTROLLER_NAME,
#  default sealed-secrets-controller).
#
#  Usage:
#    bash scripts/init-sealed-secrets.sh               # generate random values + seal
#    bash scripts/init-sealed-secrets.sh --apply        # ... and kubectl apply
#    bash scripts/init-sealed-secrets.sh --dry-run      # print what would happen
#    OVERLAY=staging bash scripts/init-sealed-secrets.sh  # staging (namespace trading-model-staging)
#    OVERLAY=staging-local bash scripts/init-sealed-secrets.sh  # local kind staging (same namespace)
#
#  Override any value by exporting it, e.g.:
#    MYSQL_ROOT_PASSWORD='s3cret' bash scripts/init-sealed-secrets.sh
# =============================================================================

set -euo pipefail

DRY_RUN=${DRY_RUN:-false}
APPLY=${APPLY:-false}
# OVERLAY=staging seals for trading-model-staging into the staging overlay
# (issue #417); the default targets production.
OVERLAY=${OVERLAY:-production}
case "$OVERLAY" in
  production) NAMESPACE=${NAMESPACE:-trading-model} ;;
  staging | staging-local) NAMESPACE=${NAMESPACE:-trading-model-staging} ;;
  *) echo "OVERLAY must be production, staging or staging-local" >&2; exit 1 ;;
esac
CONTROLLER_NAMESPACE=${CONTROLLER_NAMESPACE:-sealed-secrets}
CONTROLLER_NAME=${CONTROLLER_NAME:-sealed-secrets-controller}
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
if [ "$OVERLAY" != production ]; then
  SEALED_FILE="${SCRIPT_DIR}/deploy/k8s/overlays/${OVERLAY}/sealed-secrets.yaml"
else
  SEALED_FILE="${SCRIPT_DIR}/deploy/k8s/secrets/trading-model-sealed-secrets.yaml"
fi

log() { echo "[init-sealed-secrets] $(date -u +%Y-%m-%dT%H:%M:%SZ) $*"; }
warn() { echo "[init-sealed-secrets] WARN: $*" >&2; }

rand_hex() { openssl rand -hex "$1"; }

seal() {
  local plaintext_file="$1"
  local output_file="$2"
  if $DRY_RUN; then
    log "[DRY-RUN] Would seal ${plaintext_file} → ${output_file}"
    return
  fi
  # Seal to a temp file: a failing kubeseal must not truncate the committed file.
  local tmp
  tmp="$(mktemp)"
  kubeseal --namespace "$NAMESPACE" \
    --controller-namespace "$CONTROLLER_NAMESPACE" \
    --controller-name "$CONTROLLER_NAME" \
    --format yaml < "$plaintext_file" > "$tmp" || { rm -f "$tmp"; return 1; }
  mv "$tmp" "$output_file"
  log "Sealed ${output_file}"
}

main() {
  for arg in "$@"; do
    case "$arg" in
      --apply) APPLY=true ;;
      --dry-run) DRY_RUN=true ;;
      -n|--namespace)
        warn "--namespace must be passed as env NAMESPACE=...; ignoring"
        ;;
    esac
  done

  if $DRY_RUN; then
    log "DRY RUN — no files written, nothing applied"
  fi

  if ! $DRY_RUN; then
    # Global, not local: the EXIT trap must still see it when set -e exits mid-main.
    plaintext_app=$(umask 077; mktemp)
    trap 'rm -f "$plaintext_app"' EXIT
    local spec key value
    {
      cat <<EOF
apiVersion: v1
kind: Secret
metadata:
  name: trading-model-secrets
  namespace: ${NAMESPACE}
  labels:
    app.kubernetes.io/part-of: trading-model
type: Opaque
stringData:
EOF
      # Gateway API key name:scopes:secret (ADR-0059). Assigned first: set -e stops on a failed openssl.
      value="${AUTH_TOKENS:-ops:read:$(rand_hex 24)}"
      printf '  AUTH_TOKENS: "%s"\n' "$value"
      # KEY:random bytes; an exported KEY wins over the random value.
      for spec in SERVICE_BOOTSTRAP_TOKEN:24 MYSQL_ROOT_PASSWORD:16 MYSQL_PASSWORD:16 MYSQL_MIGRATE_PASSWORD:16 \
        MYSQL_RETENTION_PASSWORD:16 MYSQL_EXPORTER_PASSWORD:16 GRAFANA_PASSWORD:16 REDIS_INTERNAL_PASSWORD:24 \
        REDIS_AUDIT_LOGGER_PASSWORD:24 REDIS_TRADER_TRAINER_PASSWORD:24 REDIS_RISK_EXECUTION_PASSWORD:24 \
        REDIS_DECISION_CONSUMER_PASSWORD:24 REDIS_MODEL_EVALUATOR_PASSWORD:24 REDIS_EXPORTER_PASSWORD:24 \
        MONGO_ROOT_PASSWORD:24 MONGO_EXPORTER_PASSWORD:24 MONGO_BACKUP_PASSWORD:24 MONGO_AUDIT_PASSWORD:24 \
        MONGO_AUDIT_KEYFILE:64; do
        key="${spec%%:*}"
        value="${!key:-$(rand_hex "${spec#*:}")}"
        printf '  %s: "%s"\n' "$key" "$value"
      done
    } >"$plaintext_app"
    seal "$plaintext_app" "$SEALED_FILE"
    rm -f "$plaintext_app"
  fi

  if $APPLY && ! $DRY_RUN; then
    log "Applying sealed secrets to namespace ${NAMESPACE}..."
    kubectl apply -f "$SEALED_FILE"
    log "Applied — the sealed-secrets controller will decrypt it into the Secret."
  else
    log "Done. Inspect ${SEALED_FILE} and commit it (the deploy workflow applies it)"
  fi
}

main "$@"