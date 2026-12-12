/**
 * Jest `moduleNameMapper` of `@trading-model/*` to package sources, limited to the declared deps and
 * their transitive runtime deps (AGENTS.md "Testing conventions"): an undeclared package does not resolve.
 */
const { existsSync, readFileSync } = require('node:fs');
const Module = require('node:module');
const { join } = require('node:path');

const SCOPE = '@trading-model/';
const PACKAGES_DIR = join(__dirname, '..', 'packages');

function readManifest(dir) {
  return JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'));
}

function internalNames(record = {}) {
  return Object.keys(record).filter((name) => name.startsWith(SCOPE));
}

function packageDir(name) {
  return join(PACKAGES_DIR, name.slice(SCOPE.length));
}

function resolvablePackages(workspaceDir) {
  const manifest = readManifest(workspaceDir);
  const pending = [
    ...internalNames(manifest.dependencies),
    ...internalNames(manifest.devDependencies),
  ];
  if (manifest.name.startsWith(SCOPE)) pending.push(manifest.name);

  const seen = new Set();
  while (pending.length > 0) {
    const name = pending.pop();
    if (seen.has(name)) continue;
    seen.add(name);
    pending.push(...internalNames(readManifest(packageDir(name)).dependencies));
  }
  return [...seen].sort();
}

function workspaceModuleNameMapper(workspaceDir) {
  const mapper = {};
  for (const name of resolvablePackages(workspaceDir)) {
    const src = join(packageDir(name), 'src').replaceAll('\\', '/');
    mapper[`^${name}/(.*)$`] = `${src}/$1`;
    if (existsSync(join(src, 'index.ts'))) mapper[`^${name}$`] = `${src}/index.ts`;
  }
  return mapper;
}

/**
 * Applies the same mapping to `require` in a worker thread (preload it with `-r`), where Jest's
 * moduleNameMapper does not apply, so no build is needed.
 */
function installWorkspaceResolver(workspaceDir) {
  const rules = Object.entries(workspaceModuleNameMapper(workspaceDir)).map(
    ([pattern, target]) => [new RegExp(pattern), target],
  );
  const resolveFilename = Module._resolveFilename;
  Module._resolveFilename = function (request, ...rest) {
    const rule = rules.find(([re]) => re.test(request));
    return resolveFilename.call(this, rule ? request.replace(...rule) : request, ...rest);
  };
}

module.exports = { workspaceModuleNameMapper, installWorkspaceResolver };
