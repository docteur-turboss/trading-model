# CI/CD

The jobs, steps and versions live in `.github/workflows/*.yml`: read the file, not a copy. Actions are pinned by commit SHA (Dependabot keeps them up to date). The chain of CI jobs is also summarised in `AGENTS.md`.

## Workflows

| Workflow | File | Trigger |
| -------- | ---- | ------- |
| CI | `ci.yml` | `pull_request`, `push` to `main` / `development` |
| Release | `release.yml` | push of a `v*` tag |
| Release candidate | `release-candidate.yml` | `pull_request` to `main`; manual |
| Image scan | `image-scan.yml` | `pull_request` to `development` touching a Dockerfile, `deploy/probe.js`, `deploy/spire/**`, `deploy/backup/**`, `deploy/migrate/**`, `bun.lock` or `.trivyignore.yaml`; daily cron; manual |
| Deploy | `deploy.yml` | manual |
| Deploy compose | `deploy-compose.yml` | manual (release tag) |
| Backup Restore Test | `backup-test.yml` | weekly cron, pull request touching backup scripts, manual |
| Backup Key Check | `backup-key-check.yml` | weekly cron, manual |
| Mutation Testing | `mutation-testing.yml` | weekly cron, manual |
| SealedSecrets Key Backup | `sealed-secrets-key-backup.yml` | daily cron, manual |
| Secret Rotation Reminder | `secret-rotation-reminder.yml` | quarterly cron, manual |

## Docker Image Tags

Tags and `:latest`: [release.md](../contributing/release.md#2-workflow-release).

Registry: repository variable `IMAGE_REGISTRY`, default `ghcr.io/<owner>`. Manifests keep the logical name `ghcr.io/trading-model/<image>`; `deploy.yml` rewrites it to the registry. `release.yml` pushes with `GITHUB_TOKEN`; no personal access token is needed.

The cluster pulls the images itself: make the GHCR packages public, or give the nodes pull credentials for the registry.

## References

- [Docker Standards](../deployment/DOCKER.md), [Deployment Guide](../deployment/DEPLOY.md)
- [PR Standards](../standards/pr-standards.md), [Quality Gates](../standards/quality-gates.md), [Workflow](../contributing/workflow.md)
