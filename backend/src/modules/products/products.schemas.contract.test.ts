import { describe, expect, it } from 'vitest';
import Fastify from 'fastify';
import { registerMultipartPlugin } from '@common/plugins/multipart.plugin';
import {
  adminCreateProductVariantSchema,
  adminGetProductByIdSchema,
  adminImportProductsCsvSchema,
  adminUpdateProductSchema,
  adminUpdateProductVariantSchema,
  getProductBySlugSchema,
  listProductsSchema
} from './products.schemas';

describe('products schema contracts', () => {
  it('lets a real multipart CSV upload through to the handler (JADM-8)', async () => {
    const app = Fastify();
    await registerMultipartPlugin(app);
    app.post('/import', { schema: { ...adminImportProductsCsvSchema, response: {} } }, async (request) => ({
      csv: (await (await request.file())!.toBuffer()).toString('utf8')
    }));
    const response = await app.inject({
      method: 'POST',
      url: '/import',
      headers: { 'content-type': 'multipart/form-data; boundary=b' },
      payload:
        '--b\r\nContent-Disposition: form-data; name="csvFile"; filename="p.csv"\r\n' +
        'Content-Type: text/csv\r\n\r\nname,slug\r\n--b--\r\n'
    });
    expect(response.statusCode, response.body).toBe(200);
    expect(response.json()).toEqual({ csv: 'name,slug' });
    expect(adminImportProductsCsvSchema.consumes).toEqual(['multipart/form-data']);
    await app.close();
  });

  it('accepts an optional featured filter on the public product list', () => {
    expect(listProductsSchema.querystring.properties).toHaveProperty('featured', { type: 'boolean' });
  });

  it('keeps null for weight and box sizes, and the number rules as they were (ADM-1, ADM-2)', async () => {
    const app = Fastify();
    // Echo routes: the handler sees the body exactly as the real schema leaves it.
    app.patch('/variant', { schema: { body: adminUpdateProductVariantSchema.body } }, async (request) => request.body);
    app.post('/variant', { schema: { body: adminCreateProductVariantSchema.body } }, async (request) => request.body);

    const cleared = { weight: null, packageLengthCm: null, packageWidthCm: null, packageHeightCm: null };
    const patched = await app.inject({ method: 'PATCH', url: '/variant', payload: { price: 59900, ...cleared } });
    expect(patched.statusCode).toBe(200);
    expect(patched.json()).toEqual({ price: 59900, ...cleared });

    const created = await app.inject({
      method: 'POST',
      url: '/variant',
      payload: { sku: 'S', name: 'N', price: 1, ...cleared }
    });
    expect(created.json()).toMatchObject(cleared);

    const statusFor = async (payload: Record<string, unknown>) =>
      (await app.inject({ method: 'PATCH', url: '/variant', payload })).statusCode;
    expect(await statusFor({ weight: 0 })).toBe(200);
    expect(await statusFor({ weight: -1 })).toBe(400);
    expect(await statusFor({ packageLengthCm: 20 })).toBe(200);
    expect(await statusFor({ packageLengthCm: 0 })).toBe(400);
    expect(await statusFor({ packageHeightCm: 10001 })).toBe(400);
    expect(await statusFor({ packageWidthCm: 'wide' })).toBe(400);

    await app.close();
  });

  it('accepts a GST rate with decimals and keeps it exactly (MTH2-1)', async () => {
    const app = Fastify();
    app.patch('/product', { schema: { body: adminUpdateProductSchema.body } }, async (request) => request.body);
    const patch = (gstRate: number) =>
      app.inject({ method: 'PATCH', url: '/product', payload: { attributes: { gstRate } } });

    for (const gstRate of [0, 0.25, 1.5, 0.18, 18]) {
      const response = await patch(gstRate);
      expect(response.statusCode).toBe(200);
      expect(response.json()).toEqual({ attributes: { gstRate } });
    }
    expect((await patch(-0.25)).statusCode).toBe(400);
    expect((await patch(100.5)).statusCode).toBe(400);
    await app.close();
  });

  it('gives the admin editor the stored tax details, and keeps them out of the shop (JCON-1)', async () => {
    const app = Fastify();
    const attributes = { gstRate: 18, hsnCode: '33049990', fssaiNumber: '10012345678901' };
    const product = {
      id: 'p-1',
      name: 'Face cream',
      slug: 'face-cream',
      description: 'Cream',
      tags: [],
      isFeatured: false,
      isActive: true,
      isLocalDeliveryOnly: false,
      category: { id: 'c-1', name: 'Care', slug: 'care' },
      images: [],
      variants: [],
      reviews: [],
      attributes
    };
    let stored: unknown = attributes;
    const handler = async () => ({ ...product, attributes: stored });
    app.get('/admin', { schema: { response: adminGetProductByIdSchema.response } }, handler);
    app.patch('/admin', { schema: { response: adminUpdateProductSchema.response } }, handler);
    app.get('/shop', { schema: { response: getProductBySlugSchema.response } }, handler);

    // The editor falls back to 5% and drops the rest when these are missing, then saves that.
    expect((await app.inject({ method: 'GET', url: '/admin' })).json().attributes).toEqual(attributes);
    expect((await app.inject({ method: 'PATCH', url: '/admin' })).json().attributes).toEqual(attributes);
    const shop = await app.inject({ method: 'GET', url: '/shop' });
    expect(shop.statusCode).toBe(200);
    expect(shop.json()).not.toHaveProperty('attributes');

    stored = null;
    expect((await app.inject({ method: 'GET', url: '/admin' })).json().attributes).toBeNull();
    await app.close();
  });
});
