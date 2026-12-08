# Incident Response

Operational checklist. Severity levels (L1 to L4), the response lifecycle, roles and the regulatory notifications (GDPR 72 h, DORA, MiFID II) are defined once, in the [Incident Response Policy](../compliance/incident-response-policy.md): assess the level with its §2 table, and follow its §4 when personal or regulated data is involved (record every personal data breach in the [breach register](../compliance/breach-register.md)).

## Incident Response Process

### 1. Triage (first 5 minutes)

```
Who is affected?        → All users / subset / internal only
What is the impact?     → Data loss / downtime / degraded perf
What service is down?   → [service name]
Is there a known cause? → Recent deploy / config change / upstream outage
```

### 2. Mitigation (first 15 minutes)

- **L1/L2:** Immediately rollback if caused by recent deployment
- **L1:** Restore from backup if data loss
- **L1:** Isolate affected service if cascading failure

### 3. Resolution

- Verify service health via:
  - [Health check endpoints](on-call.md#health-check-endpoints) pass
  - Prometheus alert resolves
  - E2E smoke tests pass

## Escalation Matrix

Single maintainer, best effort: no second person or on-call tool exists.

| Step | Channel                                                                 | Expected response                                            |
| ---- | ----------------------------------------------------------------------- | ------------------------------------------------------------ |
| 1    | Pushover push for every `critical` alert (`deploy/k8s/infra/config/alertmanager.yml`) | Best effort; no automatic escalation if unacknowledged       |
| 2    | Dead man's switch (`Watchdog` alert, `DEADMAN_URL`): signals that alerting itself is down | Notification when the heartbeat stops               |
| 3    | Security incident: follow the private reporting procedure in [SECURITY.md](../../SECURITY.md) | Acknowledgement within 72 hours (SECURITY.md)   |

Covered hours, the off-hours reaction target and the data losses accepted are
in [slo.md](slo.md#outside-working-hours). Contact details are never committed.

## Communication Channels

Slack, Pushover and the dead man's switch only ([ALERTING.md](ALERTING.md)).
The owner picks a coordination channel per incident and records it in the post-mortem.

## Post-Incident Checklist

Post-mortem content and deadline:
[policy §3.5](../compliance/incident-response-policy.md#35-post-mortem). Before
closing: runbook and monitoring gaps fixed, regulatory notification assessed
(policy §4).
