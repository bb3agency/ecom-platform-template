#!/usr/bin/env node
/**
 * check-core-manifest.mjs — Fail if a core-manifest.json include matches no tracked file.
 *
 * A dead include means core code moved and the manifest did not follow, so the file at its
 * new path is neither synced to clients nor covered by the drift gate. That is how the CSP
 * nearly shipped to nobody: the manifest still listed `frontend/middleware.ts` after the
 * file became `proxy.ts`.
 *
 * Usage: node backend/scripts/check-core-manifest.mjs   (npm run check:core-manifest)
 * Also run by check-core-drift.sh, which is what runs it in every client's CI.
 */
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const manifest = JSON.parse(readFileSync(join(ROOT, 'core-manifest.json'), 'utf8'));

const dead = [];
for (const layer of ['backendCore', 'frontendCore']) {
  for (const include of manifest[layer]?.include ?? []) {
    const tracked = execFileSync('git', ['ls-files', '-z', '--', `:(glob)${include}`], {
      cwd: ROOT,
      encoding: 'utf8',
      maxBuffer: 64 * 1024 * 1024
    });
    if (!tracked) dead.push(`${layer}: ${include}`);
  }
}

if (dead.length) {
  console.error('❌ core-manifest: include path(s) that match no tracked file:');
  for (const entry of dead) console.error(`   ${entry}`);
  console.error('   Point each at where the code lives now, or remove it.');
  process.exit(1);
}
console.log('✅ core-manifest: every include matches at least one tracked file.');
