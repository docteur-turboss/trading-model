#!/usr/bin/env bash
# Backup and restore of the SealedSecrets controller keys (issue #328):
# scripts/backup-sealed-secrets-key.sh and scripts/restore-sealed-secrets-key.sh
# against stub `kubectl` and `rclone` commands (the real loop, with a real
# controller on kind, is tests/k8s/sealed-secrets-key-drill.sh). Checks: the
# keys reach the bucket encrypted for every recipient, no plaintext is ever
# written, exit 1 and nothing in the bucket when no key is found, the export,
# age or the copy fails; the restore picks the newest backup (or
# --timestamp), refuses a wrong key before applying anything, restarts the
# controller, and fails when a restored key is not found by name afterwards;
# sealed-secrets-backup-identity.sh applies a Role limited to list Secrets and
# prints a kubeconfig for it on stdout only, --rotate replaces the token, and
# it refuses kube-system; install-sealed-secrets.sh refuses kube-system and a
# controller.yaml whose checksum does not match (ADR-0035).
# Needs bash and age.
#   bash tests/backup/sealed-secrets-key.test.sh
set -euo pipefail

# shellcheck source=test-lib.sh
source "$(dirname "$0")/test-lib.sh"
BACKUP="$ROOT/scripts/backup-sealed-secrets-key.sh"
RESTORE="$ROOT/scripts/restore-sealed-secrets-key.sh"

age_keys operator escrow foreign
OPERATOR="$(pub operator)" ESCROW="$(pub escrow)"

# Plaintext marker of the fake private keys: must never be found on disk
# outside the stub cluster.
MARKER="UExBSU5URVhULVBSSVZBVEUtS0VZ"
mkdir -p "$WORK/bin" "$WORK/tmp"

# --- stub kubectl --------------------------------------------------------------
# STUB_KEYS: number of key Secrets the cluster holds; STUB_EXPORT_FAIL=1: the
# export (go-template) fails; STUB_CONTROLLER=1: the controller Deployment
# exists; STUB_LOST=1: the keys vanish after apply; STUB_PARTIAL=1: the last
# applied key is missing but the cluster holds a key of its own (same count). Calls are logged in
# $STUB_STATE/calls, applied manifests in $STUB_STATE/applied.yaml (the stub
# cluster: plaintext there is expected).
stub kubectl <<'EOF'
#!/usr/bin/env bash
echo "kubectl $*" >>"$STUB_STATE/calls"
args=" $* "
case "$args" in
*" config view "*"cluster.server"*) [ "${STUB_NO_CONTEXT:-0}" = 1 ] || echo "https://api.example.net:6443" ;;
*" config view "*"certificate-authority-data"*) [ "${STUB_NO_CONTEXT:-0}" = 1 ] || echo "Q0EtREFUQQ==" ;;
*" get secret sealed-secrets-key-backup-token "*)
	[ "${STUB_NO_TOKEN:-0}" = 1 ] || printf '%s' "stub-sa-token" | base64
	;;
*" delete secret sealed-secrets-key-backup-token "*) exit 0 ;;
*" get secret "*"-o name"*)
	if [ -f "$STUB_STATE/applied.yaml" ] && [ "${STUB_PARTIAL:-0}" = 1 ]; then
		echo "secret/sealed-secrets-keyown"
		sed -n 's/^    name: /secret\//p' "$STUB_STATE/applied.yaml" | sed '$d'
	elif [ -f "$STUB_STATE/applied.yaml" ] && [ "${STUB_LOST:-0}" != 1 ]; then
		sed -n 's/^    name: /secret\//p' "$STUB_STATE/applied.yaml"
	elif [ ! -f "$STUB_STATE/applied.yaml" ]; then
		for i in $(seq 1 "${STUB_KEYS:-0}"); do echo "secret/sealed-secrets-key$i"; done
	fi
	;;
*" get secret "*"-o go-template="*)
	[ "${STUB_EXPORT_FAIL:-0}" = 1 ] && { echo "error: export" >&2; exit 1; }
	printf 'apiVersion: v1\nkind: List\nitems:\n'
	for i in $(seq 1 "${STUB_KEYS:-0}"); do
		printf -- '- apiVersion: v1\n  kind: Secret\n  type: kubernetes.io/tls\n  metadata:\n    name: sealed-secrets-key%s\n    labels:\n      sealedsecrets.bitnami.com/sealed-secrets-key: "active"\n  data:\n    tls.key: %s%s\n' "$i" "$MARKER" "$i"
	done
	;;
*" get namespace "*) exit 0 ;;
*" apply -f - "*) cat >"$STUB_STATE/applied.yaml" ;;
*" get deployment "*) [ "${STUB_CONTROLLER:-0}" = 1 ] ;;
*" rollout "*) exit 0 ;;
*) echo "stub kubectl: unexpected $*" >&2; exit 1 ;;
esac
EOF
# --- stub rclone: `:s3:<path>` is $STUB_S3/<path> --------------------------------
stub rclone <<'EOF'
#!/usr/bin/env bash
[ "${STUB_RCLONE_FAIL:-0}" = 1 ] && { echo "stub rclone: unreachable" >&2; exit 1; }
path() { echo "$STUB_S3/${1#:s3:}"; }
case "$1" in
copy)
	shift
	while [ "$1" != "--files-from" ]; do shift; done
	list="$2" src="$3" dest="$(path "$4")"
	while read -r f; do mkdir -p "$(dirname "$dest/$f")"; cp "$src/$f" "$dest/$f"; done <"$list"
	;;
lsf) d="$(path "${!#}")"; [ -d "$d" ] && ls "$d" ;;
copyto) cp "$(path "$2")" "$3" ;;
*) echo "stub rclone: unexpected $*" >&2; exit 1 ;;
esac
EOF
mkdir -p "$WORK/nosleep"
printf '#!/bin/sh\nexit 0\n' >"$WORK/nosleep/sleep"
chmod +x "$WORK/nosleep/sleep"

export PATH="$WORK/bin:$PATH" TMPDIR="$WORK/tmp" MARKER
export BACKUP_S3_BUCKET="s3://bucket/prefix"
export STUB_S3="$WORK/s3"
BUCKET_DIR="$STUB_S3/bucket/prefix/sealed-secrets-key"

# fresh: new stub cluster and empty bucket.
fresh() {
	rm -rf "$STUB_S3" "$WORK/state"
	mkdir -p "$WORK/state"
	export STUB_STATE="$WORK/state"
}
# no_plaintext <name>: the marker is nowhere on disk but in the stub cluster.
no_plaintext() {
	if grep -rqF "$MARKER" "$STUB_S3" "$WORK/tmp" "$WORK/dest" 2>/dev/null; then
		failed "$1: plaintext key written to disk"
	else
		pass "$1: no plaintext on disk"
	fi
}
backup() {
	BACKUP_AGE_RECIPIENTS="${RECIPIENTS-$OPERATOR $ESCROW}" bash "$BACKUP" "$@" >"$WORK/out.log" 2>&1
}
backups() { find "$STUB_S3" -name '*.yaml.age' 2>/dev/null | wc -l | tr -d ' '; }

echo "backup-sealed-secrets-key.sh"
on_failure() { indent "$(cat "$WORK/out.log")"; }
said() { grep -q -- "$1" "$WORK/out.log"; }
called() { grep -q -- "$1" "$STUB_STATE/calls"; }
applied() { grep -q "$1" "$STUB_STATE/applied.yaml"; }
fresh
STUB_KEYS=3 check "3 keys: exit 0" backup --dest "$WORK/dest"
FILE="$(find "$BUCKET_DIR" -name 'sealed-secrets-key_*.yaml.age' 2>/dev/null | head -1)"
check "copied to <bucket>/sealed-secrets-key/sealed-secrets-key_<TIMESTAMP>.yaml.age" \
	grep -qE '^sealed-secrets-key_[0-9]{4}-[0-9]{2}-[0-9]{2}_[0-9]{6}\.yaml\.age$' <<<"$(basename "${FILE:-none}")"
decrypts_all() {
	[ -n "$FILE" ] &&
		[ "$(age -d -i "$WORK/$1.txt" "$FILE" | grep -c "tls.key: ${MARKER}")" -eq 3 ]
}
for k in operator escrow; do
	check "the ${k} key decrypts all 3 keys" decrypts_all "$k"
done
same_dest() { [ -n "$FILE" ] && cmp -s "$FILE" "$WORK/dest/$(basename "$FILE")"; }
check "--dest keeps the same encrypted file" same_dest
no_plaintext "successful backup"
check "temporary directory removed" test -z "$(ls -A "$WORK/tmp")"
check "reads the default controller namespace sealed-secrets" called "-n sealed-secrets get secret"
check "one read of the cluster: count, log and export agree" test "$(grep -c "get secret" "$STUB_STATE/calls")" -eq 1
check "logs the names of the exported keys" said "3 key(s): sealed-secrets-key1 sealed-secrets-key2 sealed-secrets-key3"
fresh
SEALED_SECRETS_NAMESPACE=other-ns STUB_KEYS=1 backup >/dev/null 2>&1 || true
check "SEALED_SECRETS_NAMESPACE picks the namespace" called "-n other-ns get secret"

# refused <name> <env...>: the backup exits 1 and leaves no file in the bucket.
refused() {
	local name="$1"
	shift
	fresh
	rm -rf "$WORK/dest"
	if env "$@" bash -c 'BACKUP_AGE_RECIPIENTS="${RECIPIENTS-$0}" bash "$1" --dest "$2"' "$OPERATOR $ESCROW" "$BACKUP" "$WORK/dest" >"$WORK/out.log" 2>&1; then
		failed "${name}: exit 0"
	elif [ "$(backups)" -ne 0 ] || [ -n "$(find "$WORK/dest" -type f 2>/dev/null)" ]; then
		failed "${name}: a file was left"
	else
		pass "${name}: exit 1, nothing written"
	fi
	no_plaintext "$name" >/dev/null
}
refused "no key in the namespace" STUB_KEYS=0
refused "export fails" STUB_KEYS=2 STUB_EXPORT_FAIL=1
refused "no recipient" STUB_KEYS=2 RECIPIENTS=
refused "invalid recipient (age fails)" STUB_KEYS=2 RECIPIENTS=age1notakey
refused "fewer recipients than BACKUP_MIN_RECIPIENTS" STUB_KEYS=2 RECIPIENTS="$OPERATOR" BACKUP_MIN_RECIPIENTS=2
refused "no off-site bucket" STUB_KEYS=2 BACKUP_S3_BUCKET=
fresh
STUB_KEYS=2 STUB_RCLONE_FAIL=1 check "off-site copy fails: exit 1" not backup
no_plaintext "failed copy"

echo "restore-sealed-secrets-key.sh"
# Two backups: an old one with 1 key, the newest with 2.
fresh
STUB_KEYS=1 backup
OLD="$(basename "$(find "$BUCKET_DIR" -name '*.yaml.age')")"
mv "$BUCKET_DIR/$OLD" "$BUCKET_DIR/sealed-secrets-key_2026-01-01_000000.yaml.age"
STUB_KEYS=2 backup
SAVED_S3="$WORK/s3-saved"
rm -rf "$SAVED_S3"
cp -r "$STUB_S3" "$SAVED_S3"

# restore <args...>: on a new stub cluster with the two backups.
restore() {
	rm -rf "$WORK/state" "$STUB_S3"
	mkdir -p "$WORK/state"
	cp -r "$SAVED_S3" "$STUB_S3"
	bash "$RESTORE" "$@" >"$WORK/out.log" 2>&1
}
applied_keys() { grep -c '^  kind: Secret$' "$STUB_STATE/applied.yaml" 2>/dev/null || echo 0; }

# restores <number of keys> <restore args...>
restores() {
	local keys="$1"
	shift
	restore "$@" &&
		[ "$(applied_keys)" -eq "$keys" ]
}
check "newest backup restored (2 keys) with the escrow key" restores 2 --identity "$WORK/escrow.txt"
no_plaintext "restore" >/dev/null
check "restore leaves no temporary file" test -z "$(ls -A "$WORK/tmp")"
check "no controller yet: not restarted" not called "rollout restart"
OPERATOR_KEY=(--identity "$WORK/operator.txt")
check "--timestamp restores that backup" restores 1 "${OPERATOR_KEY[@]}" --timestamp 2026-01-01_000000
restarted() {
	restore "${OPERATOR_KEY[@]}" &&
		called "rollout restart deployment sealed-secrets-controller"
}
STUB_CONTROLLER=1 check "running controller restarted" restarted
if restore --identity "$WORK/foreign.txt" || [ -f "$STUB_STATE/applied.yaml" ]; then
	failed "a key that does not decrypt the backup: accepted or applied"
else
	pass "a key that does not decrypt the backup: exit 1, nothing applied"
fi
check "absent --timestamp: exit 1" not restore "${OPERATOR_KEY[@]}" --timestamp 2025-01-01_000000
STUB_LOST=1 check "keys missing after apply: exit 1" not restore "${OPERATOR_KEY[@]}"
partial_named() {
	! restore "${OPERATOR_KEY[@]}" &&
		said "missing in sealed-secrets after the restore: sealed-secrets-key2"
}
STUB_PARTIAL=1 check "a restored key missing, hidden by a key of the new controller: exit 1, named" partial_named
BACKUP_S3_BUCKET=s3://bucket/empty check "empty bucket: exit 1" not restore "${OPERATOR_KEY[@]}"
NEWEST="$(find "$SAVED_S3" -name '*.yaml.age' | sort | tail -1)"
check "--file restores a local encrypted export" restores 2 "${OPERATOR_KEY[@]}" --file "$NEWEST"
check "--file with --offsite: exit 1" not restore "${OPERATOR_KEY[@]}" --file "$NEWEST" --offsite

echo "sealed-secrets-backup-identity.sh"
IDENTITY="$ROOT/scripts/sealed-secrets-backup-identity.sh"
# identity <args...>: kubeconfig on $WORK/identity.out, messages on .log.
identity() {
	fresh
	bash "$IDENTITY" "$@" >"$WORK/identity.out" 2>"$WORK/identity.log"
}
on_failure() { indent "$(cat "$WORK/identity.log" "$WORK/identity.out")"; }
check "exit 0" identity
# The Role: list on secrets, nothing else.
RULES="$(sed -n '/^kind: Role$/,/^---$/p' "$STUB_STATE/applied.yaml" | sed -n '/^rules:/,/^---$/p')"
list_secrets_only() {
	grep -qF 'resources: ["secrets"]' <<<"$RULES" &&
		grep -qF 'verbs: ["list"]' <<<"$RULES" &&
		[ "$(grep -c 'verbs:' <<<"$RULES")" -eq 1 ] &&
		[ "$(grep -c 'resources:' <<<"$RULES")" -eq 1 ]
}
check "Role allows list on secrets only" list_secrets_only
check "objects in sealed-secrets" applied '^  namespace: sealed-secrets$'
check "token Secret bound to the ServiceAccount" applied '^type: kubernetes.io/service-account-token$'
# printed <line pattern>: the kubeconfig on stdout holds it.
printed() { grep -q "$1" "$WORK/identity.out"; }
kubeconfig() {
	printed '^      token: stub-sa-token$' &&
		printed '^      server: https://api.example.net:6443$' &&
		printed '^      certificate-authority-data: Q0EtREFUQQ==$' &&
		printed '^current-context: sealed-secrets-key-backup$'
}
check "stdout is the kubeconfig of the ServiceAccount (server, CA, token)" kubeconfig
check "token only on stdout" not grep -q 'stub-sa-token' "$WORK/identity.log"
clean_stdout() { printed '^apiVersion: v1$' && ! grep -qE '^\[|✓|✗' "$WORK/identity.out"; }
check "messages kept off stdout" clean_stdout
identity --server https://10.0.0.1:6443 >/dev/null 2>&1 || true
check "--server overrides the context server" printed '^      server: https://10.0.0.1:6443$'
SEALED_SECRETS_NAMESPACE=other-ns identity >/dev/null 2>&1 || true
check "SEALED_SECRETS_NAMESPACE picks the namespace" applied '^  namespace: other-ns$'
identity --rotate >/dev/null 2>&1 || true
check "--rotate deletes the previous token" called 'delete secret sealed-secrets-key-backup-token'
# Exit 1, no kubeconfig, nothing applied.
identity_refused() {
	! identity &&
		[ ! -s "$WORK/identity.out" ] &&
		[ ! -f "$STUB_STATE/applied.yaml" ]
}
SEALED_SECRETS_NAMESPACE=kube-system check "kube-system refused (it would list every Secret there): exit 1, nothing applied" identity_refused
STUB_NO_CONTEXT=1 check "no server or CA in the context: exit 1, nothing applied" identity_refused
no_token() { ! identity && [ ! -s "$WORK/identity.out" ]; }
STUB_NO_TOKEN=1 PATH="$WORK/nosleep:$PATH" check "no token issued: exit 1, no kubeconfig" no_token

echo "install-sealed-secrets.sh"
INSTALL="$ROOT/scripts/install-sealed-secrets.sh"
# stub curl: writes a controller.yaml that is not the pinned release.
stub curl <<'EOF'
#!/usr/bin/env bash
while [ "$1" != "-fsSLo" ]; do shift; done
echo "kind: Tampered" >"$2"
EOF
on_failure() { indent "$(cat "$WORK/out.log")"; }
install() { bash "$INSTALL" >"$WORK/out.log" 2>&1; }
install_refused() { ! install && [ ! -s "$STUB_STATE/calls" ]; }
fresh
SEALED_SECRETS_NAMESPACE=kube-system check "kube-system refused: exit 1, kubectl never called" install_refused
fresh
tampered() { install_refused && said "does not match its pinned sha256"; }
check "controller.yaml checksum mismatch: exit 1, nothing applied" tampered

finish "All SealedSecrets key backup tests passed"
