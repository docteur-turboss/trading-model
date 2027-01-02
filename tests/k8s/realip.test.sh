#!/usr/bin/env bash
# Real nginx (the edge-proxy image) with the realip.inc the chart renders for every
# environment and the anonymizing map of default.conf (issue #732):
#   - X-Forwarded-For from a peer inside the overlay's trusted CIDR -> the
#     right-most entry (5.6.7.8), truncated, is logged
#   - the same header from a peer outside it -> ignored, the peer's /24 is logged
# Needs docker and helm. Usage: bash tests/k8s/realip.test.sh
set -euo pipefail
cd "$(dirname "$0")/../.."
export MSYS_NO_PATHCONV=1
IMAGE=$(grep -oE 'nginx:[^ ]+@sha256:[0-9a-f]+' docker-compose.yml | head -1)
CURL_IMAGE="curlimages/curl:8.11.1@sha256:c1fe1679c34d9784c1b0d1e5f62ac0a79fca01fb6377cdd33e90473c6f9f9a69" # multi-arch index
P=realip-test-$$
W="$PWD/.realip-test-$$"
mkdir "$W"
cleanup() { docker rm -f "$P-nginx" "$P-admin" >/dev/null 2>&1 || true; docker network rm "$P-in" "$P-out" >/dev/null 2>&1 || true; rm -rf "$W"; }
trap cleanup EXIT
# 10.244.7.0/24 is inside the pod CIDR of every environment; 172.30.9.0/24 is outside all of them.
docker network create --subnet 10.244.7.0/24 "$P-in" >/dev/null
docker network create --subnet 172.30.9.0/24 "$P-out" >/dev/null
# map + log_format of default.conf: what the edge-proxy really logs. Stops before
# the rate-limit block, which needs edge-limit-key.inc (not mounted here).
awk '/^map \$remote_addr /{f=1} /^# Rate limit per real/{exit} f' deploy/helm/trading-model/files/edge-proxy/default.conf > "$W/maps.conf"
fail=0
check() { # environment net peer-ip want [x-forwarded-for]
  docker rm -f "$P-nginx" >/dev/null 2>&1 || true
  docker run -d --memory 128m --name "$P-nginx" --network "$P-$2" -v "$W/maps.conf:/etc/nginx/conf.d/00-maps.conf:ro" \
    -v "$W/server.conf:/etc/nginx/conf.d/default.conf:ro" -v "$W/realip-$1.inc:/etc/nginx/conf.d/realip.inc:ro" "$IMAGE" >/dev/null
  ip=$(docker inspect -f "{{(index .NetworkSettings.Networks \"$P-$2\").IPAddress}}" "$P-nginx")
  sleep 1
  docker run --rm --memory 64m --network "$P-$2" "$CURL_IMAGE" -s -o /dev/null -H "X-Forwarded-For: ${5:-1.2.3.4, 5.6.7.8}" "http://$ip:8080/"
  got=$(docker logs "$P-nginx" 2>&1 | grep -o '"remote_addr":"[^"]*"' | tail -1)
  if [ "$got" = "\"remote_addr\":\"$4\"" ]; then echo "ok   $1 $2 $got"; else echo "FAIL $1 $2: got $got, want $4"; fail=1; fi
}
cat > "$W/server.conf" <<'CONF'
server { listen 8080; include /etc/nginx/conf.d/realip.inc;
  access_log /dev/stdout anonymized; location / { return 200 ok; } }
CONF
C=deploy/helm/trading-model
for env in staging staging-local; do
  values=(-f "$C/values-$env.yaml")
  [ "$env" != staging-local ] || values=(-f "$C/values-staging.yaml" "${values[@]}")
  helm template t "$C" "${values[@]}" --set signalRegistry=x --show-only templates/files.yaml |
    awk '/^  realip.inc: \|/ { f = 1; next } f && !/^    / { f = 0 } f { sub(/^    /, ""); print }' >"$W/realip-$env.inc"
  grep -q set_real_ip_from "$W/realip-$env.inc" || { echo "FAIL $env: no realip.inc rendered"; exit 1; }
  check "$env" in x 5.6.7.0
  check "$env" in x 2001:db8:1:: "2001:db8:1:2:3:4:5:6"
  check "$env" in x :: "2a01::5:6:7:8"
  check "$env" out x 172.30.9.0
done
# admin.k8s.conf (ADR-0100, port 8081): any host and path reach the single upstream `admin` (never /v1 or
# the gateway) and the Access header goes through untouched. TLS lines are dropped: the stand-in
# backend speaks plain HTTP.
printf 'server { listen 3000; location / { return 200 "$host $uri $http_cf_access_jwt_assertion"; } }\n' >"$W/backend.conf"
docker run -d --memory 128m --name "$P-admin" --network "$P-in" -v "$W/backend.conf:/etc/nginx/conf.d/default.conf:ro" "$IMAGE" >/dev/null
backend=$(docker inspect -f "{{(index .NetworkSettings.Networks \"$P-in\").IPAddress}}" "$P-admin")
sed -e "s/admin-interface:3000/$backend:3000/" -e 's#https://admin#http://admin#' -e '/proxy_ssl/d' \
  deploy/helm/trading-model/files/edge-proxy/admin.k8s.conf >"$W/admin.conf"
docker rm -f "$P-nginx" >/dev/null
docker run -d --memory 128m --name "$P-nginx" --network "$P-in" -v "$W/admin.conf:/etc/nginx/conf.d/default.conf:ro" "$IMAGE" >/dev/null
ip=$(docker inspect -f "{{(index .NetworkSettings.Networks \"$P-in\").IPAddress}}" "$P-nginx")
sleep 1
got=$(docker run --rm --memory 64m --network "$P-in" "$CURL_IMAGE" -s -H "Host: other.example" -H "Cf-Access-Jwt-Assertion: tok" "http://$ip:8081/v1/orders")
if [ "$got" = "other.example /v1/orders tok" ]; then echo "ok   admin.k8s.conf $got"; else echo "FAIL admin.k8s.conf: got '$got'"; fail=1; fi
exit $fail
