# Testing Standards

## Framework

**Jest with ts-jest** — configuration per package/service. Every workspace uses it (the Vitest frontend was removed, ADR-0018).

Every `jest.config.js` calls `jestConfig(__dirname, overrides)` from [`scripts/jest-base.cjs`](../../scripts/jest-base.cjs): `ts-jest` preset, `testMatch` `**/?(*.)+(spec).ts` (`.spec.ts` only), 80 % global thresholds, `*.db.spec.ts` ignored (run by `bun run test:db`), `maxWorkers: '50%'`.

## Test Structure

```
tests/
├── unit/                    # Unit tests (isolated logic), mirror src/
├── integration/             # Integration tests (*.integration.spec.ts)
├── db/                      # Real databases via Testcontainers (*.db.spec.ts)
├── fixtures/                # Reusable test data (*.fixture.ts)
└── helpers/                 # Test utilities (e.g. express.ts)
```

## Naming Conventions

| Test type     | Suffix                     | Example                               |
| ------------- | -------------------------- | ------------------------------------- |
| Unit          | `.spec.ts`                 | `user.service.spec.ts`                |
| Integration   | `.integration.spec.ts`     | `address-manager.integration.spec.ts` |
| End-to-end    | `.e2e.spec.ts` (`tests/e2e/`) | `market-data-flow.e2e.spec.ts`     |
| Database      | `.db.spec.ts`              | `k8s-redis-ha.db.spec.ts`             |
| Fixtures      | `.fixture.ts`              | `users.fixture.ts`                    |
| Helpers       | descriptive name           | `tests/helpers/express.ts`            |

Test names describe the behavior (`should return user when found`, not `works`).

## Coverage Thresholds

All workspaces enforce an **80%** global threshold (statements, branches, functions, lines; `THRESHOLDS` of `scripts/jest-base.cjs`). Branch-only exception: `messaging-client` 75%. Below the threshold, tests fail.

Coverage is checked by Jest on every test run (`bun run test:coverage`).

## Running Tests

### Run all tests

```bash
bun run test
```

### Run tests for one workspace

```bash
bun run --filter @trading-model/messaging-client test
bun run --filter audit-logger test -- --testNamePattern="should subscribe"
```

Jest flags (`--watch`, `--coverage`, a file name, `--testNamePattern`) go after `--` of a single-workspace run.

## Rules

- One test = one behavior. Test your logic, not Express or Jest.
- Arrange, Act, Assert. Mock external dependencies, not everything.
- Fresh state in `beforeEach`; `jest.clearAllMocks()` in `afterEach`.
- Cover edge cases (empty, null, extreme values, timeouts); aim at 100 % on auth, security and core logic.
- Wait for an event, never for a fixed delay.

## Mutation testing

Stryker runs weekly (`.github/workflows/mutation-testing.yml`, plus `workflow_dispatch`), never in PR gates or pre-push. Scope: `services/trader-trainer` `src/domain/**` (whole domain, sharded into 5 jobs: rest of the domain, `neural-network/` in two halves (one job took 347 of its 350 min), `genetic-algorithm/*.ts`, `genetic-algorithm/*/`: one run over everything stalled at 38 % after 1 h; each job has its own 350 min budget); `break: 50`. Locally: `bun run build`, then `bun run --filter trader-trainer stryker --mutate "<glob>"` (comma-separated patterns; Stryker splits on every comma, so no `{a,b}` braces; the default config mutates all of `src/domain`: hours) (the TypeScript checker needs the built packages). The report lands in `reports/mutation/` (HTML + JSON). The sandbox sits in the root `.stryker-tmp/` so the `../../scripts/*.cjs` required by `jest.config.js` still resolve.
