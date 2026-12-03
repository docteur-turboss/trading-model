# Documentation Standards

## Why

Well-structured documentation is essential for onboarding new contributors, long-term maintainability, and knowledge transfer. It reduces interruptions, standardizes answers to frequent questions, and preserves project memory.

## Where

All centralized documentation resides in the `docs/` directory at the root of the monorepo, indexed by [docs/README.md](../README.md). Executable example scripts live at the repo root `examples/` (not under `docs/`).

## How to Use This Documentation

Platform-level implementation reference docs (GA, NN, training) are in `docs/reference/`. Per-service documentation is in `docs/services/`. TypeDoc HTML is generated locally into `docs/architecture/code/` (git-ignored, ADR-0037).

## How

- **Format**: Markdown (`.md`)
- **Language**: English (all documentation)
- **Code blocks**: Always with a language tag (`typescript`, `bash`, `json`, `yaml`)
- **Headers**: Clear hierarchy (`#` title, `##` section, `###` subsection)
- **Tables**: Use Markdown tables for structured information
- **Links**: Relative paths for internal project references

## Examples

### Code Block with Tag

```typescript
import { createBootstrap } from '@trading-model/runtime-http/bootstrap';

createBootstrap({
  name: 'Decision Consumer',
  createServer: createServer,
});
```

```bash
bun run --filter @trading-model/contracts --filter @trading-model/address-manager --filter @trading-model/broker-message build
```

```yaml
name: CI
on: [push, pull_request]
jobs:
  lint:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v5
      - run: bun install --frozen-lockfile
      - run: bun run lint
```

## References

- [JSDoc Standards](../standards/jsdoc-standards.md) — JSDoc writing rules
- [Code Style](../standards/code-style.md) — Code writing standards
