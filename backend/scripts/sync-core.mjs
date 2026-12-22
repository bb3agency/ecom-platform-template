#!/usr/bin/env node
/**
 * sync-core.mjs — Apply a platform-core release tag to THIS client repo using a
 * cruft/copier-style THREE-WAY MERGE (not a wholesale overwrite).
 *
 * Instead of replacing core files with the tag's content (which silently
 * discards any client-side change and can regress markers), this computes the
 * DELTA between the client's currently-pinned core tag (old) and the requested
 * tag (new), then applies that delta on top of the client's current tree with
 * `git apply --3way`. Result:
 *   • client-local edits to UNRELATED lines survive,
 *   • only genuine overlaps produce conflict markers (which fail CI → resolved in the PR),
 *   • file deletions AND renames between versions ARE applied (the old engine could not),
 *   • the design layer / client extensions / approved-divergence paths are never touched,
 *   • PLATFORM_VERSION only ever ADVANCES (downgrade guard),
 *   • WHICH paths are core is read from the REQUESTED TAG's core-manifest.json, so a
 *     path a release newly declares core is delivered by that same release,
 *   • a delta that cannot be applied at all fails the run instead of bumping the marker.
 *
 * It does NOT commit — it leaves the working tree ready for a workflow (or a
 * human) to review the diff, then commit + open a PR. Conflicted files keep their
 * markers in the working tree but leave no unmerged index entries, because git
 * refuses `checkout -B` / `commit` while any exist.
 *
 * Usage:
 *   node backend/scripts/sync-core.mjs --tag backend-core-v0.1.5 [--remote template]
 *
 * Requires: a git remote (default `template`) pointing at the core template repo,
 * with the tag fetched/fetchable. See backend/docs/PLATFORM_VERSIONING_AND_SYNC_GUIDE.md §9.
 */
import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..'); // backend/scripts -> repo root

// Node caps captured output at 1 MiB by default; a release delta can exceed that.
const MAX_BUFFER = 256 * 1024 * 1024;

function git(args, opts = {}) {
  return execFileSync('git', args, { cwd: ROOT, encoding: 'utf8', maxBuffer: MAX_BUFFER, ...opts });
}
function gitQuiet(args, opts = {}) {
  return execFileSync('git', args, {
    cwd: ROOT,
    encoding: 'utf8',
    maxBuffer: MAX_BUFFER,
    stdio: [opts.input === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'],
    ...opts
  });
}
function tagExists(t) {
  try {
    gitQuiet(['rev-parse', '--verify', `refs/tags/${t}`]);
    return true;
  } catch {
    return false;
  }
}
function fail(msg) {
  console.error(`ERROR: ${msg}`);
  process.exit(1);
}
/** Returns >0 if a>b, <0 if a<b, 0 if equal. Plain semver (X.Y.Z). */
function semverCmp(a, b) {
  const pa = String(a).split('.').map((n) => parseInt(n, 10) || 0);
  const pb = String(b).split('.').map((n) => parseInt(n, 10) || 0);
  for (let i = 0; i < 3; i++) {
    if ((pa[i] ?? 0) !== (pb[i] ?? 0)) return (pa[i] ?? 0) - (pb[i] ?? 0);
  }
  return 0;
}

// ---------- args ----------
const argv = process.argv.slice(2);
const arg = (name, def) => {
  const i = argv.indexOf(`--${name}`);
  return i >= 0 && argv[i + 1] ? argv[i + 1] : def;
};
const tag = arg('tag');
const remote = arg('remote', 'template');
if (!tag) fail('missing --tag (e.g. --tag backend-core-v0.1.5)');

const m = /^(backend|frontend)-core-v(\d+\.\d+\.\d+)$/.exec(tag);
if (!m) fail(`tag '${tag}' must look like backend-core-vX.Y.Z or frontend-core-vX.Y.Z`);
const layer = m[1]; // 'backend' | 'frontend'
const version = m[2];

// ---------- read PLATFORM_VERSION: current pinned version + approved divergences ----------
const pvPath = join(ROOT, 'PLATFORM_VERSION');
if (!existsSync(pvPath)) fail('PLATFORM_VERSION not found at repo root');
const pv = readFileSync(pvPath, 'utf8');

const curMatch = new RegExp(`^${layer}-core:\\s*([0-9]+\\.[0-9]+\\.[0-9]+)`, 'm').exec(pv);
const currentVersion = curMatch ? curMatch[1] : null;

const approved = [];
{
  const lines = pv.split(/\r?\n/);
  let inBlock = false;
  for (const line of lines) {
    if (/^approved-divergence:/.test(line)) {
      inBlock = !/\[\s*\]/.test(line); // `approved-divergence: []` => none
      continue;
    }
    if (!inBlock) continue;
    if (/^\S/.test(line)) break; // next top-level key ends the block
    const mm = /-\s*([^\s—-][^\s—]*)/.exec(line); // `  - path/to/file — justification — ...`
    if (mm) approved.push(mm[1].trim());
  }
}

// ---------- downgrade guard ----------
if (currentVersion && semverCmp(version, currentVersion) <= 0) {
  console.log(
    `ℹ️  ${layer}-core is already at ${currentVersion} (>= requested ${version}). ` +
      `Nothing to do — sync never downgrades a marker.`
  );
  process.exit(0);
}

// ---------- pathspec helpers ----------
function toPathspec(p, exclude = false) {
  if (p.endsWith('/**')) {
    const dir = p.slice(0, -3); // a dir matches recursively as a plain pathspec
    return exclude ? `:(exclude)${dir}` : dir;
  }
  if (p.includes('*')) {
    return exclude ? `:(exclude,glob)${p}` : `:(glob)${p}`;
  }
  return exclude ? `:(exclude)${p}` : p;
}
// ---------- fetch + verify tags ----------
console.log(
  `Syncing ${layer}-core: ${currentVersion ?? '(unknown)'} → ${version}  (tag ${tag}, remote: ${remote})`
);
try {
  gitQuiet(['fetch', remote, '--tags', '--quiet']);
} catch (e) {
  fail(`cannot fetch remote '${remote}': ${(e.stderr || e.message || '').trim()}`);
}
if (!tagExists(tag)) {
  fail(`tag '${tag}' not found after fetch — is the template tagged AND pushed?`);
}
if (approved.length) {
  console.log(`  Preserving approved-divergence (not overwritten): ${approved.join(', ')}`);
}

// ---------- load manifest (from the requested tag) ----------
// The client's own copy describes the PREVIOUS release. Reading it here meant a path a
// release newly declared core was skipped by that very release: 0.6.1 moved the CSP into
// proxy.ts, and clients would have lost the old policy without receiving the new one.
const MANIFEST = 'core-manifest.json';
function manifestAt(ref) {
  try {
    return gitQuiet(['show', `${ref}:${MANIFEST}`]);
  } catch {
    return null;
  }
}
function loadManifest() {
  let text = manifestAt(tag);
  if (text === null) {
    // Only a tag older than the manifest itself lands here.
    console.warn(`  WARN: ${tag} carries no ${MANIFEST} — falling back to this repo's copy.`);
    if (!existsSync(join(ROOT, MANIFEST))) fail(`${MANIFEST} not found in ${tag} or at repo root`);
    text = readFileSync(join(ROOT, MANIFEST), 'utf8');
  }
  return JSON.parse(text);
}
const manifest = loadManifest();
const layerKey = layer === 'backend' ? 'backendCore' : 'frontendCore';
/** The layer's core paths as git pathspecs; approved divergences are never core here. */
function layerSpecs(source) {
  return [
    ...(source[layerKey]?.include ?? []).map((p) => toPathspec(p, false)),
    ...(source[layerKey]?.exclude ?? []).map((p) => toPathspec(p, true)),
    ...approved.map((p) => toPathspec(p, true))
  ];
}
const includes = manifest[layerKey]?.include ?? [];
if (includes.length === 0) fail(`${MANIFEST} has no ${layerKey}.include`);
const coreSpecs = layerSpecs(manifest);
const negatives = coreSpecs.slice(includes.length);

const oldTag = currentVersion ? `${layer}-core-v${currentVersion}` : null;
const changelog = layer === 'backend' ? 'backend/CHANGELOG.md' : 'frontend/CHANGELOG.md';
const conflicts = [];

const lines = (out) => out.split('\0').filter(Boolean);
const literal = (p) => `:(literal)${p}`;
const excludeLiteral = (p) => `:(exclude,literal)${p}`;

/** Files of the requested tag that the given pathspecs select. */
function filesInTag(specs) {
  const emptyTree = git(['hash-object', '-t', 'tree', '--stdin'], { input: '' }).trim();
  return lines(git(['diff', '--name-only', '--no-renames', '-z', emptyTree, tag, '--', ...specs]));
}

/**
 * Files this release newly declares core whose copy here is not the tag's. No sync ever
 * touched them, so the old tag is not what this repo actually started from:
 *   stale  — byte-identical to some earlier template version: never edited, just never
 *            updated, so the tag's version can replace it;
 *   edited — a real client edit, which the delta must merge into like any other.
 */
function newlyCoreFiles(have) {
  const before = manifestAt(oldTag);
  if (before === null) return { stale: [], edited: [] };
  const wasCore = new Set(filesInTag(layerSpecs(JSON.parse(before))));
  const stale = [];
  const edited = [];
  for (const file of filesInTag(coreSpecs)) {
    if (wasCore.has(file) || !have.has(file)) continue;
    const mine = git(['rev-parse', `:${file}`]).trim();
    if (mine === git(['rev-parse', `${tag}:${file}`]).trim()) continue;
    const history = git(['log', '--format=', '--raw', '--no-abbrev', '--no-renames', tag, '--', literal(file)]);
    (history.includes(mine) ? stale : edited).push(file);
  }
  return { stale, edited };
}

/**
 * Unmerged entries → plain working-tree modifications, content (markers included) kept.
 * `git checkout -B` and `git commit` both refuse to run while unmerged entries exist, so
 * leaving them made core-sync.yml die instead of opening its has-conflicts PR.
 */
function clearUnmergedEntries() {
  const unmerged = lines(git(['diff', '--name-only', '--diff-filter=U', '-z']));
  if (unmerged.length === 0) return [];
  git(['reset', '-q', '--', ...unmerged.map(literal)]);
  // A path HEAD does not have (a rename target) is untracked after the reset, which hides
  // it from `git diff --name-only`; intent-to-add makes it show up again.
  const known = new Set(lines(git(['ls-files', '-z', '--', ...unmerged.map(literal)])));
  const untracked = unmerged.filter((f) => !known.has(f) && existsSync(join(ROOT, f)));
  if (untracked.length) git(['add', '-N', '--', ...untracked.map(literal)]);
  return unmerged;
}

/** Apply `git diff oldTag..newTag` over the core paths onto the working tree via 3-way. */
function applyDelta() {
  const have = new Set(lines(git(['ls-files', '-z'])));
  const inOldTag = new Set(lines(git(['ls-tree', '-r', '--name-only', '-z', oldTag])));

  // `git apply` is all-or-nothing: ONE hunk against a file this repo does not have rejects
  // the whole release. Such a file existed at the old tag but was never delivered here (its
  // path only became core in this release), so take it whole and leave it out of the delta.
  const undelivered = filesInTag(coreSpecs).filter((f) => !have.has(f) && inOldTag.has(f));
  const { stale, edited } = newlyCoreFiles(have);
  const takenWhole = [...undelivered, ...stale];
  const deleted = (renames) =>
    lines(git(['diff', '--name-only', renames, '--diff-filter=D', '-z', oldTag, tag, '--', ...coreSpecs]));
  // Likewise a deletion of something already gone here is a no-op, not an error.
  const alreadyGone = deleted('--no-renames').filter((f) => !have.has(f));
  // And one of something edited here cannot be merged: keep the file and report it. (A
  // rename is not one of these; git merges the edit into the new path.)
  const editedThenDeleted = deleted('--find-renames').filter(
    (f) => have.has(f) && git(['rev-parse', `:${f}`]) !== git(['rev-parse', `${oldTag}:${f}`])
  );

  const patch = git([
    'diff', '--binary', oldTag, tag, '--',
    ...coreSpecs,
    ...[...takenWhole, ...alreadyGone, ...editedThenDeleted].map(excludeLiteral)
  ]);
  if (patch.trim()) {
    try {
      // --3way: fall back to a true 3-way merge (leaving conflict markers) where
      // context doesn't apply cleanly, instead of rejecting the whole patch.
      gitQuiet(['apply', '--3way', '--whitespace=nowarn'], { input: patch });
    } catch (e) {
      // Non-zero means either "applied, with conflicts" (recoverable: unmerged entries
      // exist) or "nothing applied". The latter must stop the run — going on would bump
      // PLATFORM_VERSION and open a PR claiming a release that was never delivered.
      conflicts.push(...clearUnmergedEntries());
      if (conflicts.length === 0) {
        fail(
          `the ${oldTag} → ${tag} delta could not be applied; nothing was changed.\n` +
            `${e.stderr || e.message || ''}`.trim()
        );
      }
    }
  }
  if (takenWhole.length) {
    git(['checkout', tag, '--', ...takenWhole.map(literal)]);
    console.log(`  Newly core file(s), taken whole from ${tag}:`);
    takenWhole.forEach((f) => console.log(`    ${f}`));
  }
  for (const f of editedThenDeleted) {
    console.log(`::warning file=${f}::${tag} deletes this core file, but this repo has its own edit. Delete it, or move it to the client layer.`);
  }
  // The drift gate will reject these; say why, and what to do, before it does.
  for (const f of edited) {
    console.log(
      `::warning file=${f}::this release makes the file core, but this repo has its own edit. Take the template's ` +
        `('git checkout ${tag} -- "${f}"') or list it under approved-divergence in PLATFORM_VERSION.`
    );
  }
}

if (oldTag && tagExists(oldTag)) {
  // ----- normal path: apply ONLY the delta between versions (3-way) -----
  console.log(`  Applying delta ${oldTag} → ${tag} (3-way merge; client edits preserved)`);
  applyDelta();
  // CHANGELOG is append-only, core-OWNED documentation. Clients routinely diverge
  // from it (they don't carry every template entry), so a 3-way delta reliably
  // CONFLICTS and leaves an unmerged index entry that breaks the downstream
  // `git checkout -B`/commit in core-sync.yml. Take the tag's version wholesale —
  // clients are not meant to edit the core changelog, so there's nothing to merge.
  try {
    git(['checkout', tag, '--', changelog]);
  } catch {
    /* changelog optional / absent in tag — ignore */
  }
} else {
  // ----- bootstrap path: no known baseline tag → wholesale checkout (old behavior) -----
  console.log(
    `  No baseline tag ${oldTag ?? '(none)'} available — first-time sync: checking out core files wholesale from ${tag}.`
  );
  const missing = [];
  for (const inc of includes) {
    try {
      git(['checkout', tag, '--', toPathspec(inc, false), ...negatives]);
    } catch (e) {
      const msg = `${e.stderr || ''}${e.message || ''}`;
      if (/did not match/i.test(msg)) missing.push(inc);
      else fail(`git checkout failed for '${inc}': ${msg.trim()}`);
    }
  }
  try {
    git(['checkout', tag, '--', changelog]);
  } catch {
    /* changelog optional */
  }
  if (missing.length) {
    console.log(`  Note: ${missing.length} include path(s) absent in ${tag} (skipped): ${missing.join(', ')}`);
  }
}

// ---------- bump PLATFORM_VERSION (advance only — guarded above) ----------
const lineRe = new RegExp(`^(${layer}-core:)[^\\r\\n]*`, 'm');
if (lineRe.test(pv)) {
  writeFileSync(pvPath, pv.replace(lineRe, `$1 ${version}`));
} else {
  console.warn(`  WARN: no '${layer}-core:' line in PLATFORM_VERSION — not bumped.`);
}

// ---------- summary ----------
const changed = git(['status', '--porcelain']).trim();
console.log('\nFiles changed by sync:');
console.log(changed ? changed.split('\n').map((l) => '  ' + l).join('\n') : '  (none — already in sync)');

if (conflicts.length) {
  console.log(`\n⚠ ${conflicts.length} file(s) CONFLICTED — resolve them in the PR:`);
  conflicts.forEach((f) => console.log(`    ${f}`));
  // A binary conflict has no markers for CI or a reviewer to trip over.
  for (const f of conflicts) {
    const path = join(ROOT, f);
    if (existsSync(path) && /^<{7} /m.test(readFileSync(path, 'utf8'))) continue;
    console.log(`::warning file=${f}::core-sync could not merge this file and left no conflict markers — compare it with ${tag} by hand.`);
  }
  console.log('  (These come from client-local edits overlapping the core change. CI will stay red until resolved.)');
}
console.log(`\n✅ ${layer}-core synced to ${version}. Review, then commit + open PR.`);
