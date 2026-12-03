# Testing Standards

## Why

Tests are the guarantee of code reliability and regression prevention. Strict coverage thresholds ensure that critical paths are systematically tested.

## Framework

**Jest with ts-jest** — configuration per package/service. Every workspace uses it (the Vitest frontend was removed, ADR-0018).

Every `jest.config.js` calls `jestConfig(__dirname, overrides)` from [`scripts/jest-base.cjs`](../../scripts/jest-base.cjs): `ts-jest` preset, `testMatch` `**/?(*.)+(spec).ts` (`.spec.ts` only), 80 % global thresholds, `*.db.spec.ts` ignored (run by `bun run test:db`), `maxWorkers: '50%'`. Example (`services/audit-logger/jest.config.js`):

```javascript
const { jestConfig } = require('../../scripts/jest-base.cjs');
module.exports = jestConfig(__dirname, {
  coveragePathIgnorePatterns: ['/node_modules/', 'src/config/container\.ts'],
});
```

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

### Test naming patterns

```typescript
describe('MyComponent', () => {
  // ✓ CORRECT - Descriptive and active
  it('should return user when found', () => {});
  it('should throw error when not found', () => {});
  it('should handle concurrent requests', () => {});
  it('should retry on timeout', () => {});

  // ✗ INCORRECT - Vague or passive
  it('works', () => {});
  it('user test', () => {});
  it('handles things', () => {});
});
```

## Coverage Thresholds

All workspaces enforce an **80%** global threshold (statements, branches, functions, lines; `THRESHOLDS` of `scripts/jest-base.cjs`). Branch-only exception: `messaging-client` 75%. Below the threshold, tests fail.

Coverage is checked by Jest on every test run (`bun run test:coverage`).

### Generate HTML report

```bash
bun run --filter <workspace> test -- --coverage --coverageReporters=html
# Open <workspace>/coverage/index.html
```

### Ignore lines from coverage

```typescript
// Ignore single line
const debug = process.env.DEBUG; // istanbul ignore line

// Ignore block
/* istanbul ignore if */
if (process.env.NODE_ENV === 'production') {
  // ...
}
```

## Test Patterns

### AAA (Arrange, Act, Assert)

```typescript
import { describe, it, expect, beforeEach, jest } from '@jest/globals';
import { UserService } from '../../src/application/user-service';
import type { UserRepositoryPort } from '../../src/domain/ports/user-repository.port';

describe('UserService', () => {
  let userService: UserService;
  let mockUserRepository: jest.Mocked<UserRepositoryPort>;

  beforeEach(() => {
    // ARRANGE
    mockUserRepository = {
      findById: jest.fn(),
      save: jest.fn(),
    };
    userService = new UserService(mockUserRepository);
  });

  describe('getUser', () => {
    it('should return user when found', async () => {
      // ARRANGE
      const userId = '123';
      const expectedUser = { id: userId, name: 'John' };
      mockUserRepository.findById.mockResolvedValue(expectedUser);

      // ACT
      const result = await userService.getUser(userId);

      // ASSERT
      expect(result).toEqual(expectedUser);
      expect(mockUserRepository.findById).toHaveBeenCalledWith(userId);
    });

    it('should throw error when user not found', async () => {
      mockUserRepository.findById.mockResolvedValue(null);

      await expect(userService.getUser('999')).rejects.toThrow('User not found');
    });
  });
});
```

### Unit Tests

```typescript
it('should subscribe to topic', async () => {
  await client.subscribe('my.topic');
  expect(httpClient.post).toHaveBeenCalled();
});

it('should throw error on failure', async () => {
  httpClient.post.mockRejected(new Error());
  await expect(client.subscribe('my.topic')).rejects.toThrow();
});
```

### Integration Tests

```typescript
import { describe, it, expect, beforeEach } from '@jest/globals';
import { createIntegrationTestSetup } from '../helpers/integration.helper';

describe('Service A & B Integration', () => {
  let setup: IntegrationTestSetup;

  beforeEach(async () => {
    setup = createIntegrationTestSetup();
  });

  afterEach(async () => {
    await setup.cleanup();
  });

  it('should communicate between services', async () => {
    const result = await setup.serviceA.callServiceB();
    expect(result).toBeDefined();
  });
});
```

### Testing Errors

```typescript
describe('Error Handling', () => {
  it('should throw a specific error', async () => {
    await expect(service.fail()).rejects.toThrow(CustomError);
  });

  it('should contain the correct error message', async () => {
    await expect(service.fail()).rejects.toThrow('Specific message');
  });

  it('should contain the correct error code', async () => {
    try {
      await service.fail();
    } catch (error: any) {
      expect(error.code).toBe('ERROR_CODE');
    }
  });
});
```

### Testing Events

```typescript
import { createEventObserver } from '../helpers/integration.helper';

describe('Event Emission', () => {
  it('should emit an event on success', done => {
    const observer = createEventObserver();

    EventManager.on('my.event', data => {
      observer.observe('my.event', data);
      expect(data).toEqual(expectedData);
      done();
    });

    service.triggerEvent();
  });

  it('should emit multiple events in order', async () => {
    const observer = createEventObserver();

    EventManager.on('first', () => observer.observe('first', null));
    EventManager.on('second', () => observer.observe('second', null));

    await service.triggerSequence();

    const events = observer.getEvents();
    expect(events[0].name).toBe('first');
    expect(events[1].name).toBe('second');
  });
});
```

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

## Fixtures and Helpers

### Using fixtures

```typescript
import { mockAddressManagerConfig } from '../fixtures/address-manager.fixture';

const config = mockAddressManagerConfig;

const customConfig = {
  ...mockAddressManagerConfig,
  serviceName: 'custom-service',
};
```

### Creating your own fixtures

```typescript
// tests/fixtures/my-service.fixture.ts
export const mockMyServiceConfig = {
  apiUrl: 'http://localhost:3000',
  timeout: 5000,
};

export const mockApiResponse = {
  id: '123',
  status: 'success',
  data: {/* ... */},
};

export const mockErrorResponse = {
  error: 'Not found',
  code: 'NOT_FOUND',
};
```

### Using helpers

```typescript
import {
  createMockHttpClient,
  createMockTokenManager,
  waitFor,
  delay,
  clearAllMocks,
} from '../helpers/mock.helper';

beforeEach(() => {
  const httpClient = createMockHttpClient();
  const tokenManager = createMockTokenManager();
});

await waitFor(() => condition === true, 5000, 100);
await delay(500);
clearAllMocks(mock1, mock2, mock3);
```

## Best Practices

1. **One test = one behavior** — Do not test multiple things in a single `it`
2. **Descriptive names** — `should return user when found` instead of `works`
3. **Do not test the framework** — Test your logic, not Express or Jest
4. **Strategic mocking** — Mock external dependencies, not everything
5. **Cleanup** — `jest.clearAllMocks()` in `afterEach`
6. **Edge cases** — Test empty inputs, null, extreme values, timeouts
7. **Critical paths** — 100% coverage on auth, security, core logic

### Best Practice Examples

```typescript
// ✓ CORRECT - One behavior per test
it('should subscribe to topic', async () => {
  await client.subscribe('my.topic');
  expect(httpClient.post).toHaveBeenCalled();
});

it('should throw error on failure', async () => {
  httpClient.post.mockRejected(new Error());
  await expect(client.subscribe('my.topic')).rejects.toThrow();
});

// ✗ INCORRECT - Multiple behaviors
it('should subscribe and handle errors', async () => {
  // ... too many things ...
});
```

```typescript
describe('Security Critical', () => {
  it('should include auth header', () => {});
  it('should not expose token in logs', () => {});
  it('should validate token expiry', () => {});
  it('should reject expired tokens', () => {});
});
```

### Cleanup

```typescript
describe('MyService', () => {
  afterEach(() => {
    jest.clearAllMocks();
    jest.clearAllTimers();
  });

  afterAll(async () => {
    await closeConnections();
  });
});
```

## Troubleshooting

### Test timeout

```typescript
// Increase timeout per test
it('should do something slow', async () => {
  // ...
}, 10000); // 10 seconds

// Or globally
jest.setTimeout(30000);
```

### State leaking between tests

```typescript
// ✗ INCORRECT - Global state
let service;
beforeAll(() => {
  service = new MyService(); // Shared across all tests
});

// ✓ CORRECT - Per-test state
let service;
beforeEach(() => {
  service = new MyService(); // Fresh for each test
});
```

### Flaky (random) tests

```typescript
// ✗ INCORRECT - Timing dependent
it('should emit event', done => {
  setTimeout(() => done(), 100); // May fail if slow
});

// ✓ CORRECT - Wait for event
it('should emit event', done => {
  EventEmitter.once('event', () => {
    expect(true).toBe(true);
    done();
  });
  emitEvent();
});
```

## Mutation testing

Stryker runs weekly (`.github/workflows/mutation-testing.yml`, plus `workflow_dispatch`), never in PR gates or pre-push. Scope: `services/trader-trainer` `src/domain/**` (whole domain, sharded into 5 jobs: rest of the domain, `neural-network/` in two halves (one job took 347 of its 350 min), `genetic-algorithm/*.ts`, `genetic-algorithm/*/`: one run over everything stalled at 38 % after 1 h; each job has its own 350 min budget); `break: 50`. Locally: `bun run build`, then `bun run --filter trader-trainer stryker --mutate "<glob>"` (comma-separated patterns; Stryker splits on every comma, so no `{a,b}` braces; the default config mutates all of `src/domain`: hours) (the TypeScript checker needs the built packages). The report lands in `reports/mutation/` (HTML + JSON). The sandbox sits in the root `.stryker-tmp/` so the `../../scripts/*.cjs` required by `jest.config.js` still resolve.

## References

- [Quality Gates](./quality-gates.md) — Quality standards and thresholds
- [Jest Documentation](https://jestjs.io)
