/**
 * Registers every route the way the API does at start, without a database or Redis, so an admin or
 * ops route without a permission guard fails CI instead of the start after a deploy.
 *
 * Run: npm run check:route-guards
 */
import Fastify from 'fastify';
import { registerApp } from '../src/app';
import { loadClientRoutePolicy } from '../src/common/auth/client-route-policy';

async function main(): Promise<void> {
  const app = Fastify();
  app.decorate('queues', {} as never);
  const registered = new Set<string>();
  app.addHook('onRoute', (route) => {
    for (const method of [route.method].flat()) registered.add(`${method} ${route.url}`);
  });
  await registerApp(app);
  await app.ready();
  await app.close();

  const { withoutPermissionGuard } = await loadClientRoutePolicy();
  const stale = [...withoutPermissionGuard].filter((route) => !registered.has(route));
  if (stale.length > 0) {
    throw new Error(`src/modules/client/admin-route-policy.ts exempts routes that do not exist: ${stale.join(', ')}`);
  }
  process.stdout.write(`Route guard check passed (${registered.size} routes, ${withoutPermissionGuard.size} client exemptions)\n`);
}

main().then(
  () => process.exit(0),
  (error: unknown) => {
    process.stderr.write(`Route guard check failed: ${error instanceof Error ? error.message : String(error)}\n`);
    process.exit(1);
  }
);
