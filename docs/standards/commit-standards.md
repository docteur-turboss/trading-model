# Commit Standards

## Format

```
<gitmoji>(<scope>): <subject>

<body>

<footer>
```

The gitmoji emoji is mandatory, the scope is optional but encouraged.

### Breaking Changes

Add `!` after the scope to signal a breaking change:

```
<gitmoji>(<scope>)!: <subject>
```

Examples:

```
:recycle:(common)!: rename ServiceInstance to RegisteredInstance
```

## Gitmoji Reference

| Emoji | Code                    | Type     | Description                   |
| ----- | ----------------------- | -------- | ----------------------------- |
| ✨    | `:sparkles:`            | feat     | New feature                   |
| 🐛    | `:bug:`                 | fix      | Bug fix                       |
| 📝    | `:memo:`                | docs     | Documentation                 |
| 💄    | `:lipstick:`            | style    | Formatting (Biome) |
| ♻️    | `:recycle:`             | refactor | Code restructuring            |
| ⚡    | `:zap:`                 | perf     | Performance improvement       |
| ✅    | `:white_check_mark:`    | test     | Test additions/modifications  |
| 🔧    | `:wrench:`              | chore    | Configuration, tooling        |
| 👷    | `:construction_worker:` | ci       | CI/CD changes                 |
| 🔒    | `:lock:`                | security | Security fix                  |
| 🚀    | `:rocket:`              | release  | Release / version bump        |
| 💥    | `:boom:`                | breaking | Breaking change               |

For the full list including variants (🏷️ feat-types, 🎉 feat-init, 🚑 fix-hotfix, ✏️ fix-typo, 🔥 fix-remove, 📚 docs-api, 👕 style-lint, 🗑️ refactor-depr, 💥 test-breaking, 📌 chore-pin, ⬆️ chore-up, ⬇️ chore-down, 💚 ci-fix, 🛡️ security-audit), see `scripts/commit.mjs`.

## Scopes

The allowed scopes are the list in [`scripts/gitmoji-scopes.mjs`](../../scripts/gitmoji-scopes.mjs), which `commitlint` enforces and `bun run commit` reads. Use the name of the workspace you touched, or `multiple` when the commit spans several.

## Body and Footer (Optional)

- **Body**: Multi-line text explaining the _why_ and _how_ of the change
- **Footer**: References to issues, tickets, or breaking changes

## Recommended Tool: `bun run commit`

Launches the interactive commit creation interface:

```bash
bun run commit
```

It runs `scripts/commit.mjs` (category, gitmoji, scope, subject, breaking change, body, footer).

## Automatic Validation (commitlint + Husky)

A `commit-msg` Husky hook validates the commit message via commitlint. The configuration expects the gitmoji format. Other hooks: see [Quality Gates](./quality-gates.md#quality-gates).

## Examples

```
:bug:(scraper): handle missing fields in API responses

The Binance API may omit certain fields for inactive pairs.

Fixes #142
```

One commit = one thing: no `fix bug`, no `WIP`, no list of scopes. Branch to release: [Workflow](../contributing/workflow.md#full-cycle).
