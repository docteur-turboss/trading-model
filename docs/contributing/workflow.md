# Contribute — Full Workflow from Idea to Production

> **Quick start:** See [CONTRIBUTING.md](../../CONTRIBUTING.md) for a concise overview before diving into the full workflow.

## Branch Strategy

```
main ────────╂──────────────────╂──── (production, protected)
              ╲                ╱
development ───╂──────────────╂─── (integration, protected)
                │  ┌──────┐  │
                ├──│feature│──┤
                ├──│  fix  │──┤
                ├──│refact │──┤
                └──│ docs  │──┘
                       │
main ──────────────────╂─── (hotfix)
               ┌───────┘
               │ hotfix/
```

| Branch        | Base          | Usage                                       |
| ------------- | ------------- | ------------------------------------------- |
| `main`        | —             | Production only. Protected — no direct push |
| `development` | —             | Integration. Protected — PR required        |
| `feature/*`   | `development` | New functionality                           |
| `fix/*`       | `development` | Bug fix                                     |
| `refactor/*`  | `development` | Refactoring                                 |
| `docs/*`      | `development` | Documentation                               |
| `hotfix/*`    | `main`        | Urgent hotfix (direct merge to `main`)      |

---

Layout: [AGENTS.md](../../AGENTS.md#monorepo-layout). Code conventions: [Architecture Standards](../standards/architecture-standards.md#code-conventions). Tests: [Testing Standards](../standards/testing-standards.md).

---

## Full Cycle

### 1. Idea

Create a **GitHub Issue** with the appropriate template:

- **Bug**: describe expected vs. observed behavior, logs, environment
- **Feature**: describe the need, use case, acceptance criteria

### 2. Branch

```bash
git checkout development && git pull
git checkout -b feature/my-feature
```

### 3. Local development

Commands: [AGENTS.md](../../AGENTS.md#quick-commands).

Standards: [architecture](../standards/architecture-standards.md), [error handling](../standards/error-handling.md), [testing](../standards/testing-standards.md).

### 4. Local validation

Run the steps of [`.husky/pre-push`](../../.husky/pre-push) (the hook runs them on push).

### 5. Commit

```bash
git commit -m ":sparkles:(scope): subject"
```

`.husky/commit-msg` runs commitlint (`commitlint.config.mjs`): header `<gitmoji>(<scope>): <subject>`, scope from [`scripts/gitmoji-scopes.mjs`](../../scripts/gitmoji-scopes.mjs) (the workspace touched, or `multiple`), no final period, blank line before body and footer. `!` after the scope, or `:boom:` / 💥 in the header, marks a breaking change (major bump). The gitmoji → changelog section map, and the gitmojis left out of the changelog, are in `scripts/release.mjs`. Dependency updates use the scope `deps` (`:arrow_up:(deps): ...`). One commit = one thing: no `fix bug`, no `WIP`.

### 6. Push

```bash
git push -u origin feature/my-feature
```

CI runs automatically on the branch.

### 7. Pull Request

Create a PR on GitHub targeting **`development`**.

GitHub applies `.github/PULL_REQUEST_TEMPLATE.md`. Labels: `enhancement`, `bug`, `documentation`, `refactor`, `dependencies`. Release PRs go from `release/vX.Y.Z` to `main` with a merge commit, never squashed ([release.md](release.md)).

### 8. Review

- The required check `k8s-result` must be green (it aggregates the CI jobs)
- No approval is required by the rulesets
- All comments must be resolved before merging
- Reviewers check standards, test coverage, regressions and architectural fit, and that no error is swallowed ([Error Handling](../standards/error-handling.md)): every `catch` propagates, logs or records a metric, or delegates; no infrastructure failure is returned as `[]`/`0`/`null`/`false`; no success log ignores a failed result; each `biome-ignore lint/plugin` has a valid reason

### 9. Merge

**Squash & Merge** into `development`. Delete the branch after merging.

### 10. Release

Steps, flags and workflow jobs: [release.md](release.md).

### 11. Deploy

Deploys run on Kubernetes only. Docker Compose is for development hosts, with no real data.

Run the **Deploy** workflow (`deploy.yml`, manual `workflow_dispatch`) with the released tag, on `staging` (no production target until ADR-0098 is decided).

Inputs, secrets and phases: [DEPLOY.md](../deployment/DEPLOY.md).

---

## Roles

### New contributor

1. Read [CONTRIBUTING.md](../../CONTRIBUTING.md) for a quick overview
2. Set up the machine (see the [quickstart](../getting-started/quickstart.md))
3. Create an Issue or pick an existing one
4. Create a branch and submit your first PR
5. Request a review from a maintainer
