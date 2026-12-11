#!/usr/bin/env bash
# Cluster prerequisites of rendered manifests (issue #419). Reads the rendered
# YAML on stdin and checks, against the current kubectl context, what the
# manifests need and a bare cluster lacks: the CRD of every non-native kind,
# every StorageClass, IngressClass, cert-manager ClusterIssuer and CSIDriver they name.
# Lists everything missing and exits 1, so deploy.yml stops before any apply
# (a missing CRD otherwise fails "no matches for kind" half way through).
# Also the ingress controller access log (register activity 6): off is required
# in production ($DEPLOY_ENVIRONMENT, as deploy.yml), a warning elsewhere.
#   kubectl kustomize deploy/k8s/overlays/staging | bash deploy/k8s/scripts/check-prereqs.sh
set -euo pipefail

rendered=$(cat)
missing=()

native() { # group served by the API server itself; anything else is a CRD
	case "$1" in
	'' | apps | batch | autoscaling | policy | networking.k8s.io | rbac.authorization.k8s.io | storage.k8s.io | apiextensions.k8s.io | admissionregistration.k8s.io | scheduling.k8s.io | coordination.k8s.io | discovery.k8s.io | node.k8s.io | certificates.k8s.io | events.k8s.io | flowcontrol.apiserver.k8s.io | apiregistration.k8s.io) return 0 ;;
	*) return 1 ;;
	esac
}

# Fails the script (not "missing") when the API cannot be queried at all.
crds=$(kubectl get crd -o jsonpath='{range .items[*]}{.spec.group}/{.spec.names.kind}{"\n"}{end}')

# top-level apiVersion + kind of every document -> "group/Kind"
while IFS= read -r gk; do
	group=${gk%%/*}
	native "$group" && continue
	grep -qxF "$gk" <<<"$crds" || missing+=("CRD $gk")
done < <(awk '
	/^---/ { av = ""; next }
	/^apiVersion:/ { av = $2; sub(/\/.*/, "", av); if ($2 !~ /\//) av = "" }
	/^kind:/ && !done[av "/" $2]++ { print av "/" $2 }
' <<<"$rendered" | sort -u)

check() { # <kubectl resource> <name> <label>
	kubectl get "$1" "$2" >/dev/null 2>&1 || missing+=("$3 $2")
}
while IFS= read -r n; do [ -z "$n" ] || check storageclass "$n" StorageClass; done < \
	<(sed -nE 's/^[[:space:]]*storageClassName:[[:space:]]*"?([^"[:space:]]+)"?.*/\1/p' <<<"$rendered" | sort -u)
while IFS= read -r n; do [ -z "$n" ] || check ingressclass "$n" IngressClass; done < \
	<(sed -nE 's/^[[:space:]]*ingressClassName:[[:space:]]*"?([^"[:space:]]+)"?.*/\1/p' <<<"$rendered" | sort -u)
while IFS= read -r n; do [ -z "$n" ] || check clusterissuer "$n" ClusterIssuer; done < \
	<(sed -nE 's#^[[:space:]]*cert-manager\.io/cluster-issuer:[[:space:]]*"?([^"[:space:]]+)"?.*#\1#p' <<<"$rendered" | sort -u)
# CSI driver of every csi volume: absent, the pods stay in ContainerCreating (issue #3972).
while IFS= read -r n; do [ -z "$n" ] || check csidriver "$n" CSIDriver; done < <(awk 'BEGIN { ind = -1 }
	match($0, /^[[:space:]]*/) && RLENGTH <= ind { ind = -1 }
	/^[[:space:]]*(-[[:space:]]+)?csi:[[:space:]]*$/ { match($0, /^[[:space:]]*(-[[:space:]]+)?/); ind = RLENGTH; next }
	ind >= 0 && $1 == "driver:" { gsub(/"/, "", $2); print $2 }
' <<<"$rendered" | sort -u)

# HPAs read CPU through metrics-server; without it they stay inert, silently.
# Only when HPAs are rendered (the kind CI render drops them, tests/k8s/ci-render.mjs).
if grep -qx 'kind: HorizontalPodAutoscaler' <<<"$rendered"; then
	# --ignore-not-found: absent = empty answer; Forbidden or any other error fails the script (set -e).
	metrics=$(kubectl get apiservice v1beta1.metrics.k8s.io --ignore-not-found -o jsonpath='{.status.conditions[?(@.type=="Available")].status}')
	[ "$metrics" = True ] || missing+=("APIService v1beta1.metrics.k8s.io Available (metrics-server)")
fi

al=$(kubectl -n ingress-nginx get configmap ingress-nginx-controller -o jsonpath='{.data.disable-access-log}' 2>/dev/null || true)
if [ "$al" != true ]; then
	if [ "${DEPLOY_ENVIRONMENT:-}" = production ]; then
		missing+=('ConfigMap ingress-nginx/ingress-nginx-controller without disable-access-log: "true"')
	else
		echo "::warning::ingress-nginx access log is not disabled (disable-access-log: \"true\"): production refuses this"
	fi
fi

if [ ${#missing[@]} -gt 0 ]; then
	echo "::error::The cluster lacks prerequisites of the manifests (docs/deployment/KUBERNETES.md, Prerequisites):"
	printf '  - %s\n' "${missing[@]}"
	exit 1
fi
echo "Cluster prerequisites present"
