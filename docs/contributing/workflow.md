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

Layout: [AGENTS.md](../../AGENTS.md#monorepo-layout). Naming, style, imports: [Code Style](../standards/code-style.md). Tests: [Testing Standards](../standards/testing-standards.md).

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

Refer to code standards in [`docs/standards/`](../standards/README.md).

### 4. Local validation

Run the steps of [`.husky/pre-push`](../../.husky/pre-push) (the hook runs them on push).

### 5. Commit

```bash
git commit -m ":sparkles:(scope): subject"
```

Format and types: [Commit Standards](../standards/commit-standards.md).

### 6. Push

```bash
git push -u origin feature/my-feature
```

CI runs automatically on the branch.

### 7. Pull Request

Create a PR on GitHub targeting **`development`**.

See [`docs/standards/pr-standards.md`](../standards/pr-standards.md) for the template and guidelines.

### 8. Review

- The required check `k8s-result` must be green (it aggregates the CI jobs)
- No approval is required by the rulesets
- All comments must be resolved before merging

### 9. Merge

**Squash & Merge** into `development`. Delete the branch after merging.

### 10. Release

Steps, flags and workflow jobs: [release.md](release.md).

### 11. Deploy (Production)

Production runs on Kubernetes only. Docker Compose is for development hosts, with no real data.

Run the **Deploy** workflow (`deploy.yml`, manual `workflow_dispatch`) with the released tag: first `staging`, then `production`. Enable `canary` for a smoke test on live traffic with automatic rollback.

Inputs, secrets and phases: [DEPLOY.md](../deployment/DEPLOY.md).

---

## Roles

### New contributor

1. Read [CONTRIBUTING.md](../../CONTRIBUTING.md) for a quick overview
2. Set up the machine (see the [quickstart](../getting-started/quickstart.md))
3. Create an Issue or pick an existing one
4. Create a branch and submit your first PR
5. Request a review from a maintainer
