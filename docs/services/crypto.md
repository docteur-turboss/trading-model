# @trading-model/crypto — Hashing and Seeded PRNG

SHA-256 digests and a seeded pseudo-random generator, used by `financial-scraper` and `trader-trainer`.

## Dependency rule

No dependency, internal or external (Node `crypto` only). Never import another `@trading-model/*` package.

## Main exports

| Import path | Exports | Purpose |
|-------------|---------|---------|
| `@trading-model/crypto/node-crypto` | `sha256Hex` | SHA-256 hex digest |
| `@trading-model/crypto/prng` | `makePRNG` | Seeded PRNG: same seed, same sequence (reproducible training) |

## Example

```typescript
import { sha256Hex } from "@trading-model/crypto/node-crypto";
```

## See also

[Security](../security/README.md).
