#!/usr/bin/env bash
# Sourced by run-kind.sh and tests/k8s/probe-availability.test.sh.
# Needs $K, $NS and $API_KEY.

# Public route probed: a rollout of edge-proxy, api-gateway or audit-logger must not cut it
# (financial-scraper and trader-trainer roll with Recreate: their routes pause). PROBE_ROUTES
# (space-separated paths) overrides it.
PROBE_ROUTES="${PROBE_ROUTES:-/v1/audit-logger/events?limit=1}"

# One request to route `$1` through edge-proxy with the gateway key, body into
# file `$2`, status in PROBE_CODE (000: no answer). `kubectl port-forward`
# follows one pod and exits when it is replaced: the tunnel (PROBE_FORWARD) is
# restarted first. The key goes through a curl config on stdin, never on a
# command line or in a log.
probe_get() {
	if [ -z "${PROBE_FORWARD:-}" ] || ! kill -0 "$PROBE_FORWARD" 2>/dev/null; then
		$K -n "$NS" port-forward svc/edge-proxy "${PROBE_PORT:-18452}:8080" >/dev/null 2>&1 &
		PROBE_FORWARD=$!
		# Wait until the tunnel answers (any HTTP code), at most ~5 s: a fixed 1 s raced a slow start.
		for _ in 1 2 3 4 5 6 7 8 9 10; do
			curl -s -o /dev/null --max-time 1 "http://localhost:${PROBE_PORT:-18452}/" && break
			sleep 0.5
		done
	fi
	: >"$2"
	PROBE_CODE="$(printf 'header = "x-api-key: %s"\n' "$API_KEY" |
		curl -s -o "$2" -w '%{http_code}' --max-time 2 -K - "http://localhost:${PROBE_PORT:-18452}$1" || true)"
}

probe_stop_forward() {
	kill "${PROBE_FORWARD:-}" 2>/dev/null || true
	PROBE_FORWARD=""
}

# Availability probe (issue #703). Every 3 s, one request to each of
# PROBE_ROUTES until the file `$1` exists; writes "<requests> <failures>" to
# `$2` and each failure (route and status) to stderr. A failure is a non-2xx
# answer or a timeout that still fails after 3 retries (~3 s), so a restart of
# the tunnel is not an outage but a route without a ready pod is.
probe_availability() {
	local stop="$1" out="$2" requests=0 failures=0 try route routes
	# Split without globbing: a route may hold a `?`.
	read -ra routes <<<"$PROBE_ROUTES"
	while [ ! -e "$stop" ]; do
		for route in "${routes[@]}"; do
			for try in 1 2 3; do
				probe_get "$route" "$out.body"
				[[ "$PROBE_CODE" =~ ^2 ]] && break
				probe_stop_forward
			done
			requests=$((requests + 1))
			if ! [[ "$PROBE_CODE" =~ ^2 ]]; then
				failures=$((failures + 1))
				echo "probe: $route answered $PROBE_CODE: $(head -c 300 "$out.body" | tr '\r\n' '  ')" >&2
			fi
			echo "$requests $failures" >"$out"
		done
		# 3 routes / 3 s = 60 req/min, under the gateway RATE_LIMIT_MAX of 100
		# per 60 s: at 1 s the probe itself got 429.
		sleep 3
	done
	probe_stop_forward
}

# Waits up to ${PROBE_READY_TIMEOUT:-120} s for every route of PROBE_ROUTES to
# answer 2xx through edge-proxy, so a 404 that predates the upgrade fails here
# (with its body) and is not counted as a request the upgrade dropped.
probe_wait_ready() {
	local deadline=$((SECONDS + ${PROBE_READY_TIMEOUT:-120})) route routes body rc=0
	body="$(mktemp)"
	read -ra routes <<<"$PROBE_ROUTES"
	for route in "${routes[@]}"; do
		while :; do
			probe_get "$route" "$body"
			[[ "$PROBE_CODE" =~ ^2 ]] && break
			[ "$PROBE_CODE" != 000 ] || probe_stop_forward
			if [ "$SECONDS" -ge "$deadline" ]; then
				echo "probe: $route not ready before the upgrade, answered $PROBE_CODE: $(head -c 300 "$body" | tr '\r\n' '  ')" >&2
				rc=1
				break
			fi
			sleep 2
		done
	done
	probe_stop_forward
	rm -f "$body"
	return "$rc"
}
