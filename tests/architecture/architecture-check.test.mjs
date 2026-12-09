import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { analyze, compare } from '../../scripts/architecture-check.mjs';

/** Runs `check` on a throwaway tree holding `files`. */
function withFixture(files, check) {
  const root = mkdtempSync(join(tmpdir(), 'arch-'));
  try {
    for (const [path, content] of Object.entries(files)) {
      mkdirSync(dirname(join(root, path)), { recursive: true });
      writeFileSync(join(root, path), content);
    }
    check(root);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

const S = 'services/svc/src';
const none = { cycles: [], layers: [] };

test('runtime cycle is a new finding, a type-only cycle is not', () => withFixture({
  [`${S}/a.ts`]: "import { b } from './b';\nexport const a = b;",
  [`${S}/b.ts`]: "import { a } from './a';\nexport const b = a;",
  [`${S}/t1.ts`]: "import type { T2 } from './t2';\nexport type T1 = T2;",
  [`${S}/t2.ts`]: "import { type T1 } from './t1';\nexport type T2 = T1;",
}, root => {
  const found = analyze(root);
  assert.deepEqual(found.cycles, [`${S}/a.ts | ${S}/b.ts`]);
  assert.equal(compare(found, none).length, 1);
  assert.deepEqual(compare(found, found), []);
}));

test('application importing adapters or infrastructure fails, startup files are exempt', () => withFixture({
  [`${S}/adapters/db.ts`]: 'export const db = 1;',
  [`${S}/application/use-case.ts`]: "import { db } from '../adapters/db';\nexport const u = db;",
  [`${S}/application/server.ts`]: "import { db } from '../adapters/db';\nexport const s = db;",
  'packages/lib/src/application/use.ts': "import { db } from '../adapters/db';\nexport const u = db;",
  'packages/lib/src/adapters/db.ts': 'export const db = 1;',
  [`${S}/application/shared.ts`]: "import type { X } from '@trading-model/runtime-http/infrastructure/logger';\nexport type Y = X;",
  [`${S}/config/deep.ts`]: "import { v } from '@trading-model/validation/domain/primitives';\nexport const d = v;",
}, root => {
  const found = analyze(root);
  assert.deepEqual(found.layers, [
    `${S}/application/shared.ts -> @trading-model/runtime-http/infrastructure/logger`,
    `${S}/application/use-case.ts -> ../adapters/db`,
    `${S}/config/deep.ts -> @trading-model/validation/domain/primitives`,
  ]);
  assert.equal(compare(found, none).length, 3);
}));

test('domain importing config, adapters or an infrastructure package fails, type imports included', () => withFixture({
  [`${S}/config/metrics.ts`]: 'export const m = 1;',
  [`${S}/domain/a.ts`]: "import { m } from '../config/metrics';\nexport const a = m;",
  [`${S}/domain/ports/p.ts`]: "import type { Request } from 'express';\nexport type P = Request;",
  [`${S}/domain/ok.ts`]: "import { z } from 'zod';\nexport const ok = z;",
}, root => {
  assert.deepEqual(analyze(root).layers, [`${S}/domain/a.ts -> ../config/metrics`, `${S}/domain/ports/p.ts -> express`]);
}));

test('adapters importing config fails, type imports included, config/metrics excepted', () => withFixture({
  [`${S}/config/db.ts`]: 'export const db = 1;',
  [`${S}/config/metrics.ts`]: 'export const m = 1;',
  [`${S}/adapters/out/a.ts`]: "import type { db } from '../../config/db';\nexport type A = typeof db;",
  [`${S}/adapters/ok.ts`]: "import { m } from '../config/metrics';\nexport const ok = m;",
}, root => {
  assert.deepEqual(analyze(root).layers, [`${S}/adapters/out/a.ts -> ../../config/db`]);
}));

test('fixed baseline entry is reported as stale (ratchet)', () => {
  assert.deepEqual(compare(none, { cycles: ['x | y'], layers: [] }), ['stale baseline cycles entry (fixed, remove it): x | y']);
});
