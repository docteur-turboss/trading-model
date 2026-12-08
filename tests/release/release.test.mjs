import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';

// Runs the real scripts/release.mjs, copied into a throwaway git repository (it releases its parent directory).
const SCRIPT = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'scripts', 'release.mjs');
const GIT_ID = ['-c', 'user.name=release-test', '-c', 'user.email=release-test@example.invalid'];
// CI runners have no git identity and the script runs `git commit` itself.
const GIT_IDENT_ENV = {
  GIT_AUTHOR_NAME: 'release-test',
  GIT_AUTHOR_EMAIL: 'release-test@example.invalid',
  GIT_COMMITTER_NAME: 'release-test',
  GIT_COMMITTER_EMAIL: 'release-test@example.invalid',
};
const GIT_NO_SIGN = ['-c', 'commit.gpgsign=false', '-c', 'tag.gpgsign=false'];
let repo;

function git(...args) {
  return execFileSync('git', [...GIT_ID, ...GIT_NO_SIGN, ...args], { cwd: repo, encoding: 'utf-8' });
}

function writeJson(path, value) {
  mkdirSync(dirname(join(repo, path)), { recursive: true });
  writeFileSync(join(repo, path), `${JSON.stringify(value, null, 2)}\n`);
}

function commit(message) {
  writeFileSync(join(repo, 'change.txt'), `${message}\n`);
  git('add', '-A');
  git('commit', '--no-verify', '-q', '-m', message);
}

function release(...args) {
  const r = spawnSync(process.execPath, [join(repo, 'scripts', 'release.mjs'), ...args], { cwd: repo, encoding: 'utf-8', env: { ...process.env, ...GIT_IDENT_ENV } });
  return { status: r.status, out: `${r.stdout}${r.stderr}` };
}

function version(path) {
  return JSON.parse(readFileSync(join(repo, path, 'package.json'), 'utf-8')).version;
}

function initRepo() {
  if (repo) rmSync(repo, { recursive: true, force: true });
  repo = mkdtempSync(join(tmpdir(), 'release-'));
  git('init', '-q');
  mkdirSync(join(repo, 'scripts'));
  copyFileSync(SCRIPT, join(repo, 'scripts', 'release.mjs'));
  writeJson('package.json', { name: 'root', version: '3.0.0' });
  writeJson('services/svc/package.json', { name: 'svc', version: '3.0.0' });
  writeJson('packages/runtime-http/package.json', { name: '@trading-model/runtime-http', version: '1.0.0' });
  commit(':tada:(http): initial');
  git('tag', '-a', 'v3.0.0', '-m', 'v3.0.0');
  commit(':sparkles:(http): add a feature');
  git('branch', '-q', '-M', 'main');
  git('branch', 'development');
}

before(initRepo);

after(() => rmSync(repo, { recursive: true, force: true }));

test('first prerelease bumps from the last stable tag: v3.0.0 + feature = 3.1.0-rc.1', () => {
  const { status, out } = release('--dry-run', '--prerelease', 'rc');
  assert.equal(status, 0, out);
  assert.match(out, /Since tag: v3\.0\.0/);
  assert.match(out, /Release 3\.1\.0-rc\.1 /);
  assert.match(out, /## \[3\.1\.0-rc\.1\]/);
  assert.match(out, /@trading-model\/runtime-http\s+1\.0\.0 → 1\.1\.0 \(minor\)/);
});

test('second prerelease: rc.2 after tag v3.1.0-rc.1, same base, no double bump of the libs', () => {
  const { status, out } = release('--prerelease', 'rc');
  assert.equal(status, 0, out);
  assert.equal(version('.'), '3.1.0-rc.1');
  assert.equal(version('services/svc'), '3.1.0-rc.1');
  assert.equal(version('packages/runtime-http'), '1.1.0');
  assert.match(out, /^## \[3\.1\.0-rc\.1\]/m);
  assert.equal(existsSync(join(repo, 'CHANGELOG.md')), false, 'no CHANGELOG.md is written (#3172)');
  commit(':rocket:(release): v3.1.0-rc.1');
  git('tag', '-a', 'v3.1.0-rc.1', '-m', 'v3.1.0-rc.1');
  commit(':bug:(http): fix the feature');

  const next = release('--dry-run', '--prerelease', 'rc');
  assert.equal(next.status, 0, next.out);
  assert.match(next.out, /Since tag: v3\.0\.0/);
  assert.match(next.out, /Release 3\.1\.0-rc\.2 /);
  assert.match(next.out, /@trading-model\/runtime-http\s+1\.0\.0 → 1\.1\.0 \(minor\)/);
  assert.doesNotMatch(next.out, /v3\.1\.0-rc\.1$/m, 'the rc.1 release commit is not a change');
});

test('stable release after a prerelease: base = last stable tag, 3.1.0, no NaN', () => {
  const { status, out } = release('--dry-run');
  assert.equal(status, 0, out);
  assert.match(out, /Since tag: v3\.0\.0/);
  assert.match(out, /Release 3\.1\.0 /);
  assert.match(out, /Root: 3\.1\.0-rc\.1 → 3\.1\.0 \(minor\)/);
  assert.match(out, /@trading-model\/runtime-http\s+1\.0\.0 → 1\.1\.0 \(minor\)/);
  assert.doesNotMatch(out, /NaN/);
});

test('prerelease number is numeric: rc.10 follows rc.9', () => {
  git('tag', 'v3.1.0-rc.9');
  const { status, out } = release('--dry-run', '--prerelease', 'rc');
  assert.equal(status, 0, out);
  assert.match(out, /Release 3\.1\.0-rc\.10 /);
});

test('refuses a missing or invalid prerelease id, --prerelease with --version, and unknown options', () => {
  for (const args of [['--prerelease'], ['--prerelease', 'rc.1'], ['--prerelease', 'rc', '--version', '3.1.0'], ['--pre-release', 'rc'], ['--publish', '--version', '3.1.0']]) {
    const { status, out } = release('--dry-run', ...args);
    assert.equal(status, 1, `${args.join(' ')}: ${out}`);
  }
});

test('an option is never taken as the value of the option before it (a dry run stays a dry run)', () => {
  for (const args of [['--prerelease', '--dry-run'], ['--prerelease', '--publish'], ['--version', '--dry-run'], ['--bump', '--dry-run']]) {
    const { status, out } = release(...args);
    assert.equal(status, 1, `${args.join(' ')}: ${out}`);
    assert.equal(git('status', '--porcelain'), '', `${args.join(' ')} wrote files`);
  }
});

test('--publish refuses a dirty tree and any branch but development', () => {
  git('checkout', '-q', '-B', 'main');
  assert.match(release('--publish', '--prerelease', 'beta').out, /requires being on development/);
  git('checkout', '-q', '-B', 'development');
  writeFileSync(join(repo, 'dirty.txt'), 'x');
  const { status, out } = release('--publish', '--prerelease', 'beta');
  rmSync(join(repo, 'dirty.txt'));
  assert.equal(status, 1, out);
  assert.match(out, /clean working tree/);
});

test('--publish commits the version on release/vX on a branch cut from development, main untouched; push failure exits 1', () => {
  git('checkout', '-q', '-B', 'main');
  git('checkout', '-q', '-B', 'development');
  const { status, out } = release('--publish', '--prerelease', 'beta');
  assert.equal(status, 1, out);
  assert.match(out, /Command failed: git push/);
  assert.doesNotMatch(out, /pushed/);
  assert.match(git('log', '-1', '--format=%s', 'release/v3.1.0-beta.1'), /v3\.1\.0-beta\.1/);
  assert.equal(git('rev-parse', 'main'), git('rev-parse', 'development'));
});



test('--prepare refuses main, development, a dirty release/* tree, and --publish / --version / --dry-run', () => {
  const head = git('rev-parse', 'HEAD');
  const refusals = [['main'], ['development'], ['release/v3.1.0', true]];
  for (const [branch, dirty] of refusals) {
    git('checkout', '-q', '-B', branch);
    if (dirty) writeFileSync(join(repo, 'dirty.txt'), 'x');
    const { status, out } = release('--prepare');
    if (dirty) rmSync(join(repo, 'dirty.txt'));
    assert.equal(status, 1, `${branch}: ${out}`);
    assert.match(out, dirty ? /--prepare requires a clean working tree/ : /--prepare requires being on a release\/\* branch/);
  }
  for (const args of [['--publish'], ['--version', '3.1.0'], ['--dry-run']]) {
    const { status, out } = release('--prepare', ...args);
    assert.equal(status, 1, `${args.join(' ')}: ${out}`);
    assert.match(out, /--prepare cannot be combined/);
  }
  assert.equal(git('rev-parse', 'HEAD'), head);
});

test('--prepare on release/*: one release commit, no tag, no merge, last line version=vX.Y.Z', () => {
  for (const [args, expected] of [[['--prerelease', 'rc'], 'v3.1.0-rc.10'], [[], 'v3.1.0']]) {
    git('checkout', '-q', '-B', 'release/v3.1.0', 'main');
    const tags = git('tag', '--list');
    const { status, out } = release('--prepare', ...args);
    assert.equal(status, 0, out);
    assert.equal(out.trim().split('\n').at(-1), `version=${expected}`);
    assert.equal(git('log', '-1', '--format=%s'), `:rocket:(release): ${expected}\n`);
    assert.equal(git('rev-parse', 'HEAD~1'), git('rev-parse', 'main'));
    assert.equal(git('tag', '--list'), tags);
    assert.equal(version('.'), expected.slice(1));
  }
});

test('--prepare, two cycles without merging main back into development: new version, no published entry, PR without conflict', () => {
  const prepareFromDevelopment = branch => {
    git('checkout', '-q', '-B', branch, 'development');
    const { status, out } = release('--prepare');
    assert.equal(status, 0, out);
    lastOut = out;
    return out.trim().split('\n').at(-1).slice('version='.length);
  };
  let lastOut = '';
  git('checkout', '-q', '-B', 'development', 'main');
  writeJson('services/old/package.json', { name: 'old', version: '3.0.0' });
  commit(':sparkles:(docs): feat A');
  const first = prepareFromDevelopment('release/first');
  git('checkout', '-q', 'main');
  git('merge', '-q', '--no-ff', '--no-edit', 'release/first');
  git('tag', '-a', first, '-m', first);

  git('checkout', '-q', 'development');
  git('rm', '-q', '-r', 'services/old');
  commit(':bug:(docs): fix B');
  const second = prepareFromDevelopment('release/second');
  const [, major, minor, patch] = first.match(/^v(\d+)\.(\d+)\.(\d+)$/).map(Number);
  assert.equal(second, `v${major}.${minor}.${patch + 1}`);
  const section = lastOut.slice(lastOut.indexOf('## ['));
  assert.match(section, /fix B/);
  assert.doesNotMatch(section, /feat A/);
  assert.equal(version('.'), second.slice(1));
  git('merge-tree', '--write-tree', 'main', 'HEAD'); // throws on a conflict
});

test('--tag refuses off main; full flow: publish, merge into main and development, tag, next publish restarts from that tag', () => {
  initRepo();
  git('checkout', '-q', 'development');
  assert.match(release('--tag').out, /requires being on main/);
  const remote = mkdtempSync(join(tmpdir(), 'release-origin-'));
  try {
    git('init', '-q', '--bare', remote);
    git('remote', 'add', 'origin', remote);
    git('push', '-q', 'origin', 'main', 'development');
    const pub = release('--publish');
    assert.equal(pub.status, 0, pub.out);
    git('checkout', '-q', 'main');
    git('commit', '-q', '--allow-empty', '--no-verify', '-m', 'local only');
    assert.match(release('--tag').out, /HEAD is not origin\/main/);
    git('reset', '-q', '--hard', 'origin/main');
    git('merge', '-q', '--no-ff', '--no-verify', '-m', 'merge release PR', 'release/v3.1.0');
    git('push', '-q', 'origin', 'main');
    assert.equal(release('--tag').status, 0);
    assert.equal(git('rev-parse', 'v3.1.0^{commit}'), git('rev-parse', 'release/v3.1.0'));
    git('checkout', '-q', 'development');
    git('merge', '-q', '--no-ff', '--no-verify', '-m', 'merge release/v3.1.0', 'release/v3.1.0');
    commit(':bug:(http): fix after release');
    assert.match(release('--dry-run').out, /Since tag: v3\.1\.0/);
  } finally {
    rmSync(remote, { recursive: true, force: true });
  }
});

test('--prepare deletes CHANGELOG.md when main changed it and development removed it (#3172)', () => {
  initRepo();
  writeFileSync(join(repo, 'CHANGELOG.md'), '## [3.0.0]\n');
  commit(':memo:(docs): changelog');
  git('branch', '-f', 'development', 'main');
  writeFileSync(join(repo, 'CHANGELOG.md'), '## [3.0.1]\n## [3.0.0]\n');
  commit(':memo:(docs): hotfix entry on main');
  git('checkout', '-q', 'development');
  git('rm', '-q', 'CHANGELOG.md');
  git('commit', '--no-verify', '-q', '-m', ':fire:(release): remove CHANGELOG.md');
  git('checkout', '-q', '-b', 'release/next');
  const { status, out } = release('--prepare');
  assert.equal(status, 0, out);
  assert.equal(existsSync(join(repo, 'CHANGELOG.md')), false);
  git('merge-base', '--is-ancestor', 'main', 'HEAD'); // throws if main was not merged
});

test('--notes <tag>: styled notes from the previous stable tag, base of a prerelease too, nothing written', () => {
  initRepo();
  writeFileSync(join(repo, 'packages/runtime-http/x.txt'), 'x');
  commit(':bug:(http): fix B');
  commit(':recycle:(http): tidy C');
  git('tag', '-a', 'v3.1.0-rc.1', '-m', 'rc');
  const { status, out } = release('--notes', 'v3.1.0-rc.1');
  assert.equal(status, 0, out);
  assert.match(out, /packages\/runtime-http \(1\.0\.0 → 1\.0\.0\)/);
  assert.match(out, /#### 🐛 Fix[\s\S]*fix B/);
  assert.match(out, /<details><summary>♻️ Refactor \(1\)<\/summary>/);
  assert.match(out, /- `packages\/runtime-http` : 1 fichiers, \+1 \/ −0/);
  assert.equal(git('status', '--porcelain'), '');
});
