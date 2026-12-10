# Application secrets (SOPS + age)

Secret `trading-model-secrets` of each environment is committed encrypted in
`deploy/k8s/overlays/<env>/secrets.enc.yaml` (`staging`, `staging-local`,
`production`): a Kubernetes Secret manifest (`stringData`, no namespace) whose
values SOPS encrypts with age. Key names stay readable. `.sops.yaml` gives one
age recipient per GitHub environment: `staging` for the staging and
staging-local files, `production` for production.

`deploy.yml` decrypts with the private key held in the environment secret
`SOPS_AGE_KEY` (sops reads it from the environment, never from a file):

- **Check secrets**, before any change: required keys present, the file
  decrypts, no `CHANGE_ME` value left, the Grafana OIDC keys in production
  (`scripts/check-grafana-oidc.sh`, ADR-0063).
- **Apply application secrets**, before the migrations:
  `sops decrypt <file> | deploy-release.sh apply-secrets <ns>`, so that
  `db-migrate-user` and the pods restarted by the overlay see the keys a
  release adds (issue #698). A rollback keeps the live Secret.

The kind CI encrypts the test values of `tests/k8s/ci-render.mjs` with the
public test-only key `tests/k8s/sops-test-key.txt` and deploys them the same
way (`tests/k8s/run-kind.sh`).

## Keys

Required in every environment: `AUTH_TOKENS` (`name:scopes:secret`, comma
separated, ADR-0059), `GRAFANA_PASSWORD`, `MYSQL_ROOT_PASSWORD`,
`MYSQL_PASSWORD`, `MYSQL_MIGRATE_PASSWORD`, `MYSQL_RETENTION_PASSWORD`,
`MYSQL_EXPORTER_PASSWORD`, `REDIS_INTERNAL_PASSWORD`,
`REDIS_AUDIT_LOGGER_PASSWORD`, `REDIS_DECISION_CONSUMER_PASSWORD`,
`REDIS_MODEL_EVALUATOR_PASSWORD`, `REDIS_RISK_EXECUTION_PASSWORD`,
`REDIS_TRADER_TRAINER_PASSWORD`, `REDIS_EXPORTER_PASSWORD`,
`MONGO_ROOT_PASSWORD`, `MONGO_AUDIT_PASSWORD`, `MONGO_AUDIT_KEYFILE`,
`MONGO_BACKUP_PASSWORD`, `MONGO_EXPORTER_PASSWORD`.

Required in production, optional elsewhere (ADR-0063): `GRAFANA_OIDC_ENABLED`,
`GRAFANA_OIDC_CLIENT_ID`, `GRAFANA_OIDC_CLIENT_SECRET`, `GRAFANA_OIDC_AUTH_URL`,
`GRAFANA_OIDC_TOKEN_URL`, `GRAFANA_OIDC_API_URL`,
`GRAFANA_OIDC_ALLOWED_DOMAINS`, `GRAFANA_ROOT_URL`, `GRAFANA_BASIC_AUTH_ENABLED`.

Optional: `SIGNAL_KEY_FRED`, `SIGNAL_KEY_EIA`, `SIGNAL_KEY_TWELVEDATA`
(staging-local only: its terms are non-commercial, ADR-0075).

Draw passwords with `openssl rand -hex 16`: `db-migrate-user` refuses
characters outside `[A-Za-z0-9_.@%+=-]`. `MONGO_AUDIT_KEYFILE`: 6 to 1024
base64 characters. Never change `MYSQL_ROOT_PASSWORD` or `MONGO_ROOT_PASSWORD`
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

A quarterly reminder issue (workflow `Secret Rotation Reminder`) points here.
`scripts/rotate-secrets.sh` sets the new value in `SECRETS_FILE` (default the
production file), applies the Secret, restarts the consumers; commit the file
afterwards. It needs the environment's age key (`SOPS_AGE_KEY_FILE`).

```bash
bash scripts/rotate-secrets.sh --component tokens      # AUTH_TOKENS entry API_KEY_NAME (default ops) -> api-gateway
bash scripts/rotate-secrets.sh --component mysql       # MYSQL_PASSWORD (user scraper)
bash scripts/rotate-secrets.sh --component migrator    # MYSQL_MIGRATE_PASSWORD
bash scripts/rotate-secrets.sh --component retention   # MYSQL_RETENTION_PASSWORD
DRY_RUN=true bash scripts/rotate-secrets.sh --component tokens
```

For `tokens`, the new key is written to a `0600` temporary file whose path is
logged: give it to the client, then delete the file. MySQL users rotate
without downtime: `ALTER USER ... RETAIN CURRENT PASSWORD`, Secret, restart,
`DISCARD OLD PASSWORD`. A user that already has a secondary password (an
earlier run stopped midway) is refused: run
`ALTER USER '<user>'@'%' DISCARD OLD PASSWORD`, rerun.

Still manual: `MYSQL_ROOT_PASSWORD`; `MYSQL_EXPORTER_PASSWORD` (restarts the
single `mysql` pod: quiet window, then rerun `db-migrate-user`); every
`REDIS_*_PASSWORD` (`ACL SETUSER <user> >new` on every data node, Secret,
restart the consumer, `ACL SETUSER <user> <old`; ADR-0047); Mongo `root`
(`db.getSiblingDB("admin").changeUserPassword("root", <new>)`, the other Mongo
users follow the `mongo-*-users` Jobs).
