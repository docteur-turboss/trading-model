# shellcheck shell=bash
# Kubeconfig of a ServiceAccount identity, shared by deploy-identity.sh and
# sealed-secrets-backup-identity.sh. stdout carries the kubeconfig only: every
# message goes to stderr.

log() { echo "[$(date +%H:%M:%S)] $*" >&2; }
fail() { log "✗ $*"; }
die() { fail "$*"; exit 1; }

# read_context <--server value>: sets SERVER (`$1`, else the current kubectl
# context's) and CA from the current context.
read_context() {
	SERVER="$1"
	if ! command -v kubectl >/dev/null; then
		die "kubectl is not installed"
	fi
	if { [ -z "$SERVER" ] &&
		! SERVER="$(kubectl config view --minify --raw -o 'jsonpath={.clusters[0].cluster.server}')"; } ||
		! CA="$(kubectl config view --minify --raw -o 'jsonpath={.clusters[0].cluster.certificate-authority-data}')"; then
		die "Cannot read the current kubectl context"
	fi
	if [ -z "$SERVER" ] || [ -z "$CA" ]; then
		die "The current context has no server or no embedded CA (certificate-authority-data): use kubectl config view --raw --flatten, or --server"
	fi
}

# Prints the kubeconfig of ServiceAccount NAME of NAMESPACE with token `$1`.
print_kubeconfig() {
	cat <<YAML
apiVersion: v1
kind: Config
clusters:
  - name: trading-model
    cluster:
      server: ${SERVER}
      certificate-authority-data: ${CA}
users:
  - name: ${NAME}
    user:
      token: $1
contexts:
  - name: ${NAME}
    context:
      cluster: trading-model
      user: ${NAME}
      namespace: ${NAMESPACE}
current-context: ${NAME}
YAML
}
