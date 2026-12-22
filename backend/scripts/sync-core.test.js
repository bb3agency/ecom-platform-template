const test = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync, spawnSync } = require('node:child_process');
const { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { dirname, join, resolve } = require('node:path');

/**
 * End-to-end tests of the release path a client goes through: a template repo with two
 * core tags, a client repo pinned to the older one, the real sync-core.mjs, then the
 * real shell of core-sync.yml's commit step (up to its push) and the real drift gate.
 */

const REPO_ROOT = resolve(__dirname, '..', '..');
const SCRIPTS = ['sync-core.mjs', 'check-core-drift.sh', 'check-core-manifest.mjs'];

// On Windows a bare `bash` can be WSL's, which cannot see these paths; use git's own.
const BASH =
  process.platform === 'win32'
    ? join(execFileSync('git', ['--exec-path'], { encoding: 'utf8' }).trim(), '..', '..', '..', 'bin', 'bash.exe')
    : 'bash';

const env = {
  ...process.env,
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_CONFIG_GLOBAL: process.platform === 'win32' ? 'NUL' : '/dev/null',
  GIT_AUTHOR_NAME: 't',
  GIT_AUTHOR_EMAIL: 't@example.com',
  GIT_COMMITTER_NAME: 't',
  GIT_COMMITTER_EMAIL: 't@example.com'
};
const git = (cwd, ...args) => execFileSync('git', args, { cwd, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });

function write(root, files) {
  for (const [file, content] of Object.entries(files)) {
    const path = join(root, file);
    if (content === null) {
      rmSync(path);
      continue;
    }
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, content);
  }
}

function commit(root, files, message) {
  write(root, files);
  git(root, 'add', '-A');
  git(root, 'commit', '-q', '--allow-empty', '-m', message);
}

const manifest = (include, exclude = []) =>
  JSON.stringify({
    backendCore: { include: ['backend/scripts/**', 'core-manifest.json'], exclude: [] },
    frontendCore: { include, exclude }
  });
const pins = (frontend) => `backend-core: 1.0.0\nfrontend-core: ${frontend}\napproved-divergence: []\n`;
const body = (middle) => ['one', 'two', 'three', middle, 'five', 'six', 'seven', ''].join('\n');

/** Template at tags 1.0.0 → 1.1.0, plus a client created from 1.0.0 with its own edits. */
function fixture(t, { history, base, release, client }) {
  const dir = mkdtempSync(join(tmpdir(), 'sync-core-'));
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5 }));
  const template = join(dir, 'template');
  const site = join(dir, 'client');
  const scripts = Object.fromEntries(
    SCRIPTS.map((name) => [`backend/scripts/${name}`, readFileSync(join(__dirname, name), 'utf8').replace(/\r\n/g, '\n')])
  );

  mkdirSync(template);
  git(template, 'init', '-q', '-b', 'main');
  if (history) commit(template, history, 'before the first tag');
  commit(template, { ...scripts, PLATFORM_VERSION: pins('1.0.0'), 'frontend/CHANGELOG.md': '1.0.0\n', ...base }, 'base');
  git(template, 'tag', 'backend-core-v1.0.0');
  git(template, 'tag', 'frontend-core-v1.0.0');

  // Clients do not share history with the template, so copy the tree instead of cloning.
  cpSync(template, site, { recursive: true, filter: (src) => !/[\\/]\.git$/.test(src) });
  git(site, 'init', '-q', '-b', 'main');
  commit(site, client ?? {}, 'client');
  git(site, 'remote', 'add', 'template', template);

  commit(template, { 'frontend/CHANGELOG.md': '1.1.0\n', ...release }, 'release');
  git(template, 'tag', 'frontend-core-v1.1.0');

  const sync = () =>
    spawnSync(process.execPath, ['backend/scripts/sync-core.mjs', '--tag', 'frontend-core-v1.1.0'], { cwd: site, env, encoding: 'utf8' });
  return {
    site,
    sync,
    read: (file) => readFileSync(join(site, file), 'utf8'),
    has: (file) => existsSync(join(site, file))
  };
}

/** core-sync.yml's own "Commit + open/refresh PR" shell, stopping where it starts pushing. */
function runWorkflowCommit(site) {
  const workflow = readFileSync(join(REPO_ROOT, '.github', 'workflows', 'core-sync.yml'), 'utf8').replace(/\r\n/g, '\n');
  const step = workflow.slice(workflow.indexOf('- name: Commit + open/refresh PR'));
  const script = step.slice(step.indexOf('run: |\n') + 'run: |\n'.length, step.indexOf('git push -u origin'));
  assert.match(script, /CONFLICTS=/);
  assert.match(script, /git checkout -B/);
  const run = script.replace(/^ {10}/gm, '').replaceAll('${{ inputs.tag }}', 'frontend-core-v1.1.0');
  return spawnSync(BASH, ['-c', `${run}\necho "CONFLICTS=[$CONFLICTS]"`], { cwd: site, env, encoding: 'utf8' });
}

const driftGate = (site) =>
  spawnSync(BASH, ['backend/scripts/check-core-drift.sh'], { cwd: site, env: { ...env, CORE_DRIFT_STRICT: 'true' }, encoding: 'utf8' });

const ENGINE = manifest(['frontend/lib/**']);
const ENGINE_AND_PROXY = manifest(['frontend/lib/**', 'frontend/proxy.ts']);

test('delivers a path in the same release that declares it core', (t) => {
  const f = fixture(t, {
    base: { 'core-manifest.json': ENGINE, 'frontend/lib/a.ts': 'a\n', 'frontend/proxy.ts': 'no csp\n' },
    release: { 'core-manifest.json': ENGINE_AND_PROXY, 'frontend/lib/a.ts': 'a2\n', 'frontend/proxy.ts': 'csp\n' }
  });
  const result = f.sync();
  assert.equal(result.status, 0, result.stderr);
  assert.equal(f.read('frontend/proxy.ts'), 'csp\n');
  assert.equal(f.read('frontend/lib/a.ts'), 'a2\n');
});

test('takes a newly core file the client never received, and still applies the rest', (t) => {
  const f = fixture(t, {
    base: { 'core-manifest.json': ENGINE, 'frontend/lib/a.ts': 'a\n', 'frontend/proxy.ts': 'v1\n' },
    release: { 'core-manifest.json': ENGINE_AND_PROXY, 'frontend/lib/a.ts': 'a2\n', 'frontend/proxy.ts': 'v2\n' },
    client: { 'frontend/proxy.ts': null }
  });
  const result = f.sync();
  assert.equal(result.status, 0, result.stderr);
  assert.equal(f.read('frontend/proxy.ts'), 'v2\n');
  assert.equal(f.read('frontend/lib/a.ts'), 'a2\n');
});

test('replaces a newly core file the client holds in an old, unedited template version', (t) => {
  const f = fixture(t, {
    history: { 'frontend/proxy.ts': 'v0\n' },
    base: { 'core-manifest.json': ENGINE, 'frontend/lib/a.ts': 'a\n', 'frontend/proxy.ts': 'v1\n' },
    release: { 'core-manifest.json': ENGINE_AND_PROXY },
    client: { 'frontend/proxy.ts': 'v0\n' }
  });
  const result = f.sync();
  assert.equal(result.status, 0, result.stderr);
  assert.equal(f.read('frontend/proxy.ts'), 'v1\n');
  assert.doesNotMatch(result.stdout, /::warning/);
});

test('keeps a client edit to a newly core file and says it needs a decision', (t) => {
  const f = fixture(t, {
    base: { 'core-manifest.json': ENGINE, 'frontend/lib/a.ts': 'a\n', 'frontend/proxy.ts': 'v1\n' },
    release: { 'core-manifest.json': ENGINE_AND_PROXY },
    client: { 'frontend/proxy.ts': 'client\n' }
  });
  const result = f.sync();
  assert.equal(result.status, 0, result.stderr);
  assert.equal(f.read('frontend/proxy.ts'), 'client\n');
  assert.match(result.stdout, /::warning file=frontend\/proxy\.ts::/);
});

test('respects excludes that only the requested tag declares', (t) => {
  const f = fixture(t, {
    base: { 'core-manifest.json': ENGINE, 'frontend/lib/a.ts': 'a\n', 'frontend/lib/brand.ts': 'v1\n' },
    release: {
      'core-manifest.json': manifest(['frontend/lib/**'], ['frontend/lib/brand.ts']),
      'frontend/lib/a.ts': 'a2\n',
      'frontend/lib/brand.ts': 'v2\n'
    }
  });
  assert.equal(f.sync().status, 0);
  assert.equal(f.read('frontend/lib/a.ts'), 'a2\n');
  assert.equal(f.read('frontend/lib/brand.ts'), 'v1\n');
});

test('a conflict reaches a committed branch through the real workflow shell', (t) => {
  const f = fixture(t, {
    base: { 'core-manifest.json': ENGINE, 'frontend/lib/layout.tsx': body('four'), 'frontend/lib/a.ts': 'a\n' },
    release: { 'frontend/lib/layout.tsx': body('template'), 'frontend/lib/a.ts': 'a2\n' },
    client: { 'frontend/lib/layout.tsx': body('client') }
  });
  const result = f.sync();
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /CONFLICTED[\s\S]*frontend\/lib\/layout\.tsx/);
  assert.equal(git(f.site, 'ls-files', '--unmerged'), '');
  assert.match(f.read('frontend/lib/layout.tsx'), /^<{7} [\s\S]*client[\s\S]*^={7}$[\s\S]*template[\s\S]*^>{7} /m);

  const workflow = runWorkflowCommit(f.site);
  assert.equal(workflow.status, 0, workflow.stderr);
  assert.match(workflow.stdout, /CONFLICTS=\[frontend\/lib\/layout\.tsx\]/);
  assert.equal(git(f.site, 'branch', '--show-current').trim(), 'core-sync/frontend-core-v1.1.0');
  assert.equal(git(f.site, 'status', '--porcelain'), '');
  assert.match(git(f.site, 'show', 'HEAD:frontend/lib/layout.tsx'), /^<{7} /m);
  assert.equal(git(f.site, 'show', 'HEAD:frontend/lib/a.ts'), 'a2\n');
});

test('a conflict inside a renamed file is still reported to the workflow', (t) => {
  const f = fixture(t, {
    base: { 'core-manifest.json': ENGINE, 'frontend/lib/middleware.ts': body('four') },
    release: { 'frontend/lib/middleware.ts': null, 'frontend/lib/proxy.ts': body('template') },
    client: { 'frontend/lib/middleware.ts': body('client') }
  });
  const result = f.sync();
  assert.equal(result.status, 0, result.stderr);
  const workflow = runWorkflowCommit(f.site);
  assert.equal(workflow.status, 0, workflow.stderr);
  assert.match(workflow.stdout, /CONFLICTS=\[frontend\/lib\/proxy\.ts\]/);
});

test('a file the release deletes but the client edited is kept, flagged, and blocks nothing else', (t) => {
  const f = fixture(t, {
    base: { 'core-manifest.json': ENGINE, 'frontend/lib/a.ts': 'a\n', 'frontend/lib/b.ts': body('four') },
    release: { 'frontend/lib/a.ts': null, 'frontend/lib/b.ts': body('template') },
    client: { 'frontend/lib/a.ts': 'client\n' }
  });
  const result = f.sync();
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /::warning file=frontend\/lib\/a\.ts::/);
  assert.equal(f.read('frontend/lib/a.ts'), 'client\n');
  assert.equal(f.read('frontend/lib/b.ts'), body('template'));
  assert.equal(runWorkflowCommit(f.site).status, 0);
});

test('a clean sync merges around client edits and reports no conflicts', (t) => {
  const f = fixture(t, {
    base: { 'core-manifest.json': ENGINE, 'frontend/lib/layout.tsx': body('four'), 'frontend/lib/old.ts': 'x\n' },
    release: { 'frontend/lib/layout.tsx': body('four').replace('seven', 'SEVEN'), 'frontend/lib/old.ts': null, 'frontend/lib/new.ts': 'n\n' },
    client: { 'frontend/lib/layout.tsx': body('four').replace('one', 'ONE') }
  });
  assert.equal(f.sync().status, 0);
  assert.equal(f.read('frontend/lib/layout.tsx'), body('four').replace('one', 'ONE').replace('seven', 'SEVEN'));
  assert.equal(f.has('frontend/lib/old.ts'), false);
  assert.equal(f.read('frontend/lib/new.ts'), 'n\n');
  assert.match(f.read('PLATFORM_VERSION'), /^frontend-core: 1\.1\.0$/m);
  const workflow = runWorkflowCommit(f.site);
  assert.equal(workflow.status, 0, workflow.stderr);
  assert.match(workflow.stdout, /CONFLICTS=\[\]/);
});

test('deleting a file the client already lacks does not reject the release', (t) => {
  const f = fixture(t, {
    base: { 'core-manifest.json': ENGINE, 'frontend/lib/a.ts': 'a\n', 'frontend/lib/old.ts': 'x\n' },
    release: { 'frontend/lib/a.ts': 'a2\n', 'frontend/lib/old.ts': null },
    client: { 'frontend/lib/old.ts': null }
  });
  const result = f.sync();
  assert.equal(result.status, 0, result.stderr);
  assert.equal(f.read('frontend/lib/a.ts'), 'a2\n');
});

test('a delta that cannot be applied fails the run and leaves the version pin alone', (t) => {
  const f = fixture(t, {
    base: { 'core-manifest.json': ENGINE, 'frontend/lib/a.ts': 'a\n' },
    release: { 'frontend/lib/a.ts': 'a2\n' }
  });
  // An uncommitted edit: `git apply --3way` refuses the whole patch.
  write(f.site, { 'frontend/lib/a.ts': 'dirty\n' });
  const result = f.sync();
  assert.equal(result.status, 1);
  assert.match(result.stderr, /could not be applied; nothing was changed/);
  assert.match(f.read('PLATFORM_VERSION'), /^frontend-core: 1\.0\.0$/m);
});

test('the drift gate judges each layer by the manifest of its own pinned tag', (t) => {
  const f = fixture(t, {
    base: { 'core-manifest.json': ENGINE, 'frontend/lib/a.ts': 'a\n', 'frontend/proxy.ts': 'no csp\n' },
    release: { 'core-manifest.json': ENGINE_AND_PROXY, 'frontend/proxy.ts': 'csp\n' },
    client: { 'frontend/proxy.ts': 'client copy\n' }
  });
  // Pinned to 1.0.0, where proxy.ts was not core: a differing copy is allowed.
  git(f.site, 'fetch', '-q', 'template', '--tags');
  const before = driftGate(f.site);
  assert.equal(before.status, 0, before.stdout + before.stderr);

  // Claims 1.1.0 but never received the file: exactly how 0.6.1 would have lost the CSP.
  commit(f.site, { PLATFORM_VERSION: pins('1.1.0') }, 'claims 1.1.0');
  const after = driftGate(f.site);
  assert.equal(after.status, 1, after.stdout + after.stderr);
  assert.match(after.stdout, /frontend\/proxy\.ts/);
});

test('the drift gate rejects a manifest include that matches nothing', (t) => {
  const f = fixture(t, {
    base: { 'core-manifest.json': manifest(['frontend/lib/**', 'frontend/middleware.ts']), 'frontend/lib/a.ts': 'a\n' },
    release: {}
  });
  const result = driftGate(f.site);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /frontendCore: frontend\/middleware\.ts/);
});
