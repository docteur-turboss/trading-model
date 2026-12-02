# Quality Standards

## Why

Guarantee that code is production-ready, maintainable over time, and respects the standards defined by the team. Quality is a shared responsibility — every commit must pass the same quality barriers.

## Tools

| Tool           | Usage                             | Configuration                 |
| -------------- | --------------------------------- | ----------------------------- |
| **Biome**      | Static analysis + formatting + import sorting | `biome.json`       |
| **Jest**       | Unit and integration tests        | `jest.config.js` (per module) |
| **TypeScript** | Type checking                     | `tsconfig.json` (per module)  |
| **commitlint** | Commit message validation         | `commitlint.config.mjs`       |
| **Husky**      | Git hooks                         | `.husky/`                     |

## Quality Gates

The hooks and the workflow are the source of truth; this page does not copy them.

- Commit message: `.husky/commit-msg` (commitlint, `commitlint.config.mjs`). There is no `pre-commit` hook.
- Pre-push: `.husky/pre-push`, every step must pass before the push completes.
- CI: the jobs of `.github/workflows/ci.yml` (see [CI/CD](../ci-cd/README.md)).

## Linting

- **0 Biome errors** — No tolerance in CI
- **Warnings** — Tolerated short-term but must trend toward 0
- Linting covers `.ts`, `.tsx`, `.mjs`, `.cjs` files (`files.includes` of `biome.json`)
- `tests/**` is linted with relaxed rules (`overrides` of `biome.json`)

```bash
bun run lint  # bunx @biomejs/biome check .
```

Configuration and highlights: [Code Style](./code-style.md#biome).

## Test Coverage

See [Testing Standards](./testing-standards.md) for the complete test coverage thresholds per module, configuration template, and test patterns.

## TypeScript Strict

Shared compiler options (`strict`, target es2020, `forceConsistentCasingInFileNames`) live in the root `tsconfig.base.json`; per-workspace module settings: [AGENTS.md](../../AGENTS.md#typescript).

## Dependencies

- **bun audit** — Run regularly: `bun audit`
- **Dependabot** — Enabled on the repository, automatic PRs
- **Dependabot PR review** — Priority, merge quickly
- **No dependencies with known vulnerabilities** in production
- **Update dependencies via commits with scope `deps`**:
  ```
  :arrow_up:(deps): update express to 5.2.1
  ```

## References

- [Testing Standards](./testing-standards.md) — Test framework, structure, coverage thresholds, patterns
- [CI/CD](../ci-cd/README.md) — CI/CD pipeline
- [Code Style](./code-style.md) — Code writing standards
- [Commit Standards](./commit-standards.md) — Commit message validation
