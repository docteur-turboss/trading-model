# Code Style

## Why

Ensure readability, maintainability, and compatibility with automated tools (Biome, JSDoc generation). Uniform writing conventions reduce cognitive load during code reviews and ease onboarding for new contributors.

## Naming Conventions

| Element                | Convention        | Example                                |
| ---------------------- | ----------------- | -------------------------------------- |
| Variables              | `camelCase`       | `const addressManager = ...`           |
| Functions              | `camelCase`       | `function validateToken() {}`          |
| Booleans               | `camelCase`       | `const isTokenExpired = true`          |
| Classes                | `PascalCase`      | `export class AddressManager {}`       |
| Interfaces             | `PascalCase`      | `export interface ServiceRegistry`     |
| Types                  | `PascalCase`      | `export type TokenPayload = {}`        |
| Enums                  | `PascalCase`      | `export enum AuthMethod {}`            |
| Ports                  | `XxxPort`, no `I` prefix | `export interface InstanceStorePort` in `domain/ports/instance-store.port.ts` |
| MySQL schemas          | file `xxx.schema.ts` | `candles.schema.ts`                |
| Files and directories  | `kebab-case`      | `claim-manager.ts`                   |
| Global constants       | `SCREAMING_SNAKE` | `export const DEFAULT_TIMEOUT = 30000` |
| Test file suffix       | `.spec.ts`        | `claim-manager.spec.ts`                 |

> Files use descriptive `kebab-case` names (`claim-manager.ts`) placed in their architectural layer; the `.spec.ts` suffix is required.

### Correct vs Incorrect Examples

```typescript
// ✓ CORRECT
const addressManager = new AddressManager();
const tokenRefreshInterval = 3600000;
function validateAuthToken(token: string): boolean {}

// ✗ INCORRECT
const AddressManager = new AddressManager(); // PascalCase for a variable
const address_manager = new AddressManager(); // snake_case
const ADDRESSMANAGER = new AddressManager(); // CONSTANT (incorrect usage)
```

```typescript
// ✓ CORRECT
export class AddressManager {}
export class TokenValidator {}
export interface ServiceRegistry {}
export enum AuthMethod {
  MTLS,
  JWT,
  NONE,
}

// ✗ INCORRECT
export class addressManager {} // camelCase for a class
export interface service_registry {} // snake_case
```

```typescript
// ✓ CORRECT - Directories and files
services/audit-logger/
services/financial-scraper/        // Not "scrapper"
packages/messaging-client/

// ✗ INCORRECT
services/AuditLogger/
services/Financial_Scrapper/       // Snake case
```

## Biome

Configuration in `biome.json` at the monorepo root — Biome replaces both ESLint and Prettier (full rule set in `biome.json`, ~100 rules; highlights below):

```json
{
  "$schema": "./node_modules/@biomejs/biome/configuration_schema.json",
  "assist": { "enabled": true, "actions": { "source": { "recommended": true } } },
  "linter": {
    "enabled": true,
    "rules": {
      "preset": "recommended",
      "suspicious": { "noExplicitAny": "error", "noFocusedTests": "error" },
      "correctness": {
        "noUnusedVariables": "error",
        "noUnusedImports": "error",
        "noUnusedFunctionParameters": "error"
      },
      "style": {
        "useNamingConvention": { "level": "error", "options": { "strictCase": false } },
        "noNonNullAssertion": "off"
      }
    }
  },
  "formatter": {
    "indentStyle": "tab",
    "indentWidth": 2,
    "lineWidth": 80,
    "lineEnding": "lf",
    "bracketSpacing": true
  },
  "javascript": { "formatter": { "trailingCommas": "es5" } }
}
```

- **TypeScript strict** enabled
- **0 Biome errors allowed** in CI
- **No swallowed errors**: `noEmptyBlockStatements` and the GritQL plugin `biome-plugins/no-swallowed-errors.grit` reject handlers that neither rethrow, log nor delegate — see [Error Handling](./error-handling.md)
- Run: `bunx @biomejs/biome check .` (CI) / `bunx @biomejs/biome check --write .` (local fix)

## Code Organization

Service layout: [Architecture Standards](./architecture-standards.md#service-structure).

## Import Order

```typescript
// 1. Node built-ins
import fs from 'fs';
import path from 'path';

// 2. External dependencies
import express, { Request, Response } from 'express';
import { z } from 'zod';

// 3. Workspace packages (sub-path exports)
import { logger } from '@trading-model/runtime-http/logger';
import AddressManager from '@trading-model/messaging-client';

// 4. Internal relative imports
import { ServiceRegistry } from '../domain/service-registry';
import { validateToken } from '../adapters/inbound/auth.middleware';

// 5. Side effects
import './setup-tests';
```

## JSDoc

Refer to the full document: [JSDoc Standards](./jsdoc-standards.md)

## Code Examples

### Good Code

```typescript
import { z } from 'zod';

const envSchema = z.object({
  NODE_ENV: z.enum(['development', 'production', 'test']),
  PORT: z.coerce.number().default(3000),
  DATABASE_URL: z.string().url(),
});

export const config = envSchema.parse(process.env);

export class UserService {
  constructor(private userRepository: UserRepository) {}

  async getUser(id: string) {
    return this.userRepository.findById(id);
  }
}
```

### Bad Code

```typescript
const userRepository = new UserRepository();
export class UserService {
  async getUser(id: string) {
    return userRepository.findById(id); // Global singleton — not injectable
  }
}

const config = {
  NODE_ENV: process.env.NODE_ENV || 'development',
  PORT: process.env.PORT || 3000,
  DATABASE_URL: process.env.DATABASE_URL,
}; // No validation — silent errors
```

## TypeScript Configuration

Shared compiler options (`strict`, target es2020) live in the root `tsconfig.base.json`; per-workspace module settings: [AGENTS.md](../../AGENTS.md#typescript).

## References

- [JSDoc Standards](./jsdoc-standards.md) — Complete JSDoc standard
- [Contributing](../../CONTRIBUTING.md) — Contribution guide
