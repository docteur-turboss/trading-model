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
:recycle:(contracts)!: rename ServiceInstance to RegisteredInstance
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
| 🚀    | `:rocket:`              | perf     | Performance (the release version commit `:rocket:(release): vX.Y.Z` is left out of the changelog) |
| 💥    | `:boom:`                | breaking | Breaking change               |

Variants (write the code: `scripts/release.mjs` leaves out of the changelog a commit headed by the emoji form of 🏷️ ✏️ 🗑️ ⬆️ ⬇️ 🛡️): `:label:` feat-types, `:tada:` feat-init, `:ambulance:` fix-hotfix, `:pencil2:` fix-typo, `:fire:` fix-remove, `:books:` docs-api, `:shirt:` style-lint, `:art:` / `:wastebasket:` refactor, `:test_tube:` test, `:pushpin:` chore-pin, `:arrow_up:` chore-up, `:arrow_down:` chore-down, `:green_heart:` ci-fix, `:shield:` security-audit. `:boom:` / 💥 anywhere in the header makes the commit breaking (major bump).

## Scopes

The allowed scopes are the list in [`scripts/gitmoji-scopes.mjs`](../../scripts/gitmoji-scopes.mjs), which `commitlint` enforces. Use the name of the workspace you touched, or `multiple` when the commit spans several.

## Body and Footer (Optional)

- **Body**: Multi-line text explaining the _why_ and _how_ of the change
- **Footer**: References to issues, tickets, or breaking changes

## Automatic Validation (commitlint + Husky)

A `commit-msg` Husky hook validates the commit message via commitlint. The configuration expects the gitmoji format. Other hooks: see [Quality Gates](./quality-gates.md#quality-gates).

## Examples

```
:bug:(scraper): handle missing fields in API responses

The Binance API may omit certain fields for inactive pairs.

Fixes #142
```

One commit = one thing: no `fix bug`, no `WIP`, no list of scopes. Branch to release: [Workflow](../contributing/workflow.md#full-cycle).
