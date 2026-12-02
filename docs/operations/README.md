# Operations

This directory contains operational procedures, policies, and runbooks for the Trading Model platform.

## Policies & Procedures

| Document                               | Purpose                                                    |
| -------------------------------------- | ---------------------------------------------------------- |
| [SLO](slo.md)                          | Service Level Objectives and burn-rate alerting             |
| [Incident Response](incident-response.md) | Checklist, escalation, channels                          |
| [On-Call](on-call.md)                  | Rotation, responsibilities, quick commands                  |

## Runbooks

Every alert links its runbook (`runbook_url`): see the table in [ALERTING.md](ALERTING.md#alert--runbook).
Procedures that no alert triggers:

| Document                               | Purpose                                                    |
| -------------------------------------- | ---------------------------------------------------------- |
| [Grafana break-glass](runbooks/runbook-grafana-break-glass.md) | Log in to Grafana when the OIDC identity provider is down |
| [Database Failover](runbooks/runbook-database-failover.md) | Loss of `mysql-0`, MongoDB audit trail and Redis recovery, encrypted restores |
| [Data Corruption](runbooks/runbook-data-corruption.md) | Data corruption detection and recovery |
| [Deployment Failure](runbooks/runbook-deployment-failure.md) | Failed deployment rollback procedure |
