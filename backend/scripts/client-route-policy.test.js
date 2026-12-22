const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { readClientRoutePolicy } = require('./client-route-policy.js');
const { inspectRouteFile } = require('./route-discipline-check.js');

test('reads the client declarations, and has none without the file', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'client-route-policy-'));
  assert.deepEqual(readClientRoutePolicy(root), { endpoints: [], withoutPermissionGuard: new Set() });

  const dir = path.join(root, 'src', 'modules', 'client');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(
    path.join(dir, 'admin-route-policy.ts'),
    `import type { ClientRoutePolicy } from '@common/auth/client-route-policy';
     export const clientRoutePolicy: ClientRoutePolicy = {
       endpoints: [{ method: 'GET', path: '/api/v1/admin/client/report', permission: 'orders:read', layer: 'A' }],
       withoutPermissionGuard: [{ method: 'GET', path: '/api/v1/admin/client/feed', reason: 'Signed URL' }]
     };`
  );
  const policy = readClientRoutePolicy(root);
  fs.rmSync(root, { recursive: true });

  assert.equal(policy.endpoints[0].path, '/api/v1/admin/client/report');
  const route = (name) => `fastify.get('/api/v1/admin/client/${name}', { schema: s }, async () => ({}));`;
  assert.deepEqual(inspectRouteFile('x.routes.ts', route('feed'), policy.withoutPermissionGuard), []);
  assert.notDeepEqual(inspectRouteFile('x.routes.ts', route('other'), policy.withoutPermissionGuard), []);
});

test('core sync leaves the client folder alone', () => {
  const manifest = JSON.parse(fs.readFileSync(path.join(__dirname, '..', '..', 'core-manifest.json'), 'utf8'));
  assert.ok(manifest.backendCore.exclude.includes('backend/src/modules/client/**'));
});
