#!/usr/bin/env bash
# =============================================================================
#  Trading Model — Identity of the scheduled SealedSecrets key backup
#  Usage:  bash scripts/sealed-secrets-backup-identity.sh [--server URL] [--rotate] > kubeconfig
#          SEALED_SECRETS_NAMESPACE (default sealed-secrets)
#          ... | gh secret set SEALED_SECRETS_BACKUP_KUBECONFIG --env sealed-secrets-key-backup
#
#  Creates the identity of sealed-secrets-key-backup.yml, which may only `list`
#  the Secrets of the controller namespace, and prints its kubeconfig on stdout
#  (never written to disk). RBAC cannot filter by label, so kube-system is
#  refused (ADR-0035).
#  --server URL  API server reachable from the runner (default: current context)
#  --rotate      delete the token Secret first (rotation, suspected leak)
#  Run with an admin kubeconfig. Idempotent. Exit 1 when the namespace is
#  kube-system, kubectl fails, the context has no embedded CA, or no token is
#  issued within 60 s.
# =============================================================================

set -euo pipefail

NAMESPACE="${SEALED_SECRETS_NAMESPACE:-sealed-secrets}"
NAME="sealed-secrets-key-backup"
SERVER=""
ROTATE=false

usage() {
	sed -n 4,6p "$0" | sed 's/^#  //'
}

while [[ $# -gt 0 ]]; do
	case "$1" in
	--server) SERVER="${2:-}"; shift 2 ;;
	--rotate) ROTATE=true; shift ;;
	-h | --help) usage; exit 0 ;;
	*) echo "Unknown option: $1" >&2; usage >&2; exit 1 ;;
	esac
done

# shellcheck source=lib/identity-kubeconfig.sh
source "$(dirname "$0")/lib/identity-kubeconfig.sh"

if [ "$NAMESPACE" = kube-system ]; then
	die "Refused: list on the Secrets of kube-system reads every Secret there (API server serving key, node passwords), not only the controller keys. Install the controller in its own namespace (scripts/install-sealed-secrets.sh, docs/deployment/sealed-secrets.md)"
fi
read_context "$SERVER"

if [ "$ROTATE" = true ]; then
	log "Rotating: deleting the token Secret ${NAME}-token (the previous token stops working)"
	if ! kubectl -n "$NAMESPACE" delete secret "${NAME}-token" --ignore-not-found >&2; then
		die "Cannot delete the token Secret"
	fi
fi

log "ServiceAccount, Role (list secrets), RoleBinding and token in ${NAMESPACE}"
if ! kubectl apply -f - >&2 <<EOF; then
apiVersion: v1
kind: ServiceAccount
metadata:
  name: ${NAME}
  namespace: ${NAMESPACE}
automountServiceAccountToken: false
---
# list only: kubectl get secret -l sealedsecrets.bitnami.com/sealed-secrets-key
# (ADR-0035). The key Secrets have random names: no resourceNames possible.
apiVersion: rbac.authorization.k8s.io/v1
kind: Role
metadata:
  name: ${NAME}
  namespace: ${NAMESPACE}
rules:
  - apiGroups: [""]
    resources: ["secrets"]
    verbs: ["list"]
---
apiVersion: rbac.authorization.k8s.io/v1
kind: RoleBinding
metadata:
  name: ${NAME}
  namespace: ${NAMESPACE}
roleRef:
  apiGroup: rbac.authorization.k8s.io
  kind: Role
  name: ${NAME}
subjects:
  - kind: ServiceAccount
    name: ${NAME}
    namespace: ${NAMESPACE}
---
apiVersion: v1
kind: Secret
metadata:
  name: ${NAME}-token
  namespace: ${NAMESPACE}
  annotations:
    kubernetes.io/service-account.name: ${NAME}
type: kubernetes.io/service-account-token
EOF
	die "kubectl apply failed: an admin kubeconfig of the cluster is needed"
fi

# The token controller fills the Secret asynchronously.
TOKEN=""
for _ in $(seq 1 30); do
	if ! TOKEN_B64="$(kubectl -n "$NAMESPACE" get secret "${NAME}-token" -o 'jsonpath={.data.token}')"; then
		die "Cannot read the token Secret ${NAME}-token"
	fi
	if [ -n "$TOKEN_B64" ]; then
		TOKEN="$(base64 -d <<<"$TOKEN_B64")"
		break
	fi
	sleep 2
done
if [ -z "$TOKEN" ]; then
	die "No token issued for ${NAME} within 60 s"
fi

print_kubeconfig "$TOKEN"
log "✓ kubeconfig of ${NAME} printed (list secrets in ${NAMESPACE} only)"
