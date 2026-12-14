# Operations

## Policies & Procedures

| Document                               | Purpose                                                    |
| -------------------------------------- | ---------------------------------------------------------- |
| [SLO](slo.md)                          | Service Level Objectives and burn-rate alerting             |
| [Recovery Sheet](recovery-sheet.md)    | One page: total loss of the host                            |
| [On-Call](on-call.md)                  | Responsibilities, escalation, channels, quick commands      |

## Runbooks

Every alert links its runbook (`runbook_url`): see [alerting.yml](../../deploy/k8s/infra/config/alerting.yml).
Procedures that no alert triggers:

| Document                               | Purpose                                                    |
| -------------------------------------- | ---------------------------------------------------------- |
| [Grafana break-glass](runbooks/runbook-grafana-break-glass.md) | Log in to Grafana when the OIDC identity provider is down |
| [Database Failover](runbooks/runbook-database-failover.md) | Loss of `mysql-0`, data corruption, Redis recovery, restores |
