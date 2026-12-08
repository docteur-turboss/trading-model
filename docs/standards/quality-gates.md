# Quality Standards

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

Coverage thresholds: [Testing Standards](./testing-standards.md). TypeScript options: [Code Style](./code-style.md#typescript-configuration).

## Dependencies

- **bun audit** — Run regularly: `bun audit`
- **Dependabot** — Enabled on the repository, automatic PRs
- **Dependabot PR review** — Priority, merge quickly
- **No dependencies with known vulnerabilities** in production
- **Update dependencies via commits with scope `deps`**:
  ```
  :arrow_up:(deps): update express to 5.2.1
  ```
