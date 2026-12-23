import crypto from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { FastifyInstance } from 'fastify';
import { PrismaClient } from '@prisma/client';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { lockInventoryRows } from '@common/inventory/lock-inventory-rows';
import { deleteHostedProductImage, resetProductMediaStorageCache } from '@modules/media/product-media-provider';
import { ProductsService } from './products.service';

/** The foreign keys, cascades and row locks that decide these cases exist only in Postgres. */
const databaseUrl = process.env.DATABASE_URL;

/** Creates its own rows and removes them again; touches no other row. */
describe.skipIf(!databaseUrl)('deleting a product or variant that is in a live checkout (STK2-3)', () => {
  const unique = `delete-test-${crypto.randomUUID()}`;
  let prisma: PrismaClient;
  let service: ProductsService;
  let categoryId: string;
  let cartId: string;

  beforeAll(async () => {
    prisma = new PrismaClient({ datasourceUrl: databaseUrl! });
    service = new ProductsService({
      prisma,
      redis: { scan: vi.fn().mockResolvedValue(['0', []]), del: vi.fn() },
      log: { error: vi.fn(), warn: vi.fn(), info: vi.fn() }
    } as unknown as FastifyInstance);
    categoryId = (await prisma.category.create({ data: { name: unique, slug: unique } })).id;
    cartId = (
      await prisma.cart.create({ data: { sessionToken: unique, expiresAt: new Date(Date.now() + 3_600_000) } })
    ).id;
  });

  afterAll(async () => {
    // By name, not by id: an id left undefined by a failed setup would match every row.
    await prisma.cart.deleteMany({ where: { sessionToken: unique } });
    const category = { slug: unique };
    const variant = { product: { category } };
    await prisma.inventory.deleteMany({ where: { variant } });
    await prisma.productVariant.deleteMany({ where: variant });
    await prisma.product.deleteMany({ where: { category } });
    await prisma.category.deleteMany({ where: category });
    await prisma.$disconnect();
  });

  async function createProduct() {
    const id = `${unique}-${crypto.randomUUID().slice(0, 8)}`;
    const product = await prisma.product.create({
      data: {
        name: id,
        slug: id,
        description: id,
        categoryId,
        images: { create: { url: 'https://img.test/1.jpg', altText: 'a', sortOrder: 0 } },
        variants: {
          create: [0, 1].map((n) => ({
            sku: `${id}-${n}`,
            name: 'v',
            price: 100,
            inventory: { create: { quantity: 5 } }
          }))
        }
      },
      include: { variants: true }
    });
    return { productId: product.id, variantId: product.variants[0]!.id };
  }

  const hold = (variantId: string, expiresInMs: number) =>
    prisma.cartReservation.create({
      data: { cartId, variantId, quantity: 1, expiresAt: new Date(Date.now() + expiresInMs) }
    });

  it.each([
    ['variant', (ids: { productId: string; variantId: string }) => service.adminDeleteProductVariant(ids.productId, ids.variantId)],
    ['product', (ids: { productId: string; variantId: string }) => service.adminHardDeleteProduct(ids.productId)]
  ])('keeps the %s until the hold has lapsed', async (_label, remove) => {
    const ids = await createProduct();
    const reservation = await hold(ids.variantId, 60_000);

    await expect(remove(ids)).rejects.toMatchObject({ statusCode: 409 });
    expect(await prisma.productVariant.count({ where: { id: ids.variantId } })).toBe(1);
    expect(await prisma.productImage.count({ where: { productId: ids.productId } })).toBe(1);

    await prisma.cartReservation.update({ where: { id: reservation.id }, data: { expiresAt: new Date(Date.now() - 1000) } });
    await remove(ids);
    expect(await prisma.productVariant.count({ where: { id: ids.variantId } })).toBe(0);
  });

  it('still refuses after the product or variant was deactivated during the payment', async () => {
    const ids = await createProduct();
    await hold(ids.variantId, 60_000);

    await service.adminUpdateProductVariant(ids.productId, ids.variantId, { isActive: false });
    await expect(service.adminDeleteProductVariant(ids.productId, ids.variantId)).rejects.toMatchObject({ statusCode: 409 });

    await service.adminDeleteProduct(ids.productId);
    await expect(service.adminHardDeleteProduct(ids.productId)).rejects.toMatchObject({ statusCode: 409 });
  });

  it('waits for a checkout that is taking its hold at the same moment', async () => {
    const ids = await createProduct();
    let removing: Promise<unknown> = Promise.resolve();
    await prisma.$transaction(async (tx) => {
      await lockInventoryRows(tx, [ids.variantId]);
      removing = service.adminDeleteProductVariant(ids.productId, ids.variantId);
      removing.catch(() => undefined);
      await new Promise((resolve) => setTimeout(resolve, 300));
      await tx.cartReservation.create({
        data: { cartId, variantId: ids.variantId, quantity: 1, expiresAt: new Date(Date.now() + 60_000) }
      });
    });

    await expect(removing).rejects.toMatchObject({ statusCode: 409 });
    expect(await prisma.productVariant.count({ where: { id: ids.variantId } })).toBe(1);
  });
});

describe.skipIf(!databaseUrl)('the file of a removed picture', () => {
  const unique = `image-test-${crypto.randomUUID()}`;
  const root = mkdtempSync(path.join(tmpdir(), 'image-test-'));
  const log = { error: vi.fn(), warn: vi.fn(), info: vi.fn() };
  let prisma: PrismaClient;
  let service: ProductsService;
  let categoryId: string;

  beforeAll(async () => {
    vi.stubEnv('MEDIA_STORAGE_ROOT', root);
    vi.stubEnv('CLIENT_ID', 'client');
    vi.stubEnv('MEDIA_STORAGE_PROVIDER', 'local');
    resetProductMediaStorageCache();
    prisma = new PrismaClient({ datasourceUrl: databaseUrl! });
    service = new ProductsService({
      prisma,
      redis: { scan: vi.fn().mockResolvedValue(['0', []]), del: vi.fn() },
      log
    } as unknown as FastifyInstance);
    categoryId = (await prisma.category.create({ data: { name: unique, slug: unique } })).id;
  });

  afterAll(async () => {
    await prisma.product.deleteMany({ where: { category: { slug: unique } } });
    await prisma.category.deleteMany({ where: { slug: { startsWith: unique } } });
    await prisma.$disconnect();
    vi.unstubAllEnvs();
    resetProductMediaStorageCache();
    rmSync(root, { recursive: true, force: true });
  });

  /** A stored file and the address it is served at. */
  function storeFile(entity: 'products' | 'categories') {
    const [owner, name] = [crypto.randomUUID(), `${crypto.randomUUID()}.webp`];
    const file = path.join(root, 'client', entity, owner, name);
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, 'image');
    return { file, url: `/api/v1/media/${entity}/${owner}/${name}` };
  }

  async function createProduct(url: string) {
    const slug = `${unique}-${crypto.randomUUID().slice(0, 8)}`;
    const product = await prisma.product.create({
      data: { name: slug, slug, description: slug, categoryId, images: { create: { url, altText: 'a', sortOrder: 0 } } },
      include: { images: true }
    });
    return { productId: product.id, imageId: product.images[0]!.id };
  }

  it('stays while another product shows it, also under its full address, and goes with the last one (U5-3)', async () => {
    const { file, url } = storeFile('products');
    const first = await createProduct(url);
    const second = await createProduct(`https://shop.test${url}`);
    const third = await createProduct(url);

    await service.adminDeleteProductImage(first.productId, first.imageId);
    expect(existsSync(file)).toBe(true);
    await service.adminHardDeleteProduct(second.productId);
    expect(existsSync(file)).toBe(true);
    await service.adminHardDeleteProduct(third.productId);
    expect(existsSync(file)).toBe(false);
  });

  it('stays while another category shows it (U5-3)', async () => {
    const { file, url } = storeFile('categories');
    const [first, second] = await Promise.all(
      ['a', 'b'].map((n) => prisma.category.create({ data: { name: n, slug: `${unique}-${n}`, imageUrl: url } }))
    );
    await service.adminUpdateCategory(first!.id, { imageUrl: null });
    expect(existsSync(file)).toBe(true);
    await service.adminHardDeleteCategory(second!.id);
    expect(existsSync(file)).toBe(false);
  });

  it('does not stop the picture from being removed when it cannot be deleted (A5-4)', async () => {
    const { file, url } = storeFile('products');
    // A folder in place of the file: the storage refuses to delete it.
    rmSync(file);
    mkdirSync(file);
    await expect(deleteHostedProductImage(url)).rejects.toThrow();
    const { productId, imageId } = await createProduct(url);

    await expect(service.adminDeleteProductImage(productId, imageId)).resolves.toEqual({ message: 'Product image deleted' });
    expect(await prisma.productImage.count({ where: { id: imageId } })).toBe(0);
    expect(log.error).toHaveBeenCalledWith(expect.objectContaining({ url }), expect.any(String));
  });
});
