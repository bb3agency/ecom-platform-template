import crypto from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import Fastify, { type FastifyInstance } from 'fastify';
import { PrismaClient } from '@prisma/client';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { registerGlobalErrorHandler } from '@common/errors/error-handler';
import { registerMultipartPlugin } from '@common/plugins/multipart.plugin';
import { resetProductMediaStorageCache } from '@modules/media/product-media-provider';
import { registerProductsRoutes } from './products.routes';

/** Real routes, schemas, guards, multipart plugin, error handler and database; only Redis and the login are stand-ins. */
const databaseUrl = process.env.DATABASE_URL;

/** Creates its own rows and removes them again; touches no other row. */
describe.skipIf(!databaseUrl)('admin product and category edits through the real routes', () => {
  const unique = `padm-${crypto.randomUUID()}`;
  const email = `${unique}@example.test`;
  let prisma: PrismaClient;
  let app: FastifyInstance;
  let categoryId: string;

  beforeAll(async () => {
    prisma = new PrismaClient({ datasourceUrl: databaseUrl! });
    const admin = await prisma.user.create({
      data: { firstName: 'Test', lastName: 'Admin', email, role: 'ADMIN', passwordHash: 'x' }
    });
    categoryId = (await prisma.category.create({ data: { name: unique, slug: unique } })).id;

    app = Fastify();
    app.decorateRequest('jwtVerify', async function (this: { user?: unknown }) {
      this.user = {
        sub: admin.id,
        role: 'ADMIN',
        permissions: ['products:read', 'products:write', 'categories:read', 'categories:write']
      };
    } as never);
    app.decorate('prisma', prisma as never);
    app.decorate('redis', {
      get: vi.fn().mockResolvedValue(null),
      scan: vi.fn().mockResolvedValue(['0', []]),
      del: vi.fn()
    } as never);
    await registerMultipartPlugin(app);
    await registerGlobalErrorHandler(app);
    await registerProductsRoutes(app);
  });

  afterAll(async () => {
    await app?.close();
    // By category name, not by id: an id left undefined by a failed setup would match every row.
    const category = { name: { startsWith: unique } };
    const variant = { product: { category } };
    await prisma.idempotencyRecord.deleteMany({ where: { idempotencyKey: { startsWith: unique } } });
    await prisma.inventoryAdjustment.deleteMany({ where: { variant } });
    await prisma.inventory.deleteMany({ where: { variant } });
    await prisma.productVariant.deleteMany({ where: variant });
    await prisma.product.deleteMany({ where: { category } });
    await prisma.category.deleteMany({ where: category });
    await prisma.user.deleteMany({ where: { email } });
    await prisma.$disconnect();
  });

  async function createProduct(slugSuffix = crypto.randomUUID().slice(0, 8)) {
    const slug = `${unique}-${slugSuffix}`;
    const product = await prisma.product.create({
      data: {
        name: slug,
        slug,
        description: slug,
        categoryId,
        variants: {
          create: [0, 1].map((n) => ({
            sku: `${slug}-${n}`,
            name: 'v',
            price: 100,
            compareAtPrice: 200,
            inventory: { create: { quantity: 5, lowStockThreshold: 3 } }
          }))
        }
      },
      include: { variants: { orderBy: { sku: 'asc' } } }
    });
    return { product, slug, variant: product.variants[0]!, otherVariant: product.variants[1]! };
  }

  const send = (method: 'PATCH' | 'POST', path: string, payload: Record<string, unknown>) =>
    app.inject({ method, url: `/api/v1/admin/${path}`, payload });

  describe('saving one field of a variant (JADM-2)', () => {
    it('stores a low-stock threshold sent alone', async () => {
      const { product, variant } = await createProduct();
      const response = await send('PATCH', `products/${product.id}/variants/${variant.id}`, { lowStockThreshold: 7 });
      expect(response.statusCode, response.body).toBe(200);
      expect(await prisma.inventory.findUniqueOrThrow({ where: { variantId: variant.id } })).toMatchObject({
        quantity: 5,
        lowStockThreshold: 7
      });
    });

    it('stores a quantity sent alone, with its stock movement', async () => {
      const { product, variant } = await createProduct();
      const response = await send('PATCH', `products/${product.id}/variants/${variant.id}`, { quantity: 9 });
      expect(response.statusCode, response.body).toBe(200);
      expect(await prisma.inventory.findUniqueOrThrow({ where: { variantId: variant.id } })).toMatchObject({
        quantity: 9,
        lowStockThreshold: 3
      });
      expect(await prisma.inventoryAdjustment.findMany({ where: { variantId: variant.id } })).toMatchObject([
        { delta: 4 }
      ]);
    });

    it('answers normally when a product or category edit holds nothing that is stored', async () => {
      const { product } = await createProduct();
      expect((await send('PATCH', `products/${product.id}`, { images: [] })).statusCode).toBe(200);
      expect((await send('PATCH', `categories/${categoryId}`, { notAField: 1 })).statusCode).toBeLessThan(409);
    });

    it('clears the compare price to empty, not to 0', async () => {
      const { product, variant } = await createProduct();
      const response = await send('PATCH', `products/${product.id}/variants/${variant.id}`, { compareAtPrice: null });
      expect(response.statusCode, response.body).toBe(200);
      expect(response.json().compareAtPrice).toBeNull();
      expect((await prisma.productVariant.findUniqueOrThrow({ where: { id: variant.id } })).compareAtPrice).toBeNull();
    });
  });

  describe('a slug or SKU that is already in use (JADM-9)', () => {
    it('answers 409 and says which value is taken', async () => {
      const first = await createProduct();
      const second = await createProduct();

      const slug = await send('PATCH', `products/${second.product.id}`, { slug: first.slug });
      expect(slug.statusCode, slug.body).toBe(409);
      expect(slug.json().error).toMatchObject({ code: 'CONFLICT', message: 'A product with this slug already exists' });

      const sku = await send('PATCH', `products/${second.product.id}/variants/${second.variant.id}`, {
        sku: second.otherVariant.sku
      });
      expect(sku.statusCode, sku.body).toBe(409);
      expect(sku.json().error).toMatchObject({
        code: 'CONFLICT',
        message: 'A variant with this SKU already exists. Please use a unique SKU.'
      });

      const other = await prisma.category.create({ data: { name: `${unique} other`, slug: `${unique}-other` } });
      const category = await send('PATCH', `categories/${other.id}`, { slug: unique });
      expect(category.statusCode, category.body).toBe(409);
      expect(category.json().error).toMatchObject({
        code: 'CONFLICT',
        message: 'A category with this slug already exists'
      });
    });
  });

  describe('product attributes are merged key by key (AX-1)', () => {
    const attributes = { gstRate: 5, hsnCode: '0409', shelfLifeDays: 30, fssaiNumber: 'F1' };
    const stored = async (id: string) =>
      prisma.product.findUniqueOrThrow({
        where: { id },
        select: { attributes: true, variants: { select: { hsnCode: true, gstRatePercent: true } } }
      });

    async function createWithAttributes() {
      const { product } = await createProduct();
      await prisma.product.update({ where: { id: product.id }, data: { attributes } });
      return product.id;
    }

    it('keeps the keys that were not sent, and uses the merged result for the tax fields of the sizes', async () => {
      const id = await createWithAttributes();
      expect((await send('PATCH', `products/${id}`, { attributes: { gstRate: 18 } })).statusCode).toBe(200);
      const response = await send('PATCH', `products/${id}`, { attributes: { hsnCode: '0910' } });
      expect(response.statusCode, response.body).toBe(200);
      expect(response.json().attributes).toEqual({ ...attributes, gstRate: 18, hsnCode: '0910' });
      const tax = { hsnCode: '0910', gstRatePercent: 18 };
      expect(await stored(id)).toEqual({
        attributes: { ...attributes, gstRate: 18, hsnCode: '0910' },
        variants: [tax, tax]
      });
    });

    it('removes a key sent as null, and does not store it as 0 or empty text', async () => {
      const id = await createWithAttributes();
      const response = await send('PATCH', `products/${id}`, {
        attributes: { gstRate: null, hsnCode: null, shelfLifeDays: null, allergens: null }
      });
      expect(response.statusCode, response.body).toBe(200);
      const tax = { hsnCode: null, gstRatePercent: 5 };
      expect(await stored(id)).toEqual({ attributes: { fssaiNumber: 'F1' }, variants: [tax, tax] });

      // A rate of 0 is a real rate and stays one.
      await send('PATCH', `products/${id}`, { attributes: { gstRate: 0 } });
      expect((await stored(id)).attributes).toEqual({ fssaiNumber: 'F1', gstRate: 0 });
    });

    it('keeps both changes when two admins save at the same moment', async () => {
      const id = await createWithAttributes();
      let release = () => {};
      const released = new Promise<void>((resolve) => (release = resolve));
      let saves: Promise<Array<Awaited<ReturnType<typeof send>>>> | undefined;
      // Holding the row makes both requests reach their write before either can finish.
      await prisma.$transaction(async (tx) => {
        await tx.$queryRaw`SELECT 1 FROM "Product" WHERE "id" = ${id} FOR UPDATE`;
        saves = Promise.all([
          send('PATCH', `products/${id}`, { attributes: { gstRate: 18 } }),
          send('PATCH', `products/${id}`, { attributes: { hsnCode: '0910' } })
        ]);
        setTimeout(release, 400);
        await released;
      });
      expect((await saves!).map((response) => response.statusCode)).toEqual([200, 200]);
      const tax = { hsnCode: '0910', gstRatePercent: 18 };
      expect(await stored(id)).toEqual({
        attributes: { ...attributes, gstRate: 18, hsnCode: '0910' },
        variants: [tax, tax]
      });
    });

    it('creating again at the address of an inactive product still replaces its attributes', async () => {
      const id = await createWithAttributes();
      const { slug } = await prisma.product.update({ where: { id }, data: { isActive: false } });
      const response = await app.inject({
        method: 'POST',
        url: '/api/v1/admin/products',
        headers: { 'idempotency-key': `${unique}-${crypto.randomUUID()}` },
        payload: { name: slug, slug, description: slug, categoryId, attributes: { gstRate: 12 } }
      });
      expect(response.statusCode, response.body).toBe(200);
      expect((await stored(id)).attributes).toEqual({ gstRate: 12 });
    });
  });

  describe('an attribute edit writes to the sizes only the tax field that was sent (A5-2)', () => {
    /** Two sizes with their own HSN code and an 18% rate; `attributes` is what the product itself holds. */
    async function createWithOwnSizes(attributes: Record<string, unknown> = {}) {
      const { product, slug, variant, otherVariant } = await createProduct();
      await prisma.product.update({ where: { id: product.id }, data: { attributes: attributes as never } });
      for (const [id, hsnCode] of [[variant.id, '1111'], [otherVariant.id, '2222']] as const) {
        await prisma.productVariant.update({ where: { id }, data: { hsnCode, gstRatePercent: 18 } });
      }
      return { id: product.id, slug };
    }
    const sizesOf = async (id: string) =>
      (await prisma.productVariant.findMany({ where: { productId: id }, orderBy: { sku: 'asc' } })).map((size) => [
        size.hsnCode,
        size.gstRatePercent
      ]);

    it.each([
      ['only the rate', { gstRate: 12 }, [['1111', 12], ['2222', 12]]],
      ['the rate emptied', { gstRate: null }, [['1111', 5], ['2222', 5]]],
      ['only the HSN code', { hsnCode: '0901' }, [['0901', 18], ['0901', 18]]],
      ['the HSN code emptied', { hsnCode: null }, [[null, 18], [null, 18]]],
      ['neither', { allergens: 'nuts' }, [['1111', 18], ['2222', 18]]]
    ])('%s', async (_case, sent, sizes) => {
      const { id } = await createWithOwnSizes();
      const response = await send('PATCH', `products/${id}`, { attributes: sent });
      expect(response.statusCode, response.body).toBe(200);
      expect(await sizesOf(id)).toEqual(sizes);
    });

    it('creating again at the address of an inactive product replaces both on the sizes', async () => {
      const { id, slug } = await createWithOwnSizes({ fssaiNumber: 'F1' });
      await prisma.product.update({ where: { id }, data: { isActive: false } });
      const response = await app.inject({
        method: 'POST',
        url: '/api/v1/admin/products',
        headers: { 'idempotency-key': `${unique}-${crypto.randomUUID()}` },
        payload: { name: slug, slug, description: slug, categoryId, attributes: { gstRate: 12 } }
      });
      expect(response.statusCode, response.body).toBe(200);
      expect(await sizesOf(id)).toEqual([[null, 12], [null, 12]]);
    });
  });

  describe('the characters of a slug (JADM-10)', () => {
    const slugMessage = 'Slug can contain only lowercase letters, numbers and hyphens';

    it.each(['a/b', 'Bad Slug!!', 'what?', 'a#b', '-', ''])('refuses the new slug "%s"', async (slug) => {
      const { product } = await createProduct();
      const input = { name: unique, slug, description: 'd', categoryId };
      const responses = [
        await send('PATCH', `products/${product.id}`, { slug }),
        await send('POST', 'products', input),
        await send('PATCH', `categories/${categoryId}`, { slug }),
        await send('POST', 'categories', { name: unique, slug })
      ];
      for (const response of responses) {
        expect(response.statusCode, response.body).toBe(400);
        expect(response.json().error).toMatchObject({
          code: 'VALIDATION_ERROR',
          message: slugMessage,
          details: { fields: [{ field: 'slug', rule: 'pattern', message: slugMessage }] }
        });
      }
    });

    it('still saves a product and a category whose stored slug is an old odd one', async () => {
      const { product } = await createProduct();
      const oldSlug = `${unique} Old/Slug!`;
      await prisma.product.update({ where: { id: product.id }, data: { slug: oldSlug } });
      const saved = await send('PATCH', `products/${product.id}`, { name: 'New name', slug: oldSlug });
      expect(saved.statusCode, saved.body).toBe(200);
      expect(saved.json()).toMatchObject({ name: 'New name', slug: oldSlug });

      const category = await prisma.category.create({ data: { name: `${unique} odd`, slug: `${unique} Odd/Cat` } });
      const response = await send('PATCH', `categories/${category.id}`, { name: `${unique} odd 2`, slug: category.slug });
      expect(response.statusCode, response.body).toBe(200);
    });
  });

  it('still reads a product after an image upload with a base address that is not https:// (B5-1)', async () => {
    const root = mkdtempSync(path.join(tmpdir(), 'upload-base-'));
    vi.stubEnv('MEDIA_STORAGE_PROVIDER', 'local');
    vi.stubEnv('MEDIA_STORAGE_ROOT', root);
    vi.stubEnv('PUBLIC_STORE_URL', 'http://localhost:4101');
    resetProductMediaStorageCache();
    try {
      const { product } = await createProduct();
      const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64');
      const upload = await app.inject({
        method: 'POST',
        url: `/api/v1/admin/products/${product.id}/images/upload`,
        headers: { 'content-type': 'multipart/form-data; boundary=x', 'idempotency-key': `${unique}-${crypto.randomUUID()}` },
        payload: Buffer.concat([
          Buffer.from('--x\r\nContent-Disposition: form-data; name="file"; filename="a.png"\r\nContent-Type: image/png\r\n\r\n'),
          png,
          Buffer.from('\r\n--x--\r\n')
        ])
      });
      expect(upload.statusCode, upload.body).toBeLessThan(300);
      const detail = await app.inject({ method: 'GET', url: `/api/v1/admin/products/${product.id}` });
      expect(detail.statusCode, detail.body).toBe(200);
      expect(detail.json().images[0].url).toMatch(/^\/api\/v1\/media\/products\//);
    } finally {
      vi.unstubAllEnvs();
      resetProductMediaStorageCache();
      rmSync(root, { recursive: true, force: true });
    }
  });

  describe('CSV import of a real multipart upload (JADM-8)', () => {
    const boundary = '----vitestCsvBoundary';
    const upload = (content: string, idempotencyKey = `${unique}-${crypto.randomUUID()}`) =>
      app.inject({
        method: 'POST',
        url: '/api/v1/admin/products/import-csv',
        headers: { 'content-type': `multipart/form-data; boundary=${boundary}`, 'idempotency-key': idempotencyKey },
        payload: Buffer.from(
          `--${boundary}\r\nContent-Disposition: form-data; name="csvFile"; filename="products.csv"\r\n` +
            `Content-Type: text/csv\r\n\r\n${content}\r\n--${boundary}--\r\n`
        )
      });
    const header = 'name,slug,description,categorySlug,tags,sku,variantName,price,compareAtPrice,weight,quantity,lowStockThreshold';

    it('imports a Windows file with quoted cells, reports the bad lines, and can be imported again', async () => {
      const slug = `${unique}-csv`;
      const file =
        `\uFEFF${header}\r\n` +
        `"Jam ""Best""",${slug},"Sweet, sour\r\nand red",${unique},a|b,${slug}-1,250 g,19900,24900,250,8,2\r\n` +
        `"Jam ""Best""",${slug},"Sweet, sour\r\nand red",${unique},a|b,${slug}-2,500 g,29900,,500,4,2\r\n` +
        `Tea,${slug}-tea,Green,${unique}-missing,,${slug}-tea,,100,,,1,\r\n` +
        `Bad,${slug} Bad/Slug,Green,${unique},,${slug}-bad,,100,,,1,\r\n` +
        `Big,${slug}-big,Green,${unique},,${slug}-big,,99999999999,,,1,\r\n` +
        `Odd,${slug}-odd,Gr\u0000een,${unique},,,,,,,,\r\n`;

      const key = `${unique}-first`;
      const first = await upload(file, key);
      expect(first.statusCode, first.body).toBe(200);
      expect(first.json()).toMatchObject({ createdCount: 1, updatedCount: 1, failedCount: 4 });
      expect(first.json().errors).toEqual([
        { line: 4, message: `Category not found for slug: ${unique}-missing` },
        { line: 5, message: 'Slug can contain only lowercase letters, numbers and hyphens' },
        { line: 6, message: `Invalid price for sku ${slug}-big` },
        { line: 7, message: 'This line could not be saved. Check its values.' }
      ]);

      const read = () =>
        prisma.product.findUniqueOrThrow({
          where: { slug },
          include: { variants: { orderBy: { sku: 'asc' }, include: { inventory: true } } }
        });
      const stored = await read();
      expect(stored).toMatchObject({ name: 'Jam "Best"', description: 'Sweet, sour\nand red', tags: ['a', 'b'] });
      expect(stored.variants).toMatchObject([
        { name: '250 g', price: 19900, compareAtPrice: 24900, weight: 250, inventory: { quantity: 8, lowStockThreshold: 2 } },
        { name: '500 g', price: 29900, compareAtPrice: null, weight: 500, inventory: { quantity: 4 } }
      ]);
      expect(await prisma.product.count({ where: { slug: { startsWith: `${slug}-big` } } })).toBe(0);

      // The same key gives the first answer back; a new key runs the file again.
      const replay = await upload(file, key);
      expect(replay.json()).toEqual(first.json());
      const again = await upload(file);
      expect(again.json()).toMatchObject({ createdCount: 0, updatedCount: 2, failedCount: 4 });
      expect((await read()).variants).toMatchObject([{ inventory: { quantity: 8 } }, { inventory: { quantity: 4 } }]);
      expect(await prisma.inventoryAdjustment.count({ where: { variant: { product: { slug } } } })).toBe(2);
    });

    it('keeps an attribute edit that is saved while the import is on the same product (A5-3)', async () => {
      const { product, slug } = await createProduct();
      await prisma.product.update({ where: { id: product.id }, data: { attributes: { gstRate: 5, fssaiNumber: 'F1' } } });
      let requests: Promise<Array<{ statusCode: number; body: string }>> | undefined;
      // The edit waits for the row first, the import second.
      await prisma.$transaction(async (tx) => {
        await tx.$queryRaw`SELECT 1 FROM "Product" WHERE "id" = ${product.id} FOR UPDATE`;
        const edit = send('PATCH', `products/${product.id}`, { attributes: { gstRate: 18 } }).then((response) => response);
        await new Promise((resolve) => setTimeout(resolve, 300));
        const imported = upload(`name,slug,description,categorySlug,hsncode\n${slug},${slug},d,${unique},0901\n`);
        requests = Promise.all([edit, imported.then((response) => response)]);
        await new Promise((resolve) => setTimeout(resolve, 300));
      });
      const [edit, imported] = await requests!;
      expect(edit!.statusCode, edit!.body).toBe(200);
      expect(JSON.parse(imported!.body)).toMatchObject({ updatedCount: 1, failedCount: 0 });
      const stored = await prisma.product.findUniqueOrThrow({ where: { id: product.id }, include: { variants: true } });
      expect(stored.attributes).toEqual({ gstRate: 18, fssaiNumber: 'F1', hsnCode: '0901' });
      const tax = { hsnCode: '0901', gstRatePercent: 18 };
      expect(stored.variants).toMatchObject([tax, tax]);
    });

    it('updates a product that has an old odd slug', async () => {
      const { product } = await createProduct();
      const oldSlug = `${unique} Csv/Old`;
      await prisma.product.update({ where: { id: product.id }, data: { slug: oldSlug } });
      const response = await upload(`name,slug,description,categorySlug\nRenamed,${oldSlug},d,${unique}\n`);
      expect(response.json(), response.body).toMatchObject({ updatedCount: 1, failedCount: 0 });
    });

    it('takes a file over 1 MB and refuses one over the size limit, an empty one and a missing one', async () => {
      const line = `x,${unique}-pad,${'d'.repeat(1000)},${unique}-missing\n`;
      const large = await upload(`name,slug,description,categorySlug\n${line.repeat(2)}`.padEnd(2 * 1024 * 1024, '\n'));
      expect(large.statusCode, large.body).toBe(200);
      expect(large.json()).toMatchObject({ failedCount: 2 });

      const tooLarge = await upload('x'.repeat(20 * 1024 * 1024 + 1));
      expect(tooLarge.statusCode).toBe(413);
      expect(tooLarge.json().error.message).toBe('The uploaded file is too large. Choose a smaller file and try again.');

      const empty = await upload('');
      expect([empty.statusCode, empty.json().error.message]).toEqual([400, 'CSV file is empty']);

      const missing = await app.inject({
        method: 'POST',
        url: '/api/v1/admin/products/import-csv',
        headers: { 'content-type': `multipart/form-data; boundary=${boundary}` },
        payload: `--${boundary}--\r\n`
      });
      expect([missing.statusCode, missing.json().error.message]).toEqual([400, 'Missing CSV file']);
    });
  });
});
