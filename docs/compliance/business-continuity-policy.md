# Business Continuity & Disaster Recovery Policy

> **Version:** 1.0  
> **Effective:** 2026-06  
> **Review:** Annual (full plan test)  
> **Regulatory alignment:** ISO 22301, NIST SP 800-34

## 1. Policy Statement

This policy defines the Business Continuity (BC) and Disaster Recovery (DR) framework for the trading-model platform. It ensures that critical platform functions can be maintained or restored within defined timeframes in the event of a disruption.

**Scope:** All services and shared packages, databases (MySQL, Redis), CI/CD infrastructure, and supporting observability stack.

## 2. Business Impact Analysis (BIA)

### 2.1 Service Criticality Classification

| Tier | Definition | Services | Maximum Tolerable Downtime (MTD) |
|---|---|---|---|
| **T1 — Critical** | Core platform function; loss immediately impacts compliance or security | cert-manager and its CSI driver (SVID issuance) | 15 minutes |
| **T2 — High** | Core business function; loss significantly impacts platform capability | audit-logger, trader-trainer | 1 hour |
| **T3 — Medium** | Supporting function; loss impacts operations but not compliance | financial-scraper, api-gateway | 4 hours |
| **T4 — Low** | Non-critical; loss has minimal operational impact | monitoring stack | 24 hours |

### 2.2 Recovery Objectives

| Service Tier | Recovery Time Objective (RTO) | Recovery Point Objective (RPO) |
|---|---|---|
| **T1 — Critical** | ≤ 15 minutes | none (no data: a lost CA is recreated) |
| **T2 — High** | ≤ 1 hour | ≤ 5 minutes |
| **T3 — Medium** | ≤ 4 hours | ≤ 1 hour |
| **T4 — Low** | ≤ 24 hours | ≤ 24 hours |

**Two RTOs, two meanings.** The service-tier RTO above is the time to get the
*service* running again when its data store is intact (restart, reschedule,
SVID re-issue): T1 cert-manager
15 minutes, T2 audit-logger and trader-trainer 1 hour. The
**data-store RTO** of [BACKUP_DR.md](../deployment/BACKUP_DR.md) (4 hours;
1 hour for trained agents) is the time to
rebuild the *data* from backups after the store is lost: new volume or cluster,
fetch from the off-site bucket, restore. It is also the "complete platform
recovery within 4 hours" of the annual full recovery drill (§ 7). A service
whose data is lost is back within the data-store RTO, not the tier RTO.

**Data RPO, as committed (ADR-0031):** the databases are recovered to within
**1 hour** of an incident: MySQL `financial_scraper`, audit trail included
(binlog archives every 30 min,
point-in-time restore over the last 72 hours, daily backups for 30 days before
that). This is the
RPO of the data behind every tier: the ≤ 5 minutes of T2 (audit-logger) is not
met for its data, which is recovered to within 1 hour.

**Loss of the single host:** recovery takes about **one day**, cluster creation
included, more than the 4 h data-store RTO
([tabletop of 2026-12-13](dr-exercise-log.md#2026-12-13--tabletop-loss-of-the-host-and-of-the-operator-key-issue-1136);
steps: [Recovery Sheet](../operations/recovery-sheet.md)). This holds once the off-site bucket is
outside the host (issue #1148); until then the backups are lost with the host (#1943).

## 3. Disaster Scenarios

### 3.1 Scenario Assessment

| Scenario | Likelihood | Impact | Tier Classification |
|---|---|---|---|
| **Single service crash** | High | Isolated | L4 — Low |
| **Database node failure** | Medium | High (data unavailable) | L2 — High |
| **Redis cluster failure** | Medium | Critical (message routing) | L1 — Critical |
| **SVID issuance outage** (cert-manager or its CSI driver) | Low | Critical (no new SVIDs) | L1 — Critical |
| **Full region failure** | Low | Critical (full platform) | L1 — Critical |
| **CI/CD pipeline compromise** | Low | High (supply chain risk) | L2 — High |
| **Cryptographic key compromise** | Low | Critical (full rebuild) | L1 — Critical |

### 3.2 Detailed Recovery Procedures

#### 3.2.1 Single Service Crash

1. **Detection:** Kubernetes auto-restart or health check failure alert
2. **Response:** Automatic — container restarted via liveness probe
3. **Recovery:** Service resumes within seconds (stateless) to minutes (stateful with warm-up)
4. **Verification:** Health endpoint returns 200

#### 3.2.2 Database Node Failure (MySQL)

1. **Detection:** Prometheus alert `MySQLDown`
2. **Response:** Kubernetes reschedules the `mysql` StatefulSet pod; its volume follows it
3. **Recovery:** restore if the volume is lost: daily dump plus binlog archives every 30 min, `restore-k8s.sh --until <instant>` (§2.2, ADR-0031)
4. **Verification:** `scripts/verify-restore-k8s.sh` after a restore, readiness of financial-scraper and audit-logger

#### 3.2.3 SVID Issuance Outage

1. **Detection:** `CertificateExpiry` (under 15 minutes left), pods stuck on a CSI mount error
2. **Impact:** No new SVIDs, no renewal. Existing SVIDs stay valid about 20 minutes after a missed renewal (1 h lifetime).
3. **Response:** [runbook-certificate-expiry](../operations/runbooks/runbook-certificate-expiry.md): cert-manager, the CSI driver, the CA Issuer `spiffe-ca`
4. **Recovery:** The CA is not backed up: if its Secret is lost, cert-manager creates a new one; restart every Deployment so that every pod trusts it

#### 3.2.4 Full Platform Outage

1. **Detection:** Complete loss of platform monitoring
2. **Response:** Maintainer notified via out-of-band communication
3. **Recovery:** follow [Disaster Recovery Without a Second Region](../deployment/BACKUP_DR.md#disaster-recovery-without-a-second-region): the manifests through `deploy.yml` (secrets from the SOPS files), the databases (`restore-k8s.sh --until`), the trainer checkpoints, then services in dependency order (§5). The compose stack is disposable and holds no reference data (ADR-0086)

## 4. Backup Strategy

Backup schedule, retention, encryption, verification and restore drills: see [BACKUP_DR.md](../deployment/BACKUP_DR.md), which is authoritative.

## 5. Dependency Order for Recovery

```
cert-manager ────────────────────┐
                                │
                                ├──► All Other Services
Database (MySQL/Redis)──────────┤
                                │
Monitoring Stack ───────────────┘
```

**Ordered recovery sequence:**

1. **Databases** — MySQL (restore from backup if needed), Redis (AOF only, not backed up, ADR-0073)
2. **cert-manager and its CSI driver** — issue the SVIDs (a new CA if it was lost)
3. **All other services** — Parallel start (financial-scraper, trader-trainer, etc.); the message bus is a library inside the 5 bus services (ADR-0073)
4. **Monitoring Stack** — Prometheus, Grafana, Loki, Jaeger

## 6. Communication During Disruption

| Stakeholder | Method | Frequency |
|---|---|---|
| **Maintainer (single role)** | Pushover and the channels of [on-call.md](../operations/on-call.md#escalation-and-channels) | Best effort, immediate for L1 |
| **Regulatory authorities** | Formal notification (by the maintainer) | Within regulatory notification timeline |

## 7. Plan Maintenance & Testing

| Activity | Frequency | Success Criteria |
|---|---|---|
| **Backup restoration test** | Every push to `development` and PRs touching backups (CI) | Restored data identical to the backed-up state |
| **Certificate expiry simulation** | Quarterly | Auto-renewal completes without manual intervention |
| **Tabletop exercise** | Annual | Maintainer executes the response within RTO |
| **Full recovery drill** | Annual | Complete platform recovery within 4 hours |
| **Regional failover** (runbook: [BACKUP_DR.md](../deployment/BACKUP_DR.md#disaster-recovery-without-a-second-region)) | Annual, with the full recovery drill; never exercised yet | New cluster, DNS and off-site data restored within the 4 h data-store RTO plus cluster creation |
| **Plan review** | Annual | All service dependencies and RTO/RPO targets verified |

Every exercise is recorded in the [DR Exercise Log](dr-exercise-log.md) (date,
scenario, environment, duration per step, gap to the RTO / RPO, actions). The
automated restore drills time each step and compare the recovery with a budget
(`RESTORE_DRILL_BUDGET_SECONDS`, see the log).
