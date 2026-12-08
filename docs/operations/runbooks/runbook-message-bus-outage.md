# Runbook: Message Bus Outage

**Severity:** L1 (`MessageDeliveryLowSuccessRate` and the alerts of the sections below)

## Architecture Context

The bus is a library in each service over the shared Redis ([ADR-0073](../../adr/0073-message-bus-as-a-redis-streams-library.md)); there is no broker service to restart. Journal key: `trading-model:message-manager:journal:<topic>`, one consumer group per subscriber service. Inspect a backlog with `XPENDING <journal key> <service>`; never `KEYS`. Messages for a service that is down wait up to the 24 h trim of the journal.

## Initial Triage

1. Redis master and sentinels: [runbook-database-failover#redis-failover](runbook-database-failover.md#redis-failover).
2. Logs of the publisher or subscriber (`kubectl logs -n trading-model deployment/<service>`).

## Common Causes

### 1. Redis down

**Symptoms:** publishers and subscribers log Redis errors, readiness fails on `redis`.  
**Fix:** [runbook-database-failover#redis-failover](runbook-database-failover.md#redis-failover).

Consumers reconnect on their own; publishes refused meanwhile are logged by the publisher.

### 2. Subscriber failing or refusing messages

**Symptoms:** `BusDeadLetters` on one topic. The subscriber retries up to 10 times (20 s cap) before dead-lettering.  
**Fix:** read the subscriber logs for the refusal (payload schema, handler error) and fix the cause, then replay (4).

### 3. Backlog of a subscriber

**Symptoms:** `XPENDING <journal key> <service>` shows old entries; the subscriber is down or its handler throws.  
**Fix:** bring the service back; the backlog drains by itself. Past 24 h: see 5.

**Retired topic or a service that dropped a topic (issue #2479):** its consumer group never drains. Remove it by hand once the code without the topic runs everywhere (no N-1 left), on the Redis master (`$REDIS_MASTER`, see [Redis Failover](runbook-database-failover.md#redis-failover)) as the ACL user `operator` (only `XGROUP` and `SREM` under the bus prefix), once per group of the topic:

```sh
kubectl exec -n trading-model "$REDIS_MASTER" -c redis -- sh -c '
P=trading-model:message-manager
export REDISCLI_AUTH="$REDIS_INTERNAL_PASSWORD"
redis-cli --tls --cacert /etc/redis-tls/ca.crt --sni redis -p 6380 --user operator XGROUP DESTROY "$P:journal:<topic>" <service>
redis-cli --tls --cacert /etc/redis-tls/ca.crt --sni redis -p 6380 --user operator SREM "$P:journal-groups" "<topic>|<service>"'
```

The undelivered entries of that group are lost. A group of a live topic that a subscriber still declares is recreated at its next start: remove it only after that service stopped consuming the topic.

### 4. Dead letters stuck, refused or lost

**Symptoms:** `BusDeadLetters` (warning). Dead letters are in the stream `trading-model:message-manager:dead:<topic>`.

**Inspect, replay, delete** (inside an audit-logger pod; `<operator>` is recorded as the actor of the `dlq.*` audit event: a pseudonym (`op-01`) matching `[A-Za-z0-9_-]{1,64}`):

```
node services/audit-logger/dist/application/dlq-cli.js <operator> list <topic> [after]
node services/audit-logger/dist/application/dlq-cli.js <operator> replay <topic> <id>...
node services/audit-logger/dist/application/dlq-cli.js <operator> delete <topic> <id>...
```

`list` prints 100 entries at most: pass the id of the last one as `after` for the next page. A replay gives the entry back to the group that failed. Fix the cause first, or it is dead-lettered again. Replay or delete within 7 days, or the message is purged (ADR-0073 §4). The alert stays until the dead streams are empty.

### 5. Journal entries trimmed before delivery

**Symptoms:** `JournalEntriesTrimmed` (critical) with `topic` and `service`; the subscriber logs `Journal entry trimmed before delivery: message lost` with the entry id.
**Cause:** `service` did not receive its messages for more than 24 h (ADR-0073). They are gone from the journal and not dead-lettered. Only the named `service` is affected: the other groups of the topic keep their own entries.
**Fix:** bring `service` back up. Then recover what it missed from the source: re-scrape the candles for `market.*` topics; for `audit-logger`, accept the gap and run `chain-cli.js acknowledge-loss` if its chain reports a loss (runbook-audit-chain-broken).

### 6. No subscriber on a topic

**Symptoms:** `MessagesUnrouted` (warning) with `topic`: publishers drop the messages of a topic no service subscribed to (log `Message dropped: no subscriber for its topic`).
**Fix:** check that the subscribing service is up and that its logs show no subscription or Redis error. audit-logger subscribes to the training, dlq and risk topics: if all of them are unrouted, look at audit-logger and Redis first.

### 7. Entries dropped: unreadable or publisher rejected

**Symptoms:** `BusJournalUnreadable` (warning, `mm_journal_unreadable_total`): entries whose message field is not JSON were acknowledged and dropped. `BusPublisherRejected` (critical, `bus_publisher_rejected_total`, labels `topic`, `publisher`): entries whose publisher is not allowed on the topic (`EVENT_PUBLISHERS`) were dropped.
**Fix:** read the subscriber logs for the dropped entry. Unreadable: find the publisher that writes non-JSON (version skew, manual `XADD`). Rejected: a service publishes on a topic it does not own. Fix its code or `EVENT_PUBLISHERS`; if no deployed change explains the `publisher`, treat it as spoofing (a compromised service or Redis access) and rotate the Redis credentials.

## Recovery Verification

```bash
# 1. Readiness of the affected service
kubectl exec -n trading-model deployment/<service> -- wget -qO- http://localhost:3001/health/ready

# 2. Pending entries drain: `XPENDING <journal key> <service>` falls to 0, JournalBacklogOld resolves
```
