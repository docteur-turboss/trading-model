#!/usr/bin/env node
// Gate (issue #844): every `ports:` entry of every docker-compose*.yml binds 127.0.0.1.
// A short entry ("9090:9090", "3000") or a long one without `host_ip: 127.0.0.1` publishes on
// every interface. `expose:` and `ports: !reset []` publish nothing and are ignored.
// Plain text parsing (no YAML dependency, CRLF-safe), like scripts/observability-gate.mjs.
// Also (issue #3772): tests/load/docker-compose.isolate.yml lists exactly the services of
// docker-compose.yml (plus ISOLATE_EXTRA), else a second stack keeps a fixed container_name.
//
// Usage: node scripts/compose-ports-check.mjs [rootDir]
import { existsSync, readFileSync } from 'node:fs';
import { basename, join, relative, resolve } from 'node:path';
import { walk } from './lib/fs.mjs';

// Exceptions: "<repo-relative file>:<line>" of a `ports:` item allowed to publish wider. Keep empty.
export const EXCEPTIONS = [];

const LOOPBACK = '127.0.0.1';
const ISOLATE = 'tests/load/docker-compose.isolate.yml';
// Services the isolate overlay may list beyond docker-compose.yml (from tests/e2e/docker-compose.e2e.yml).
const ISOLATE_EXTRA = ['binance-stub'];

const indentOf = (l) => l.length - l.trimStart().length;
const unquote = (s) => s.trim().replace(/\s+#.*$/, '').replace(/^(['"])(.*)\1$/, '$2');

/** Returns `[{ line, entry }]` for each `ports:` item of `text` that does not bind 127.0.0.1. */
export function wideBindings(text) {
  const lines = text.split(/\r?\n/);
  const bad = [];
  for (let i = 0; i < lines.length; i++) {
    const m = lines[i].match(/^(\s*)ports:\s*(.*)$/);
    if (!m) continue;
    const rest = m[2].replace(/(^|\s)#.*$/, '').replace(/^!override\s+/, '').trim();
    if (rest === '!reset []') continue;
    if (rest) {
      // Inline flow `ports: [a, b]`; any other value fails closed.
      // shortcut: items split on commas, so a comma inside a quoted item is misread (fails closed); upgrade with a YAML parser.
      const flow = rest.match(/^\[(.*)\]$/);
      const items = flow ? flow[1].split(',').map(unquote).filter(Boolean) : [rest];
      for (const entry of items) if (!flow || !entry.startsWith(`${LOOPBACK}:`)) bad.push({ line: i + 1, entry });
      continue;
    }
    const base = m[1].length;
    let j = i + 1;
    // Items: lines deeper than `ports:`, or a `-` at the same indent (compact YAML).
    while (j < lines.length) {
      const l = lines[j];
      if (l.trim() === '' || l.trim().startsWith('#')) { j++; continue; }
      if (indentOf(l) < base || (indentOf(l) === base && !l.trimStart().startsWith('- '))) break;
      if (!l.trimStart().startsWith('- ')) { j++; continue; }
      const itemIndent = indentOf(l);
      let k = j + 1;
      while (k < lines.length && (lines[k].trim() === '' || indentOf(lines[k]) > itemIndent)) k++;
      const block = lines.slice(j, k).join('\n');
      const first = unquote(l.trimStart().slice(2));
      const hostIp = block.match(/host_ip:\s*(\S+)/);
      const isLong = /^[\w-]+:\s/.test(first) || /^[\w-]+:$/.test(first);
      const ok = isLong ? hostIp && unquote(hostIp[1]) === LOOPBACK : first.startsWith(`${LOOPBACK}:`);
      if (!ok) bad.push({ line: j + 1, entry: first });
      j = k;
    }
    i = j - 1;
  }
  return bad;
}

/** Names of the services declared under the top-level `services:` key of `text`. */
export function serviceNames(text) {
  const names = [];
  let inServices = false;
  for (const l of text.split(/\r?\n/)) {
    if (/^\S/.test(l)) inServices = /^services:\s*(#.*)?$/.test(l);
    else if (inServices) {
      const m = l.match(/^ {2}([\w.-]+):/);
      if (m) names.push(m[1]);
    }
  }
  return names;
}

/** Errors when the isolate overlay misses a service of the base file, or lists an unknown one. */
export function isolateDrift(baseText, isolateText) {
  const base = serviceNames(baseText);
  const iso = serviceNames(isolateText);
  return [
    ...base.filter((n) => !iso.includes(n)).map((n) => `${ISOLATE}: service "${n}" of docker-compose.yml has no entry`),
    ...iso.filter((n) => !base.includes(n) && !ISOLATE_EXTRA.includes(n)).map((n) => `${ISOLATE}: service "${n}" is not in docker-compose.yml`),
  ];
}

if (process.argv[1]?.endsWith('compose-ports-check.mjs')) {
  const root = resolve(process.argv[2] ?? join(import.meta.dirname, '..'));
  const errors = [];
  for (const f of walk(root, (p) => /^docker-compose.*\.ya?ml$/.test(basename(p)))) {
    const rel = relative(root, f).replaceAll('\\', '/');
    for (const { line, entry } of wideBindings(readFileSync(f, 'utf8'))) {
      if (!EXCEPTIONS.includes(`${rel}:${line}`)) errors.push(`${rel}:${line}: port "${entry}" is not bound to ${LOOPBACK}`);
    }
  }
  if (existsSync(join(root, ISOLATE))) {
    errors.push(...isolateDrift(readFileSync(join(root, 'docker-compose.yml'), 'utf8'), readFileSync(join(root, ISOLATE), 'utf8')));
  }
  if (errors.length) {
    console.error(`compose-ports-check: ${errors.length} error(s) (issues #844, #3772):\n${errors.join('\n')}`);
    process.exit(1);
  }
  console.log('compose-ports-check: all published ports bind 127.0.0.1, isolate overlay lists every service');
}
