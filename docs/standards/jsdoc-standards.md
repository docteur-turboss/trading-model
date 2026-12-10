# JSDoc Standard

## Philosophy

JSDoc explains **why** and **what**, not **how**. The code itself is the how. TypeScript types already describe the shape of data — JSDoc should never duplicate type information.

## Do Document

| Category                            | When                                    | Example                                                             |
| ----------------------------------- | --------------------------------------- | ------------------------------------------------------------------- |
| **Exported functions / public API** | Always                                  | `/** Parses a JWT token and returns its payload. */`                  |
| **Complex internal logic**          | When the algorithm isn't obvious        | `/** Uses bisect to find the insertion index in a sorted array. */` |
| **Non-trivial side effects**        | Always                                  | `/** Clears the cache and writes a tombstone file to disk. */`      |
| **Magic constants / numbers**       | Why that value                          | `/** 900000 = 15 min budget for GA training */`                     |
| **Error / throw conditions**        | When not obvious from types             | `@throws when the token has expired`                                |
| **Interfaces / types**              | 1-line purpose                          | `/** Paginated response wrapper */`                                 |
| **Classes**                         | Responsibility and lifetime             | `/** Manages the Redis connection of the message bus. */`           |
| **Deprecated items**                | Always                                  | `@deprecated use buildPingUrl()`                                    |
| **`@template` (generics)**          | When the type param meaning isn't clear | `@template T entity type`                                           |

## Don't Document

| Category                           | Reason                                           |
| ---------------------------------- | ------------------------------------------------ |
| Trivial getters / setters          | `getName()` → returns `name` is self-documenting |
| TypeScript types                   | Types already tell you `string`, `number`, etc.  |
| Obvious parameters                 | `name: string` doesn't need `/** The name */`    |
| Override methods that match parent | Only add if behaviour differs                    |
| Internal step-by-step              | The code is the algorithm                        |

## Format

```typescript
/**
 * Short sentence starting with a capital letter and ending with a period.
 * Second sentence if needed. No blank line before params.
 *
 * @param paramName - Description (dash separator).
 * @returns Description.
 * @throws Description of when this throws.
 */
```

### Rules

- **One line** if the description fits: `/** Parses a JWT and returns the payload. */`
- **Verb form**: 3rd person singular present tense (Returns, Parses, Validates, Creates)
- **No `@param` type** — TypeScript already provides it
- **No `@returns` type** — TypeScript already provides it
- **Dash separator** between param name and description: `@param name - Description`
- **`@throws`** only for non-obvious cases (not for every possible Error)
- **No `@typedef`** — write actual TypeScript types
- **No `@type`** — TypeScript infers types
- **No `@example`** unless the usage is genuinely non-obvious
