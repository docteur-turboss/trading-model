#!/usr/bin/env bash
# Release N-1 of the CI k8s job: the newest stable tag merged in HEAD^1 whose
# api-gateway image is published. Only an absent manifest moves to an older tag:
# any other registry error is retried, then fails (issue #3271).
#   REGISTRY=ghcr.io/owner bash tests/k8s/resolve-previous-release.sh
set -euo pipefail
registry="${REGISTRY,,}"
for tag in $(git tag --merged HEAD^1 --sort=-v:refname | grep -E '^v[0-9]+\.[0-9]+\.[0-9]+$'); do
	image="$registry/api-gateway:${tag#v}"
	for attempt in 1 2 3; do
		if err=$(docker manifest inspect "$image" 2>&1 >/dev/null); then
			{ echo "tag=$tag"; echo "registry=$registry"; } >>"$GITHUB_OUTPUT"
			echo "Release N-1: $tag ($registry)"
			exit 0
		fi
		if [[ $err == *"manifest unknown"* || $err == *"no such manifest"* ]]; then
			echo "::warning::Release N-1: $tag skipped, no image $image ($err)"
			continue 2
		fi
		echo "::warning::Release N-1: $image not read, attempt $attempt/3 ($err)"
		[ "$attempt" = 3 ] || sleep "${RETRY_DELAY:-10}"
	done
	echo "::error::Release N-1: registry error on $image, not falling back to an older release ($err)"
	exit 1
done
echo "::error::Release N-1: no stable tag merged in HEAD^1 has published images in $registry"
exit 1
