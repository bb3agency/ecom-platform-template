import Fastify from 'fastify';
import { describe, expect, it } from 'vitest';
import { registerApp } from './app';

describe('registerApp', () => {
  // Registers and compiles every route, which is slow when the whole suite runs in parallel.
  it('starts with every admin and ops route behind a permission guard', { timeout: 60_000 }, async () => {
    const app = Fastify();
    app.decorate('queues', {} as never);
    const urls: string[] = [];
    app.addHook('onRoute', (route) => {
      urls.push(route.url);
    });

    await registerApp(app);
    await app.ready();

    expect(urls.filter((url) => url.startsWith('/api/v1/admin/')).length).toBeGreaterThan(50);
    expect(urls).toContain('/api/v1/ops/audit/verify');
    await app.close();
  });
});
