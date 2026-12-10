# shellcheck shell=sh
# Sourced by bootstrap.sh and k8s-entries.sh (SERVER, SOCK set by the caller).
# ADR-0065: 4 h, as default_x509_svid_ttl of server.conf (CertificateExpiry fires below 90 min left).
SVID_TTL=14400

# upsert_entry "<entry show output>" <entry flags...>: creates the entry, or moves an existing
# one to SVID_TTL (entries made before ADR-0065 carry 1 h). `entry update` replaces every field.
upsert_entry() {
  shown=$1
  shift
  entry_id=$(printf '%s\n' "$shown" | sed -n 's/^Entry ID *: //p' | head -n 1)
  if [ -z "$entry_id" ]; then
    "$SERVER" entry create -socketPath "$SOCK" "$@" -x509SVIDTTL "$SVID_TTL"
  elif ! printf '%s\n' "$shown" | grep -q "^X509-SVID TTL *: ${SVID_TTL}\$"; then
    "$SERVER" entry update -socketPath "$SOCK" -entryID "$entry_id" "$@" -x509SVIDTTL "$SVID_TTL"
  fi
}
