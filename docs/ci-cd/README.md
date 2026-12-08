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

The release tag is put on the version commit of `release/vX.Y.Z` (`bun run release:tag`) ([release.md](../contributing/release.md)). Nothing is promoted unless `release-candidate.yml` passed on the tag's tree. `sign` must cover the same images as `deploy.yml` `IMAGES` (`tests/k8s/check-overlays.mjs`).

## Docker Image Tags

Each image is pushed as `:X.Y.Z`. `:latest` moves to the release only when it is the highest stable version among the repository tags: a backport patch or a prerelease never takes it.

Registry: repository variable `IMAGE_REGISTRY`, default `ghcr.io/<owner>`. Manifests keep the logical name `ghcr.io/trading-model/<image>`; `deploy.yml` rewrites it to the registry. `release.yml` pushes with `GITHUB_TOKEN`; no personal access token is needed.

The cluster pulls the images itself: make the GHCR packages public, or give the nodes pull credentials for the registry.

## References

- [Docker Standards](../deployment/DOCKER.md), [Deployment Guide](../deployment/DEPLOY.md)
- [PR Standards](../standards/pr-standards.md), [Quality Gates](../standards/quality-gates.md), [Workflow](../contributing/workflow.md)
