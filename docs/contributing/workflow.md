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

```bash
bun install --frozen-lockfile            # clean install from lockfile
bun run build     # compile shared packages
```

Refer to code standards in [`docs/standards/`](../standards/README.md).

### 4. Local validation

```bash
bun run lint       # Biome
bun run build      # TypeScript
bun run test           # Jest — minimum 80% coverage
```

### 5. Commit

```bash
bun run commit     # interactive gitmoji tool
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

1. On `development`, run `bun run release:publish`: it bumps versions, prints the release notes and pushes the branch `release/vX.Y.Z`.
2. Merge that branch into `main` via a pull request and into `development` (merge commit), then run `bun run release:tag` on `main`: it tags `vX.Y.Z` and pushes the tag. The tag triggers the **Release** workflow (full CI, then the images).

Details, flags and workflow jobs: [release.md](release.md).

### 11. Deploy (Production)

Production runs on Kubernetes only. Docker Compose is for development hosts, with no real data.

Run the **Deploy** workflow (`deploy.yml`, manual `workflow_dispatch`) with the released tag: first `staging`, then `production`. Enable `canary` for a smoke test on live traffic with automatic rollback.

Inputs, secrets and phases: [DEPLOY.md](../deployment/DEPLOY.md).

---

## Roles

### New contributor

1. Read [CONTRIBUTING.md](../../CONTRIBUTING.md) for a quick overview
2. Set up the machine (see [SETUP.md](../deployment/SETUP.md))
3. Create an Issue or pick an existing one
4. Create a branch and submit your first PR
5. Request a review from a maintainer

## Compose port publication gate

`bun run compose-ports:check` (CI `lint` job, `pre-push`) fails when a `docker-compose*.yml` publishes a `ports:` entry without host `127.0.0.1` (short `"9090:9090"` or long form without `host_ip: 127.0.0.1`). `expose:` and `ports: !reset []` are ignored. A real exception goes in `EXCEPTIONS` of `scripts/compose-ports-check.mjs` (empty on purpose). The E2E job then checks `docker ps` after `compose up`: no `0.0.0.0:` or `[::]:` publication may remain.
