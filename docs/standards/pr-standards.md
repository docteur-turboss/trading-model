# Pull Request Standards

## Why

Pull requests are the primary quality control checkpoint of the project. A well-structured PR accelerates review, guarantees traceability of changes, and lets CI act as a safety net.

## Target Branch

| Branch        | Usage                                           |
| ------------- | ----------------------------------------------- |
| `development` | Integration branch for feature branches         |
| `main`        | Release branch — PR from `release/vX.Y.Z`, merged with a merge commit, never squashed ([Release](../contributing/release.md)) |

- **Feature branches** (feature, fix, refactor, etc.) must merge into `development`
- **Hotfixes** branch from `main` as `hotfix/*` and merge directly to `main`

Branch names: [Workflow](../contributing/workflow.md#branch-strategy).

## PR Template

A PR template exists at `.github/PULL_REQUEST_TEMPLATE.md`. GitHub uses this template automatically when creating a PR.

## Required Checks

The rulesets of `development` and `main` require one status check: `k8s-result`, which aggregates the jobs of `.github/workflows/ci.yml` (see [CI/CD](../ci-cd/README.md)).

## Review

- **No approval is required** by the rulesets; the review criteria below still apply
- Reviewers must verify:
  - Compliance with project standards (naming, structure, style)
  - Test coverage
  - No regressions
  - Architectural relevance
  - **No swallowed errors** ([Error Handling](./error-handling.md)): every `catch` propagates, logs/records a metric or delegates; no infrastructure failure returned as `[]`/`0`/`null`/`false`; no success log that ignores a failed result; each `biome-ignore lint/plugin` has a valid reason
- Comments must be constructive and specific
- The PR author must respond to each comment (resolution or discussion)
- Use **Squash & Merge** into `development`, then delete the branch

## Labels

| Label           | Usage                                 |
| --------------- | ------------------------------------- |
| `enhancement`   | New feature or improvement            |
| `bug`           | Bug fix                               |
| `documentation` | Documentation changes                 |
| `refactor`      | Restructuring without behavior change |
| `dependencies`  | Dependency updates                    |

## References

- [Commit Standards](./commit-standards.md) — Commit message format
- [CI/CD](../ci-cd/README.md) — CI/CD workflows
- `.github/PULL_REQUEST_TEMPLATE.md` — PR template
