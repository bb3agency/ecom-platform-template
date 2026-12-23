import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import Fastify, { type FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { registerGlobalErrorHandler } from '@common/errors/error-handler';
import { registerRateLimitPlugin } from '@common/plugins/rate-limit.plugin';
import { registerProductsRoutes } from './products.routes';
import { ProductsService } from './products.service';

const LIMIT = 300;
const READS = [
  '/api/v1/products',
  '/api/v1/products/categories',
  '/api/v1/products/categories/sweets/products',
  '/api/v1/products/ghee-laddu'
];

/** The API with its real rate limit and product routes, reached over real connections. */
describe('rate limit of the catalogue (P8-2, B8-1, B8-2)', () => {
  let app: FastifyInstance;
  let port: number;

  beforeAll(async () => {
    const list = { items: [], meta: { page: 1, limit: 20, total: 0, totalPages: 0 } };
    const product = {
      id: 'p', name: 'Laddu', slug: 'ghee-laddu', description: '', tags: [], isFeatured: false, isActive: true,
      category: { id: 'c', name: 'Sweets', slug: 'sweets' }, images: [], variants: [], reviews: []
    };
    vi.spyOn(ProductsService.prototype, 'listProducts').mockResolvedValue(list);
    vi.spyOn(ProductsService.prototype, 'listCategories').mockResolvedValue([]);
    vi.spyOn(ProductsService.prototype, 'getProductBySlug').mockResolvedValue(product as never);

    // As in main.ts: a forwarded address is believed from the proxy, here this machine.
    app = Fastify({ trustProxy: (address) => ['127.0.0.1', '::ffff:127.0.0.1'].includes(address) });
    app.decorate('prisma', {} as never);
    app.decorate('redis', {} as never);
    await registerRateLimitPlugin(app);
    await registerGlobalErrorHandler(app);
    await registerProductsRoutes(app);
    app.get('/api/v1/other', async () => ({ ok: true }));
    await app.listen({ port: 0, host: '127.0.0.1' });
    port = (app.server.address() as AddressInfo).port;
  });

  afterAll(async () => {
    vi.restoreAllMocks();
    await app?.close();
  });

  const agent = new http.Agent({ keepAlive: true, maxSockets: 10 });
  const read = (url: string, headers: Record<string, string> = {}) => new Promise<number>((resolve, reject) => {
    http.get({ host: '127.0.0.1', port, path: url, headers, agent }, (response) => {
      response.resume().on('end', () => resolve(response.statusCode ?? 0));
    }).on('error', reject);
  });
  async function refused(times: number, url: string, headers?: Record<string, string>): Promise<number> {
    const answers = await Promise.all(Array.from({ length: times }, () => read(url, headers)));
    expect(answers.every((status) => status === 200 || status === 429)).toBe(true);
    return answers.filter((status) => status === 429).length;
  }

  it.each(READS)("the shop's own server is not limited on %s", async (url) => {
    expect(await refused(LIMIT + 30, url)).toBe(0);
  });

  it.each(READS)('each visitor is, on %s', async (url) => {
    expect(await refused(LIMIT + 30, url, { 'x-forwarded-for': '49.205.10.20' })).toBe(30);
    expect(await refused(1, url, { 'x-forwarded-for': '49.205.10.21' })).toBe(0);
  });

  // What the Next.js server adds when it passes a request on (its host header, maybe empty), and
  // what other proxies add.
  it.each(['x-forwarded-for', 'x-forwarded-host', 'x-real-ip', 'forwarded', 'via', 'cf-connecting-ip'])(
    'a request that was passed on for somebody is limited, whatever is known of them (%s)',
    async (header) => {
      expect(await refused(LIMIT + 30, READS[3]!, { [header]: '' })).toBeGreaterThanOrEqual(30);
    }
  );

  it('other addresses keep their limit for the own server too', async () => {
    expect(await refused(130, '/api/v1/other')).toBe(10);
  });

  it.each([
    ['public', '49.205.10.99', '', 5],
    ['public', '2401:4900::7', '', 5],
    ['Cloudflare', '172.68.1.9', '', 5],
    ['Docker gateway', '172.18.0.1', '', 0],
    ['Docker gateway', '::ffff:172.18.0.1', '172.16.0.0/12', 0],
    ['private address that is not believed', '10.0.0.9', '172.16.0.0/12', 5]
  ])('without such a header: %s %s, trusted list "%s": %i of 305 refused', async (_kind, remoteAddress, trusted, expected) => {
    // Over a connection of this machine the address cannot be another one, so it is given here.
    vi.stubEnv('TRUSTED_PROXY_ALLOWLIST_CIDR', trusted);
    let count = 0;
    for (let i = 0; i < LIMIT + 5; i += 1) {
      const { statusCode } = await app.inject({ method: 'GET', url: READS[1]!, remoteAddress });
      count += statusCode === 429 ? 1 : 0;
    }
    vi.unstubAllEnvs();
    expect(count).toBe(expected);
  });

  it('Nginx names the visitor on every way to the API', () => {
    const config = fs.readFileSync(path.join(process.cwd(), 'nginx/client.conf.template'), 'utf8');
    const locations = config.split(/^ {2}location /m).filter((block) => block.includes('proxy_pass http://127.0.0.1:${BACKEND_PORT}'));
    expect(locations.length).toBeGreaterThan(5);
    for (const block of locations) {
      expect(block, block.slice(0, 60)).toContain('proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;');
    }
  });
});
