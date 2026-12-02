#!/usr/bin/env bash
# resolve-previous-release.sh (issue #3271) against stub git and docker: absent
# manifest -> older tag, transient error -> retried, lasting error -> failure.
#   bash tests/k8s/resolve-previous-release.test.sh
set -euo pipefail
SCRIPT="$(cd "$(dirname "$0")" && pwd)/resolve-previous-release.sh"
WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT
FAILED=0
ok() { echo "  ✓ $*"; }
ko() { echo "  ✗ $*"; FAILED=1; }

mkdir -p "$WORK/bin"
printf '#!/usr/bin/env bash\nprintf "v2.0.0\nv1.0.0\n"\n' >"$WORK/bin/git"
cat >"$WORK/bin/docker" <<'STUB'
#!/usr/bin/env bash
# 1.0.0 is published; 2.0.0 fails with $STUB_ERR, $STUB_FAILS times.
[[ $3 == *:1.0.0 ]] && exit 0
echo x >>"$STUB_CALLS"
[ "$(wc -l <"$STUB_CALLS")" -gt "$STUB_FAILS" ] && exit 0
echo "$STUB_ERR" >&2
exit 1
STUB
chmod +x "$WORK/bin/git" "$WORK/bin/docker"
export PATH="$WORK/bin:$PATH" RETRY_DELAY=0 REGISTRY=ghcr.io/Owner
export STUB_CALLS="$WORK/calls" GITHUB_OUTPUT="$WORK/output"

run() {
	: >"$STUB_CALLS"
	: >"$GITHUB_OUTPUT"
	out="$(STUB_ERR="$1" STUB_FAILS="$2" bash "$SCRIPT" 2>&1)" && rc=0 || rc=$?
}

run 'manifest unknown' 9
[ "$rc" = 0 ] && grep -qx tag=v1.0.0 "$GITHUB_OUTPUT" && [ "$(wc -l <"$STUB_CALLS")" = 1 ] &&
	ok "manifest unknown -> older tag, no retry" || ko "absent: rc=$rc $out"

run 'Get "https://ghcr.io/v2/": EOF' 2
[ "$rc" = 0 ] && grep -qx tag=v2.0.0 "$GITHUB_OUTPUT" && grep -qx registry=ghcr.io/owner "$GITHUB_OUTPUT" &&
	ok "transient error -> retried, same tag" || ko "transient: rc=$rc $out"

run 'Get "https://ghcr.io/v2/": EOF' 9
[ "$rc" = 1 ] && [ ! -s "$GITHUB_OUTPUT" ] && [[ $out == *"not falling back"* ]] &&
	ok "lasting error -> failure, no fallback" || ko "lasting: rc=$rc $out"

exit "$FAILED"
