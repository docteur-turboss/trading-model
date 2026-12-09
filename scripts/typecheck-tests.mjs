/**
 * `tsc -p tsconfig.test.json` (no emit) in every workspace: ts-jest runs with `diagnostics: false`, so this is
 * the only place a spec calling `src` with a stale signature fails (AGENTS.md "Type-checked specs").
 * Stops at the first workspace with errors. Needs `bun run build`: `@trading-model/*` resolve to their `dist`.
 */
import { spawnSync } from 'node:child_process';
import { existsSync, readdirSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');

const workspaces = ['packages', 'services'].flatMap((group) =>
  readdirSync(join(ROOT, group))
    .map((name) => `${group}/${name}`)
    .filter((dir) => existsSync(join(ROOT, dir, 'package.json'))),
);

const missing = workspaces.filter((dir) => !existsSync(join(ROOT, dir, 'tsconfig.test.json')));
if (missing.length > 0) {
  console.error(`tsconfig.test.json missing in: ${missing.join(', ')}`);
  process.exit(1);
}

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
