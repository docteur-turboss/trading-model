# Sourced by the *.test.sh of this directory: strict mode, ROOT, a WORK directory
# removed on exit, ok / ko (exit "$FAILED" at the end) and `stub <name>` (stdin)
# to put a fake command first on PATH.
set -euo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT
FAILED=0
ok() { echo "  ✓ $*"; }
ko() { echo "  ✗ $*"; FAILED=1; }
mkdir "$WORK/bin"
export PATH="$WORK/bin:$PATH"
stub() {
	cat >"$WORK/bin/$1"
	chmod +x "$WORK/bin/$1"
	hash -r
}
