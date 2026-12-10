# shellcheck shell=bash
# Shared by the tests/backup/*.test.sh scripts: scratch directory, result lines
# (a failure sets FAILED=1), assertions, fixtures, and the log/ok/fail/warn
# helpers scripts/backup-lib.sh expects its caller to define.
ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT
FAILED=0

pass() { echo "  ✓ $*"; }
failed() {
	echo "  ✗ $*"
	FAILED=1
}

log() { echo "[test] $*" >&2; }
ok() { log "$*"; }
fail() { log "$*"; }
warn() { log "$*"; }

# check <description> <command...>. The command runs as an `if` condition, so
# `set -e` is off inside it: a function used here must chain its tests with &&.
# on_failure (redefined by a test) prints what helps to read the failure.
on_failure() { :; }
check() {
	local what="$1"
	shift
	if "$@"; then
		pass "$what"
	else
		failed "$what"
		on_failure
	fi
}
not() { ! "$@"; }

indent() {
	local line
	while IFS= read -r line; do echo "      $line"; done <<<"$1"
}

# Runs a command: output in OUT, exit status in RC.
capture() {
	RC=0
	OUT="$("$@" 2>&1)" || RC=$?
}
out_has() { grep -qF -- "$1" <<<"$OUT"; }

# expect_note <name> <exit> <GitHub annotation: error|warning|none> <command...>
expect_note() {
	local name="$1" want_exit="$2" want_note="$3"
	shift 3
	capture "$@"
	if [ "$RC" -ne "$want_exit" ]; then
		failed "$name: exit $RC, expected $want_exit"
	elif [ "$want_note" = none ] && grep -qE '^::(error|warning)::' <<<"$OUT"; then
		failed "$name: unexpected annotation"
	elif [ "$want_note" != none ] && ! grep -q "^::${want_note}::" <<<"$OUT"; then
		failed "$name: no ::${want_note}:: annotation"
	else
		pass "$name"
		return
	fi
	indent "$OUT"
}

# Installs the script on stdin as $WORK/bin/<name>; the caller sets PATH.
stub() {
	mkdir -p "$WORK/bin"
	cat >"$WORK/bin/$1"
	chmod +x "$WORK/bin/$1"
}

# Stub kubectl of the restore-k8s.sh tests: logs each call to $KUBECTL_LOG,
# serves pods mongo-0 / mysql-0, a writable primary and a succeeded Job.
kubectl_recorder() {
	stub kubectl <<'STUB_EOF'
#!/usr/bin/env bash
echo "$*" >>"$KUBECTL_LOG"
# A pod reading a stream drains it (the restore pipes into kubectl exec -i).
case " $* " in *" -i "*) cat >/dev/null ;; esac
case "$*" in
*"get pods"*) echo "mongo-0" ;;
*"get service"*) echo "mysql-0" ;;
*isWritablePrimary*) echo "true" ;;
*"status.succeeded"*) echo -n 1 ;; # retention Job done
esac
exit 0
STUB_EOF
}

# age identities $WORK/<name>.txt, and the public key of one.
age_keys() {
	local k
	for k in "$@"; do
		age-keygen -o "$WORK/$k.txt" 2>/dev/null
		chmod 600 "$WORK/$k.txt"
	done
}
pub() { sed -n 's/^# public key: //p' "$WORK/$1.txt"; }

# Starts backup run `$1` of scripts/backup-lib.sh, as backup-k8s.sh does.
new_run() {
	TIMESTAMP="$1"
	OUTPUTS=()
	MANIFEST_ENTRIES=()
}
# Producer of write_dump: the plaintext `$1`.
plain() { printf '%s\n' "$1"; }
# Files under a directory, relative and sorted (nothing when it is absent).
files() { (cd "$1" 2>/dev/null && find . -type f | sed 's|^\./||' | sort); }

# mongo_manifest <backup dir> <timestamp>: the run manifest of its
# mongodb-audit archive (a run without one is refused).
mongo_manifest() {
	local f="mongodb/$2/mongodb-audit.archive.gz"
	mkdir -p "$1/manifests"
	{
		echo "{\"version\":1,\"timestamp\":\"$2\",\"entries\":["
		echo "{\"component\":\"mongodb-audit\",\"path\":\"$f\",\"size\":$(wc -c <"$1/$f" | tr -d ' '),\"sha256\":\"$(sha256sum "$1/$f" | cut -d' ' -f1)\"}"
		echo "]}"
	} >"$1/manifests/manifest_$2.json"
}

# finish <success line> [failure line]
finish() {
	if [ "$FAILED" -ne 0 ]; then
		echo "${2:-FAILED}"
		exit 1
	fi
	echo "$1"
	exit 0
}
