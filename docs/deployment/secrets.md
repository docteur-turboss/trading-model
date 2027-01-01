# Application secrets (SOPS + age)

Secret `trading-model-secrets` of each environment is committed encrypted in
`deploy/k8s/overlays/<env>/secrets.enc.yaml` (`staging-local`):
a Kubernetes Secret manifest (`stringData`, no namespace) whose
values SOPS encrypts with age. Key names stay readable. `.sops.yaml` gives one
age recipient per GitHub environment (`staging` for that file).

`deploy.yml` decrypts with the private key held in the environment secret
`SOPS_AGE_KEY` (sops reads it from the environment, never from a file):

- **Check secrets**, before any change: required keys present, the file
  decrypts, no `CHANGE_ME` value left, `GRAFANA_OIDC_ALLOWED_DOMAINS` set when
  Grafana OIDC is on.
- **Apply application secrets**, before the overlay and the chart:
  `sops decrypt <file> | release.sh apply-secrets <ns>`, so that the migration
  hooks and the restarted pods see the keys a release adds (issue #698). A rollback keeps the live Secret.

The kind CI encrypts the test values of `tests/k8s/ci-render.mjs` with the
public test-only key `tests/k8s/sops-test-key.txt` and deploys them the same
way (`tests/k8s/run-kind.sh`).

## Keys

Required in every environment: `AUTH_TOKENS` (`name:scopes:secret`, comma
separated, ADR-0059), `GRAFANA_PASSWORD`, `MYSQL_ROOT_PASSWORD`,
`MYSQL_PASSWORD`, `MYSQL_MIGRATE_PASSWORD`, `MYSQL_RETENTION_PASSWORD`,
`MYSQL_EXPORTER_PASSWORD`, `REDIS_INTERNAL_PASSWORD`,
`REDIS_ADMIN_INTERFACE_PASSWORD`, `REDIS_AUDIT_LOGGER_PASSWORD`, `REDIS_DECISION_CONSUMER_PASSWORD`,
`REDIS_MODEL_EVALUATOR_PASSWORD`, `REDIS_RISK_EXECUTION_PASSWORD`,
`REDIS_TRADER_TRAINER_PASSWORD`, `REDIS_EXPORTER_PASSWORD`,
`MYSQL_AUDIT_PASSWORD`.

Optional (Grafana OIDC, ADR-0063): `GRAFANA_OIDC_ENABLED`,
`GRAFANA_OIDC_CLIENT_ID`, `GRAFANA_OIDC_CLIENT_SECRET`, `GRAFANA_OIDC_AUTH_URL`,
`GRAFANA_OIDC_TOKEN_URL`, `GRAFANA_OIDC_API_URL`,
`GRAFANA_OIDC_ALLOWED_DOMAINS`, `GRAFANA_ROOT_URL`, `GRAFANA_BASIC_AUTH_ENABLED`.

Optional: `SIGNAL_KEY_FRED`, `SIGNAL_KEY_EIA`, `SIGNAL_KEY_TWELVEDATA`
(staging-local only: its terms are non-commercial, ADR-0075).

Optional: `CF_ACCESS_ISSUER`, `CF_ACCESS_AUDIENCE`, `CF_ACCESS_EMAIL` (admin-interface guard, ADR-0100;
absent: it answers 403 to everyone but probes).

Optional: `CLOUDFLARED_TUNNEL_TOKEN` (Cloudflare tunnel to admin-interface, [CLOUDFLARE_TUNNEL.md](CLOUDFLARE_TUNNEL.md);
absent: no tunnel pod).

Optional: `GITHUB_WRITE_TOKEN` (admin-interface: fine-grained GitHub token, this repository only,
Issues: read and write; absent: no answer can be sent). Created by the owner; replace it before it expires.

Draw passwords with `openssl rand -hex 16`: `db-migrate-user` refuses
characters outside `[A-Za-z0-9_.@%+=-]`. Never change `MYSQL_ROOT_PASSWORD`
of an initialised database in the file alone: change it in the database first.

## Set up an environment

1. `age-keygen -o <env>.key`, keep the file in the password manager, then
   `gh secret set SOPS_AGE_KEY --env <env> < <env>.key`.
2. Put its public key (`# public key:` line) as the recipient of the
   environment's rule in `.sops.yaml`.
3. Write the Secret with the real values in the format above (a file in
   memory, e.g. `/dev/shm`, deleted afterwards) and encrypt it:

```bash
sops encrypt --filename-override deploy/k8s/overlays/<env>/secrets.enc.yaml <plain.yaml> > deploy/k8s/overlays/<env>/secrets.enc.yaml
```

Then commit the file. To change a value later:
`SOPS_AGE_KEY_FILE=<env>.key sops edit deploy/k8s/overlays/<env>/secrets.enc.yaml`.
A new age key: change the recipient in `.sops.yaml`, run
`sops updatekeys <file>` with the old key, then replace `SOPS_AGE_KEY`.

A key removed from the file is removed from the live Secret by the next
deploy (`kubectl apply`): only remove a key the previous release no longer
mounts (ADR-0040).

## Rotation

Workflow `Secret Rotation` (quarterly, or manual with `dry_run`, default true) runs
`--component auto` on the staging runner: `mysql`, `migrator`, `retention`, `audit`, then `redis`
for each Redis user, one at a time, only on a healthy staging, in the `deploy-staging` concurrency
group (never during a deploy). It stops at the first failure and opens a `manuel` issue naming
the component; the issue links a PR that also carries the partial file on failure (the cluster already uses those
passwords), so merge it, fix the cause, rerun. On success it opens the same PR with the renewed
file: merge it and cut a release. `GITHUB_TOKEN` starts no CI on that PR: close and reopen it to run
the required checks. Until then `deploy.yml` (Check secrets) refuses any tag whose
file differs from the live Secret of the deployed cluster for these keys (an unreadable key also
refuses), so an older tag cannot reapply old passwords; an urgent fix waits for the rotation PR,
merged first (a rollback is not checked).
`scripts/rotate-secrets.sh` sets the new value in `SECRETS_FILE` (default the
staging-local file, `NAMESPACE` default `trading-model-staging`), applies the Secret, restarts the consumers; commit the file
afterwards. It needs the environment's age key (`SOPS_AGE_KEY_FILE`).

```bash
bash scripts/rotate-secrets.sh --component tokens      # AUTH_TOKENS entry API_KEY_NAME (default op-01) -> api-gateway
bash scripts/rotate-secrets.sh --component mysql       # MYSQL_PASSWORD (user scraper)
bash scripts/rotate-secrets.sh --component migrator    # MYSQL_MIGRATE_PASSWORD
bash scripts/rotate-secrets.sh --component retention   # MYSQL_RETENTION_PASSWORD
bash scripts/rotate-secrets.sh --component audit       # MYSQL_AUDIT_PASSWORD (user audit-logger)
DRY_RUN=true bash scripts/rotate-secrets.sh --component tokens
```

For `tokens`, the new key is written to a `0600` temporary file whose path is
logged: give it to the client, then delete the file. MySQL users rotate
without downtime: `ALTER USER ... RETAIN CURRENT PASSWORD`, Secret, restart,
`DISCARD OLD PASSWORD`. A user that already has a secondary password (an
earlier run stopped midway) is refused: run
`ALTER USER '<user>'@'%' DISCARD OLD PASSWORD`, rerun.

Redis: `REDIS_USER=<service|exporter> bash scripts/rotate-secrets.sh --component redis`
restarts the single `redis` pod, then the service (ADR-0047: no `ACL SETUSER`).
The bus pauses meanwhile (the AOF keeps the journal): pick a quiet window.

Still manual: `tokens` (the client gets the new key); `MYSQL_ROOT_PASSWORD`; `MYSQL_EXPORTER_PASSWORD` (restarts the
single `mysql` pod: quiet window, then rerun `db-migrate-user`);
`REDIS_INTERNAL_PASSWORD` (`operator`: probes and operator procedures).
