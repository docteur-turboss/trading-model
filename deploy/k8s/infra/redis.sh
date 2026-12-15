#!/bin/sh
# Starts the Redis of the message bus (ADR-0073), in TLS only (ADR-0047).
#
#   redis.sh server [redis-server args...]
#   redis.sh probe      exit 0 when Redis answers PING
#
# TLS: the Secret redis-tls (tls.crt, tls.key, ca.crt; cert-manager) is mounted at
# REDIS_TLS_DIR. The clear port is closed; clients use 6380 and verify the name `redis`.
#
# Access control: the default user is off. Each bus service gets an ACL user limited
# to its streams and to the commands it uses (docs/architecture/databases.md), created
# when its REDIS_<SERVICE>_PASSWORD is set. `operator` (REDIS_INTERNAL_PASSWORD) runs
# the operator procedures and the probes; `exporter` (REDIS_EXPORTER_PASSWORD) is the
# read-only user of the metrics sidecar (ADR-0056).
set -eu

REDIS_TLS_DIR="${REDIS_TLS_DIR:-/etc/redis-tls}"
if [ -z "${REDIS_INTERNAL_PASSWORD:-}" ]; then
	echo "[redis] REDIS_INTERNAL_PASSWORD must not be empty (no ACL users would be created)" >&2
	exit 64
fi

print_args() {
	printf "%s\n" "$@"
}

# Prints, one per line, the redis-server arguments that create the users.
acl_args() {
	print_args --user default off
	# Operator procedures (runbook-message-bus-outage, retired topic): destroys a consumer group.
	print_args --user operator on ">$REDIS_INTERNAL_PASSWORD" -@all "~trading-model:message-manager:*" +ping +xgroup +srem
	# Bus users (ADR-0073, #1620): write only the journal of the topics published, consume only the topics subscribed.
	# Topic lists = EVENT_PUBLISHERS / EVENT_SUBSCRIBERS of @trading-model/contracts/event-routes (checked by bus-acl.spec.ts).
	# audit.heartbeat / audit.gap.detected left the contracts after v3.4.2 (#3259): audit-logger N-1 still reads them on rollback. Remove them here one release later.
	bus_user audit-logger "${REDIS_AUDIT_LOGGER_PASSWORD:-}" "audit.heartbeat audit.gap.detected dlq.entry.added dlq.replay.completed dlq.entries.deleted" "audit.heartbeat audit.gap.detected training.model.published dlq.entry.added dlq.replay.completed dlq.entries.deleted risk.order.transitioned risk.kill-switch.engaged risk.kill-switch.rearmed risk.kill-switch.rearm-refused risk.limits.loaded risk.promotion.loaded decision.promotion.loaded"
	bus_user trader-trainer "${REDIS_TRADER_TRAINER_PASSWORD:-}" "training.model.published" ""
	bus_user risk-execution "${REDIS_RISK_EXECUTION_PASSWORD:-}" "risk.order.transitioned risk.kill-switch.engaged risk.kill-switch.rearmed risk.kill-switch.rearm-refused risk.limits.loaded" ""
	bus_user decision-consumer "${REDIS_DECISION_CONSUMER_PASSWORD:-}" "decision.promotion.loaded risk.promotion.loaded" "" "(%RW~trading-model:decision-consumer:* +mget +get +set +eval)"
	bus_user model-evaluator "${REDIS_MODEL_EVALUATOR_PASSWORD:-}" "dlq.entry.added" "training.model.published"
	# The redis_exporter sidecar (issue #601): INFO, latency and slowlog, no key, no CONFIG GET.
	[ -z "${REDIS_EXPORTER_PASSWORD:-}" ] ||
		print_args --user exporter on ">$REDIS_EXPORTER_PASSWORD" -@all +ping +info "+client|setname" "+slowlog|get" "+slowlog|len" "+latency|latest" "+latency|histogram"
}

# $1 user, $2 password, $3 topics published, $4 topics subscribed, $5 (optional) one more selector. Every user also gets
# what ioredis sends on connect (INFO, ROLE, CLIENT SETNAME/SETINFO) and PING. A selector per
# stream (Redis 7): the journal of a published topic is written, that of a
# subscribed topic is read and acknowledged, its dead stream is written.
bus_user() {
	[ -n "$2" ] || return 0
	prefix="trading-model:message-manager"
	print_args --user "$1" on ">$2" -@all "~$prefix:journal-groups" +ping +info +role "+client|setname" "+client|setinfo" +multi +exec +sadd +smembers
	[ -z "${5:-}" ] || print_args "$5"
	for topic in $3; do
		print_args "(%RW~$prefix:journal:$topic +xadd +xdel +xgroup|create +xinfo)"
	done
	for topic in $4; do
		print_args "(%RW~$prefix:journal:$topic +xreadgroup +xpending +xclaim +xack +xgroup|create +xgroup|delconsumer +xinfo +xrange +xlen)"
		print_args "(%RW~$prefix:dead:$topic +xadd +xdel +xinfo +xrange +xlen)"
	done
}

case "${1:-}" in
server)
	shift
	# Arguments are read line by line: no password may contain a newline.
	while IFS= read -r line; do
		[ -n "$line" ] && set -- "$@" "$line"
	done <<ACL
$(acl_args)
ACL
	exec redis-server "$@" --port 0 --tls-port 6380 --tls-cert-file "$REDIS_TLS_DIR/tls.crt" \
		--tls-key-file "$REDIS_TLS_DIR/tls.key" --tls-ca-cert-file "$REDIS_TLS_DIR/ca.crt" --tls-auth-clients no
	;;
probe)
	[ "$(REDISCLI_AUTH="$REDIS_INTERNAL_PASSWORD" redis-cli --tls --cacert "$REDIS_TLS_DIR/ca.crt" --sni redis -p 6380 --user operator PING 2>/dev/null)" = PONG ]
	;;
*)
	echo "[redis] usage: redis.sh server [redis-server args...] | probe" >&2
	exit 64
	;;
esac
