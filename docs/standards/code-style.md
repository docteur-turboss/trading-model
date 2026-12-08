# Code Style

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

## Biome

Configuration in `biome.json` at the monorepo root — Biome replaces both ESLint and Prettier: tab indentation, `lineWidth` 80, LF, ES5 trailing commas.

- **TypeScript strict** enabled
- **0 Biome errors allowed** in CI
- **No swallowed errors**: `noEmptyBlockStatements` and the GritQL plugin `biome-plugins/no-swallowed-errors.grit` reject handlers that neither rethrow, log nor delegate — see [Error Handling](./error-handling.md)
- Run: `bunx @biomejs/biome check .` (CI) / `bunx @biomejs/biome check --write .` (local fix)

## Code Organization

Service layout: [Architecture Standards](./architecture-standards.md#service-structure).

## Import Order

1. Node built-ins
2. External dependencies
3. Workspace packages (sub-path exports)
4. Internal relative imports
5. Side effects

## Dependency Injection and Configuration

Inject collaborators through the constructor (no module-level singletons) and validate environment variables with Zod, never `process.env.X || default`.

## TypeScript Configuration

Shared compiler options (`strict`, target es2020) live in the root `tsconfig.base.json`; per-workspace module settings: [AGENTS.md](../../AGENTS.md#typescript).

JSDoc: [JSDoc Standards](./jsdoc-standards.md).
