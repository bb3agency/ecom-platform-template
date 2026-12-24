import crypto from 'node:crypto';
import { PrismaClient } from '@prisma/client';
import Fastify, { type FastifyInstance } from 'fastify';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest';
import * as alerts from '@modules/notifications/notification-failure-alert';
import { ProductsService } from '@modules/products/products.service';
import { UsersService } from '@modules/users/users.service';
import { registerGlobalErrorHandler } from './error-handler';

const databaseUrl = process.env.DATABASE_URL;
const PAIRS = 8;

/** Creates its own rows and removes them again; touches no other row. */
describe.skipIf(!databaseUrl)('the same request twice at the same moment, against Postgres (T6-3)', () => {
  const unique = `twice-${crypto.randomUUID()}`;
  const prisma = new PrismaClient({ datasourceUrl: databaseUrl! });
  const userId = crypto.randomUUID();
  const app = Fastify();
  const alert = vi.spyOn(alerts, 'sendTechnicalFailureAlert').mockResolvedValue('sent');

  beforeAll(async () => {
    await prisma.user.create({ data: { id: userId, email: `${unique}@test.local`, passwordHash: 'x' } });
    const services = { prisma, log: app.log } as unknown as FastifyInstance;
    const users = new UsersService(services);
    const products = new ProductsService(services);
    // There is no cache in this test.
    Object.assign(products, { invalidateProductListCacheSafe: async () => undefined });
    await registerGlobalErrorHandler(app);
    app.delete('/addresses/:id', async (request) => users.deleteAddress(userId, (request.params as { id: string }).id));
    app.post('/categories/:slug', async (request) => {
      const { slug } = request.params as { slug: string };
      return products.adminCreateCategory({ name: slug, slug });
    });
  });

  afterAll(async () => {
    await app.close();
    await prisma.address.deleteMany({ where: { userId } });
    await prisma.category.deleteMany({ where: { slug: { startsWith: unique } } });
    await prisma.user.deleteMany({ where: { id: userId } });
    await prisma.$disconnect();
    vi.restoreAllMocks();
  });

  const twice = async (method: 'DELETE' | 'POST', url: string) =>
    (await Promise.all([app.inject({ method, url }), app.inject({ method, url })])).map(({ statusCode }) => statusCode).sort();

  it('a delete answers 200 once, and says to the other one that the row is gone or was changed', async () => {
    for (let pair = 0; pair < PAIRS; pair += 1) {
      const { id } = await prisma.address.create({
        data: { userId, fullName: 'A', phone: '9876543210', line1: 'x', city: 'H', state: 'T', pincode: '500001' }
      });
      const [first, second] = await twice('DELETE', `/addresses/${id}`);
      expect(first).toBe(200);
      expect([404, 409]).toContain(second);
    }
    expect(alert).not.toHaveBeenCalled();
  });

  it('a create answers 200 once, and refuses the other one without a server error', async () => {
    for (let pair = 0; pair < PAIRS; pair += 1) {
      const [first, second] = await twice('POST', `/categories/${unique}-${pair}`);
      expect(first).toBe(200);
      expect([400, 409]).toContain(second);
    }
    expect(alert).not.toHaveBeenCalled();
  });
});

/** Only reads, and one write that Postgres refuses. */
describe.skipIf(!databaseUrl)('characters that Postgres cannot store', () => {
  const prisma = new PrismaClient({ datasourceUrl: databaseUrl! });
  const app = Fastify();
  let alert: MockInstance<typeof alerts.sendTechnicalFailureAlert>;

  beforeAll(async () => {
    await registerGlobalErrorHandler(app);
    app.get<{ Params: { slug: string } }>('/products/:slug', async ({ params }) =>
      prisma.product.findUnique({ where: { slug: params.slug }, select: { id: true } })
    );
    app.post<{ Params: { slug: string } }>('/locked/:slug', async ({ params }) =>
      prisma.$queryRaw`SELECT id FROM "Product" WHERE slug = ${params.slug}`
    );
    app.post<{ Body: { q: string } }>('/event', async ({ body }) =>
      prisma.analyticsEvent.create({ data: { eventType: 'SEARCH', sessionId: `unstorable-${crypto.randomUUID()}`, payload: { q: body.q } } })
    );
    // Reads a text that is not from the request.
    app.get('/courier', async () => prisma.product.findUnique({ where: { slug: 'a\u0000' }, select: { id: true } }));
  });
  beforeEach(() => {
    alert = vi.spyOn(alerts, 'sendTechnicalFailureAlert').mockReset().mockResolvedValue('sent');
  });
  afterAll(async () => {
    await app.close();
    await prisma.$disconnect();
    vi.restoreAllMocks();
  });

  it('in a request are answered with a 400, without an alert', async () => {
    const responses = [
      await app.inject({ url: '/products/a%00' }),
      await app.inject({ method: 'POST', url: '/locked/%00' }),
      await app.inject({ method: 'POST', url: '/event', payload: { q: 'a\u0000' } }),
      await app.inject({ method: 'POST', url: '/event', payload: { q: 'a\ud800' } })
    ];
    expect(responses.map(({ statusCode }) => statusCode)).toEqual([400, 400, 400, 400]);
    expect(responses[0]!.json().error.code).toBe('VALIDATION_ERROR');
    expect(alert).not.toHaveBeenCalled();
  });

  it('in a text of ours stay a server error with an alert, also when the request writes the escape out', async () => {
    expect((await app.inject({ url: '/courier?note=%5Cu0000' })).statusCode).toBe(500);
    expect(alert).toHaveBeenCalledTimes(1);
  });
});
