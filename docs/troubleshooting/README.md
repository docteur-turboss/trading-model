# Troubleshooting

Symptom to runbook index. For an `AppError` code seen in a response or log, see the [error code catalog](../reference/error-codes.md). For a firing alert, follow its `runbook_url` ([alert table](../operations/ALERTING.md)).

---

## Kubernetes, bus, backup, deployment

| Symptom | Runbook |
| ------- | ------- |
| Service down or not ready | [Service down](../operations/runbooks/runbook-service-down.md) |
| Pod crash loop, Pending or OOMKilled; volume or node disk full | [Infrastructure](../operations/runbooks/runbook-infrastructure.md) |
| Messages not delivered, subscriber backlog, Redis master lost | [Message bus outage](../operations/runbooks/runbook-message-bus-outage.md) |
| Backup, off-site copy or retention job failed or stale | [Backup monitoring](../deployment/BACKUP_DR.md#monitoring) |
| Database lost or to restore; corrupted data | [Database failover](../operations/runbooks/runbook-database-failover.md), [data corruption](../operations/runbooks/runbook-data-corruption.md) |
| Deployment or migration failed | [Deployment failure](../operations/runbooks/runbook-deployment-failure.md) |
| `Lock schema_migrations not obtained within 120s: another migration is running`, or `Applied migrations changed since they ran: <ids>` | [Deployment failure, Database Rollback](../operations/runbooks/runbook-deployment-failure.md#database-rollback) |
| Redis `WRONGPASS` or `NOPERM` in a service log (its ACL user, ADR-0047) or in the redis-exporter log; sentinel quorum lost | [Redis ACL users](../architecture/databases.md#redis--who-uses-it-with-which-keys), [RedisDown (exporter)](../operations/runbooks/runbook-infrastructure.md#redisdown), [RedisSentinelQuorumLost](../operations/runbooks/runbook-infrastructure.md#redissentinelquorumlost) |
| SVID or certificate expired | [Certificate expiry](../operations/runbooks/runbook-certificate-expiry.md) |
| Other (latency, auth, market data, trainer, risk) | [All runbooks](../operations/runbooks/) |

---

## Docker Compose (local)

Start with `docker compose ps`, then `docker compose logs <service-name>`.

| Symptom | Likely cause | Fix |
| ------- | ------------ | --- |
| Container exits immediately | SVID not ready yet on first boot | Expected on first `docker compose up`: `spiffe-helper` writes the SVID, then the service restarts successfully |
| Table not found | Migrations not applied | `docker compose up -d` runs the `migrate` service; check `docker compose logs migrate` |
| `Authentication failed` (audit-logger) | Volume created before authentication (ADR-0067) | `docker compose down -v`, or use the localhost exception (see the `mongo` service) |
| `502 Bad Gateway` on `/v1/...` | api-gateway down, or no SVID in `svid-edge` | `docker compose logs edge-proxy spiffe-helper-edge`; check `api-gateway` health |
| `403` from the gateway | Caller identity not in the gateway ACL | The ACL allows only `edge-proxy` (`acl-config.ts`); check the SPIRE entry `spiffe-helper-edge` |
| `401` on `/v1/...` | Missing or unknown `x-api-key` | Use a value of the gateway's `AUTH_TOKENS` |
| `404` on any path but `/v<n>`, `/ping` | Expected: no UI is served (ADR-0018) | — |
| `ECONNREFUSED` on startup | SVID not written yet / SPIRE not ready| Check `docker compose logs spiffe-helper-<short name>` (`-gateway`, `-scraper`, `-risk`…, see `docker-compose.yml`) and `spire-agent`; wait for entries |
| Certificate errors in logs | Stale SVID or missing bundle | `docker compose restart <svc>` to re-fetch the SVID via `spiffe-helper` |
| `UNABLE_TO_VERIFY_LEAF_SIGNATURE` | mTLS misconfiguration | Verify the service CA bundle (`bundle.pem`) matches the SPIRE trust domain |
| SVID renewal failed | SPIRE agent attestation problem | Check `docker compose logs spire-agent`; `docker compose up -d --force-recreate spire-bootstrap spire-agent` (`spire-bootstrap` runs first: fresh token and bundle; the agent drops an expired cached SVID itself) |
| `curl -k` (no `--cert`) to a service `/ping` fails | Expected: no client SVID | Services only accept SPIFFE mTLS clients. For health, use `docker exec trading-gateway wget -qO- http://localhost:3001/ping`; or the gateway through `http://localhost:8449/v1/...` |
| `husky` `commit-msg` hook fails | Commit message format invalid | See [commit standards](../standards/commit-standards.md) |
| `husky` not running | Git hooks path not set | Run `bun run prepare` |
| `LF will be replaced by CRLF` | Line ending mismatch | `git config core.autocrlf false` in the repo, see [Windows line endings](../getting-started/quickstart.md#windows-line-endings) |
| `bun run lint` fails on formatting on Windows, CI passes | Working tree checked out with CRLF | Renormalize the checkout, see [Windows line endings](../getting-started/quickstart.md#windows-line-endings) |

---

## Getting help

Open a GitHub issue with the full error message and `docker compose logs` output.
