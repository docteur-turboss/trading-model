# CI/CD

The jobs, steps and versions live in `.github/workflows/*.yml`: read the file, not a copy. Actions are pinned by commit SHA (Dependabot keeps them up to date).

## Workflows

| Workflow | File | Trigger |
| -------- | ---- | ------- |
| CI | `ci.yml` | `pull_request`, `push` to `main` / `development` |
| PR title | `pr-title.yml` | `pull_request` |
| Release | `release.yml` | push of a `v*` tag |
| Release candidate | `release-candidate.yml` | `pull_request` to `main`; manual |
| Image scan | `image-scan.yml` | `pull_request` to `development` touching a Dockerfile, `deploy/probe.js`, `deploy/backup/**`, `deploy/migrate/**`, `bun.lock` or `.trivyignore.yaml`; daily cron; manual |
| Deploy | `deploy.yml` | manual |
| Backup Restore Test | `backup-test.yml` | weekly cron, pull request touching backup scripts, manual |
| Backup Key Check | `backup-key-check.yml` | weekly cron, manual |
| Mutation Testing | `mutation-testing.yml` | weekly cron, manual |
| Secret Rotation Reminder | `secret-rotation-reminder.yml` | quarterly cron, manual |

## K8s smoke test (`k8s` job)

- K8s smoke test (`k8s` job, a matrix of `network`, `observability`, `backup` groups after `k8s-images`: staging overlay on kind via `tests/k8s/run-kind.sh`:
  1. release N-1 (CI: the last stable tag with published images, newest first among the tags merged in `HEAD^1`, only an absent manifest skips a tag, with a warning; none left, or a registry error after 3 attempts, fails the job: `tests/k8s/resolve-previous-release.sh`; its manifests and its cosign-verified images pulled from `IMAGE_REGISTRY`; local: `KIND_PREVIOUS_REF`, default `HEAD^1`, built) deployed first,
  2. then `upgrade` runs the release steps of `deploy.yml` as the kind admin (`deploy/k8s/scripts/release.sh`, never inline copies): a forced failed upgrade must roll back to the N-1 chart revision, `migrate-down 1` then up, then the upgrade to N;
  3. then the `deploy.yml` gates `release.sh smoke-test` and `verify-release`, also runnable locally with `KIND=<path to kind> bash tests/k8s/run-kind.sh`;
  4. CI-only adaptations in `deploy/helm/trading-model/values-ci.yaml` (services) and `tests/k8s/ci-render.mjs` (overlay): Binance stub, no HPA/VPA, CPU requests ÷4, no internet egress (`ipBlock` 0.0.0.0/0 rules dropped: a new outside call fails in CI);
  5. the job unloads the runner AppArmor profile `usr.sbin.mysqld` first (attached by path, it confines the pod mysqld inside kind: EACCES on `/etc/my.cnf`, do the same on any Ubuntu host with MySQL installed);
  6. the `backup` group also runs a restore drill (skipped on a PR touching no backup path, step "Decide the restore drill"): `db-backup` CronJob with a throwaway age key and off-site copy to an in-cluster S3 (`tests/k8s/backup-s3.yaml`), writes more data after the dump, stops the writers, records an instant, runs `db-backup-incremental` once,
     then drops data and restores as after the loss of the cluster: `tests/k8s/restore-runner.yaml` (no `backup-data` mount, `run-kind.sh` refuses to go on if a PVC is mounted) fetches the newest complete run and its binlog archives from that S3 with `scripts/fetch-offsite.sh --pitr` into an `emptyDir` `/restore`, then runs `scripts/restore-k8s.sh --until <instant>` with `BACKUP_DIR=/restore`;
     fetch and restore durations are logged; checks on the PVC itself (no plaintext, `backup_encrypted` / `offsite` metrics) and the incremental archives go through the `backup-inspector` pod, deleted before the disaster)
- `ci.yml` jobs run in parallel, most after `gate` (`security` needs nothing); secrets scan: gitleaks on the commits of the PR on `pull_request`, on the whole history of the pushed branch on `push`; CodeQL is the repository default setup (no workflow file), its alerts must be fixed or dismissed before a release; `k8s-overlays`: `helm lint --strict` per environment, `kubectl kustomize` per overlay; the lint job also runs actionlint (pinned by sha256) and shellcheck on `scripts/*.sh` and `deploy/**/*.sh`.

## Docker Image Tags

Tags, `:latest` and registry: [release.md](../contributing/release.md#2-workflow-release).

The cluster pulls the images itself: make the GHCR packages public, or give the nodes pull credentials for the registry.

## References

- [Docker Standards](../deployment/DOCKER.md), [Deployment Guide](../deployment/DEPLOY.md)
- [Workflow](../contributing/workflow.md) (commits, PRs, review), hooks `.husky/commit-msg` and `.husky/pre-push`
