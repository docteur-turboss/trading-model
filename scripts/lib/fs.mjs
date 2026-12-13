import { existsSync, readdirSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';

export const ROOT = join(import.meta.dirname, '..', '..');

export const rel = (file, root = ROOT) => relative(root, file).replaceAll('\\', '/');

/** Every `packages/*` and `services/*` directory of `root`, where every gate scans `src` (a missing group gives none). */
export const workspaceDirs = (root = ROOT) =>
  ['packages', 'services'].flatMap((group) => {
    const dir = join(root, group);
    return existsSync(dir) ? readdirSync(dir).map((name) => join(dir, name)) : [];
  });

const SKIP_DIRS = new Set(['node_modules', 'dist', 'coverage', 'build', '.git']);

/** Files under `path` (a directory, or a single file) that `accept(file)` keeps, in readdir order; none if missing. */
export function walk(path, accept, files = []) {
  if (!existsSync(path)) return files;
  if (!statSync(path).isDirectory()) {
    if (accept(path)) files.push(path);
    return files;
  }
  for (const entry of readdirSync(path)) {
    if (!SKIP_DIRS.has(entry)) walk(join(path, entry), accept, files);
  }
  return files;
}

/** Exits 1 after printing `title (n):` and one `  ✗ error` line per error to stderr; returns when there is none. */
export function exitOnErrors(title, errors) {
  if (errors.length === 0) return;
  console.error(`${title} (${errors.length}):`);
  for (const error of errors) console.error(`  ✗ ${error}`);
  process.exit(1);
}
