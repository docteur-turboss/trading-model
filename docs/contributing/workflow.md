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

## Code Organization

The project is an bun workspaces monorepo:

```
trading-model/
├── packages/     # shared libraries (@trading-model/*)
│   ├── primitives/           # Branded types, domain primitives (zero dependencies)
│   ├── contracts/            # Shared contracts, http-status/headers, logger-registry
│   ├── reliability/          # Circuit breakers, heartbeat, leader lease
│   ├── common/               # Residual config, cross-cutting utilities, shared schemas
│   ├── persistence/          # Redis/Mongo stores
│   ├── http/                 # Middleware, HTTP client, logger
│   ├── crypto/               # Hashing, signature, crypto primitives
│   ├── address-manager/      # DNS service resolution client
│   ├── broker-message/       # Message bus protocol types
│   └── model-runtime/        # Forward pass, feature codec, portfolio simulator
├── services/     # microservices (kebab-case directory names)
│   ├── financial-scraper/
│   ├── trader-trainer/      # bun name: trader-trainer
│   ├── api-gateway/
│   ├── audit-logger/
│   ├── model-evaluator/
│   ├── risk-execution/
│   └── decision-consumer/
├── deploy/       # K8s manifests + nginx configs
├── docs/         # Centralized documentation
└── scripts/      # Automation scripts
```

## Naming Conventions

| Element               | Convention           | Example                |
| --------------------- | -------------------- | ---------------------- |
| Directories           | kebab-case           | `audit-logger/`        |
| Files                 | kebab-case           | `address-manager.ts`   |
| Classes & Types       | PascalCase           | `class AddressManager` |
| Variables & Functions | camelCase            | `const addressManager` |
| Constants             | SCREAMING_SNAKE_CASE | `DEFAULT_TIMEOUT`      |
| Test files            | `.spec.ts` only      | `user.service.spec.ts` |

File naming: `kebab-case` descriptive names; `.controller.ts`/`.service.ts`/`.repository.ts`/`.middleware.ts`/`.util.ts` are legacy suffixes (not required after the DDD migration). Tests use `*.spec.ts`.

## Code Style

- **Formatter**: Biome with tab indentation, `lineWidth: 80`, `trailingComma: "es5"`
- **Linter**: Biome with TypeScript strict rules
- **TypeScript**: `strict: true`, target ES2020

### Import Order

1. Node built-ins (`fs`, `path`)
2. External deps (`express`, `zod`)
3. Internal absolute (`@trading-model/*`)
4. Internal relative (`../domain/`, `../adapters/`)
5. Side effects (`import './setup'`)

## Testing

- **Framework**: Jest with `ts-jest` (every workspace)
- **Convention**: Single `.spec.ts` suffix
- **Coverage thresholds**: 80% across all workspaces (branch-only exceptions: `broker-message` 75%)
- **Structure**: Tests mirror source under `tests/unit/`, `tests/integration/`, `tests/e2e/`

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

Conventional format:

```
:sparkles:(scraper): add new exchange client
:bug:(broker): fix race condition on unsubscribe
:memo:(docs): update API reference
```

Types: `sparkles` (feat), `bug` (fix), `memo` (docs), `recycle` (refactor), `zap` (perf), `white_check_mark` (test), `wrench` (chore), `construction_worker` (ci), `lock` (security), `boom` (breaking).

See [`docs/standards/commit-standards.md`](../standards/commit-standards.md) for the full list of types.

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

## Workflow at a Glance

```
dev  ──→ commit ──→ push ──→ PR ──→ merge ──→ beta deploy (canary)
        bun run     git push  (auto      dev    deploy.yml
        commit                 lint               staging + canary
                               typecheck
                               test)         (validate)

main ←── merge dev ────→ tag v* ──→ release.yml ──→ stable deploy
              (if OK)     bun run   full CI           deploy.yml
                          release   docker (service and tool images) production
```

---

## Roles

### New contributor

1. Read [CONTRIBUTING.md](../../CONTRIBUTING.md) for a quick overview
2. Set up the machine (see [SETUP.md](../deployment/SETUP.md))
3. Create an Issue or pick an existing one
4. Create a branch and submit your first PR
5. Request a review from a maintainer

### General developer / Maintainer

Full cycle steps 4–11:

- Validate locally (lint, build, test)
- Commit with `bun run commit`
- Push and create the PR
- Review others' PRs
- Merge into `development`
- Prepare and push the release tag

---

## Command summary

```bash
# Dev
git checkout development && git pull
git checkout -b feature/my-feature
bun install --frozen-lockfile && bun run build && bun run test
# ... code ...
bun run commit
git push -u origin feature/my-feature

# Release (maintainer)
git checkout main && git pull
bun run release:tag       # on main after the release PR: tag vX.Y.Z → Release workflow, see release.md
```

---

## Compose port publication gate

`bun run compose-ports:check` (CI `lint` job, `pre-push`) fails when a `docker-compose*.yml` publishes a `ports:` entry without host `127.0.0.1` (short `"9090:9090"` or long form without `host_ip: 127.0.0.1`). `expose:` and `ports: !reset []` are ignored. A real exception goes in `EXCEPTIONS` of `scripts/compose-ports-check.mjs` (empty on purpose). The E2E job then checks `docker ps` after `compose up`: no `0.0.0.0:` or `[::]:` publication may remain.
