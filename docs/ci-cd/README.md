# CI/CD

The jobs, steps and versions live in `.github/workflows/*.yml`: read the file, not a copy. Actions are pinned by commit SHA (Dependabot keeps them up to date). The chain of CI jobs is also summarised in `AGENTS.md`.

## Workflows

| Workflow | File | Trigger | Jobs |
| -------- | ---- | ------- | ---- |
| CI | `ci.yml` | `pull_request`, `push` to `main` / `development` | `gate`, `lint`, `pr-title`, `security`, `typecheck`, `test`, `db-integration`, `observability`, `k8s-overlays`, `e2e`, `k8s-images`, `k8s`, `k8s-staging-local` (release PR to `main`), `k8s-result` |
| Release | `release.yml` | push of a `v*` tag | `version` (digests recorded by the newest green candidate run of the tag's tree), `check-environment`, `approve`, `sign` (promotes the scanned digest to `X.Y.Z`, signs it), `verify-images` (after `sign`), `notes` |
| Release candidate | `release-candidate.yml` | `pull_request` to `main`; manual | `version`, `scan-services` + `scan-tools` (one build per image, Trivy by digest, `scan-<run id>`, artifact `digest-<image>`) + `publish` (retag `tree-<git tree>` only if every scan passed) |
| Image scan | `image-scan.yml` | `pull_request` to `development` touching a Dockerfile, `deploy/probe.js`, `deploy/spire/**`, `deploy/backup/**`, `deploy/migrate/**`, `bun.lock` or `.trivyignore.yaml`; daily cron; manual | `images` (services from `deploy.yml` `IMAGES`, tools from the `release-candidate.yml` `scan-tools` matrix), `scan-services` + `scan-tools`: local build (no push) and the same Trivy gate as the release, so a base image CVE shows up before the tag; not part of `k8s-result` |
| Deploy | `deploy.yml` | manual | `check-environment`, `deploy`: staging / production deploy by digest (optional canary, smoke test, auto rollback) |
| Deploy compose | `deploy-compose.yml` | manual (release tag) | `check-environment`, `deploy`: Compose stack deploy by digest on the self-hosted runner (ADR-0086) |
| Backup Restore Test | `backup-test.yml` | weekly cron, pull request touching backup scripts, manual | `test-restore` (backup / restore scripts, dry-run restore), `sealed-secrets-key` (controller key backup and restore drill) |
| Backup Key Check | `backup-key-check.yml` | weekly cron, manual | `check-environment`, `verify-escrow-key`: escrow age key decrypts the newest off-site backup ([ADR-0034](../adr/0034-backup-key-custody-and-weekly-escrow-check.md)) |
| Mutation Testing | `mutation-testing.yml` | weekly cron, manual | `stryker`; not a PR gate |
| SealedSecrets Key Backup | `sealed-secrets-key-backup.yml` | daily cron, manual | `check-environment`, `backup-sealed-secrets-key`: seal and copy the controller keys off-site ([ADR-0035](../adr/0035-sealed-secrets-key-daily-backup-by-github-actions.md)) |
| Secret Rotation Reminder | `secret-rotation-reminder.yml` | quarterly cron, manual | `remind`: open a "Quarterly secret rotation" issue unless one is open |

The release tag is put on the version commit of `release/vX.Y.Z` (`bun run release:tag`) ([release.md](../contributing/release.md)). Nothing is promoted unless `release-candidate.yml` passed on the tag's tree. `sign` must cover the same images as `deploy.yml` `IMAGES` (`tests/k8s/check-overlays.mjs`).

## Docker Image Tags

Each image is pushed as `:X.Y.Z`. `:latest` moves to the release only when it is the highest stable version among the repository tags: a backport patch or a prerelease never takes it.

Registry: repository variable `IMAGE_REGISTRY`, default `ghcr.io/<owner>`. Manifests keep the logical name `ghcr.io/trading-model/<image>`; `deploy.yml` rewrites it to the registry. `release.yml` pushes with `GITHUB_TOKEN`; no personal access token is needed.

The cluster pulls the images itself: make the GHCR packages public, or give the nodes pull credentials for the registry.

## References

- [Docker Standards](../deployment/DOCKER.md), [Deployment Guide](../deployment/DEPLOY.md)
- [PR Standards](../standards/pr-standards.md), [Quality Gates](../standards/quality-gates.md), [Workflow](../contributing/workflow.md)
