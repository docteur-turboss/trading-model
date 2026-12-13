/**
 * `tsc -p tsconfig.test.json` (no emit) in every package and service, plus `tests/contract` and `tests/e2e`: ts-jest runs with `diagnostics: false`, so this is
 * the only place a spec calling `src` with a stale signature fails (AGENTS.md "Type-checked specs").
 * Stops at the first workspace with errors. Needs `bun run build`: `@trading-model/*` resolve to their `dist`.
 */
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { ROOT, rel, workspaceDirs } from './lib/fs.mjs';

const workspaces = [...workspaceDirs(), join(ROOT, 'tests', 'contract'), join(ROOT, 'tests', 'e2e')]
  .map((dir) => rel(dir))
  .filter((dir) => existsSync(join(ROOT, dir, 'package.json')));

for (const dir of workspaces) {
  const tsc = createRequire(join(ROOT, dir, 'package.json')).resolve('typescript/bin/tsc');
  const result = spawnSync(process.execPath, [tsc, '-p', 'tsconfig.test.json'], {
    cwd: join(ROOT, dir),
    stdio: 'inherit',
  });
  if (result.status !== 0) {
    console.error(`typecheck:tests failed in ${dir}`);
    process.exit(result.status ?? 1);
  }
  console.log(`ok    ${dir}`);
}
