import { describe, expect, it, vi } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { ProductsService } from './products.service';

type ProductRow = {
  id: string;
  name: string;
  slug: string;
  description: string;
  categoryId: string;
  tags: string[];
  isFeatured: boolean;
  isLocalDeliveryOnly: boolean;
  attributes: Record<string, unknown> | null;
};
type VariantRow = {
  id: string;
  productId: string;
  sku: string;
  name: string;
  price: number;
  compareAtPrice: number | null;
  weight: number | null;
  hsnCode: string | null;
  gstRatePercent: number;
  isActive: boolean;
};
type InventoryRow = {
  variantId: string;
  quantity: number;
  lowStockThreshold: number;
  lowStockAlerted: boolean;
};
type Store = {
  products: ProductRow[];
  variants: VariantRow[];
  inventory: InventoryRow[];
  ledger: Array<Record<string, unknown>>;
};

function seededStore(): Store {
  return {
    products: [
      {
        id: 'prod_1',
        name: 'Honey',
        slug: 'honey',
        description: 'Old text',
        categoryId: 'cat_1',
        tags: ['a'],
        isFeatured: true,
        isLocalDeliveryOnly: true,
        attributes: { hsnCode: '0409', gstRate: 18, fssaiNumber: 'F1' }
      }
    ],
    variants: [
      {
        id: 'var_1',
        productId: 'prod_1',
        sku: 'SKU-1',
        name: '500 g jar',
        price: 5000,
        compareAtPrice: null,
        weight: 500,
        hsnCode: '0409',
        gstRatePercent: 18,
        isActive: true
      }
    ],
    inventory: [{ variantId: 'var_1', quantity: 40, lowStockThreshold: 7, lowStockAlerted: false }],
    ledger: []
  };
}

/** In-memory Prisma stand-in whose callback `$transaction` rolls everything back on a throw. */
function makeImportFastify(store: Store) {
  const drop = <T extends Record<string, unknown>>(data: T) =>
    Object.fromEntries(Object.entries(data).filter(([, value]) => value !== undefined));

  const prisma = {
    storeSettings: { findUnique: vi.fn().mockResolvedValue({ defaultLowStockThreshold: 5 }) },
    user: { findUnique: vi.fn().mockResolvedValue({ email: 'ops@example.test' }) },
    category: {
      findFirst: vi.fn(async ({ where }: { where: { slug: string } }) =>
        where.slug === 'pantry' ? { id: 'cat_1' } : null
      )
    },
    product: {
      findUnique: vi.fn(async ({ where }: { where: { slug: string } }) => {
        const row = store.products.find((product) => product.slug === where.slug);
        return row ? structuredClone(row) : null;
      }),
      create: vi.fn(async ({ data }: { data: Partial<ProductRow> }) => {
        const row = {
          id: `prod_${store.products.length + 1}`,
          tags: [],
          isFeatured: false,
          isLocalDeliveryOnly: false,
          attributes: null,
          ...drop(data)
        } as unknown as ProductRow;
        store.products.push(row);
        return { ...row };
      }),
      update: vi.fn(async ({ where, data }: { where: { id: string }; data: Partial<ProductRow> }) => {
        const row = store.products.find((product) => product.id === where.id);
        return Object.assign(row ?? {}, drop(data));
      })
    },
    productVariant: {
      findUnique: vi.fn(async ({ where }: { where: { sku: string } }) => {
        const row = store.variants.find((variant) => variant.sku === where.sku);
        return row ? { ...row } : null;
      }),
      create: vi.fn(async ({ data }: { data: Partial<VariantRow> }) => {
        const row = { id: `var_${store.variants.length + 1}`, compareAtPrice: null, weight: null, hsnCode: null, ...drop(data) } as unknown as VariantRow;
        store.variants.push(row);
        return { ...row };
      }),
      update: vi.fn(async ({ where, data }: { where: { id: string }; data: Partial<VariantRow> }) => {
        const row = store.variants.find((variant) => variant.id === where.id);
        return Object.assign(row ?? {}, drop(data));
      }),
      updateMany: vi.fn(async ({ where, data }: { where: { productId: string }; data: Partial<VariantRow> }) => {
        const rows = store.variants.filter((variant) => variant.productId === where.productId);
        rows.forEach((row) => Object.assign(row, drop(data)));
        return { count: rows.length };
      })
    },
    inventory: {
      findUnique: vi.fn(async ({ where }: { where: { variantId: string } }) => {
        const row = store.inventory.find((inventory) => inventory.variantId === where.variantId);
        return row ? { ...row } : null;
      }),
      create: vi.fn(async ({ data }: { data: Partial<InventoryRow> }) => {
        store.inventory.push({ lowStockAlerted: false, ...data } as InventoryRow);
        return data;
      }),
      updateMany: vi.fn(
        async ({ where, data }: { where: { variantId: string; quantity?: { gte: number } }; data: Record<string, unknown> }) => {
          const row = store.inventory.find((inventory) => inventory.variantId === where.variantId);
          if (!row || (where.quantity && row.quantity < where.quantity.gte)) return { count: 0 };
          const { quantity, ...rest } = data as { quantity?: { increment?: number; decrement?: number } };
          row.quantity += (quantity?.increment ?? 0) - (quantity?.decrement ?? 0);
          Object.assign(row, drop(rest));
          return { count: 1 };
        }
      )
    },
    inventoryAdjustment: {
      findUnique: async ({ where }: { where: { idempotencyKey: string } }) =>
        store.ledger.find((row) => row.idempotencyKey === where.idempotencyKey) ?? null,
      create: vi.fn(async ({ data }: { data: Record<string, unknown> }) => {
        store.ledger.push(data);
        return data;
      })
    },
    $queryRaw: vi.fn().mockResolvedValue([]),
    $transaction: vi.fn(async (run: (tx: unknown) => Promise<unknown>) => {
      const before = structuredClone(store);
      try {
        return await run(prisma);
      } catch (error) {
        Object.assign(store, before);
        throw error;
      }
    })
  };
  const redis = {
    scan: vi.fn().mockResolvedValue(['0', ['products:list:x']]),
    del: vi.fn().mockResolvedValue(1)
  };
  const fastify = {
    prisma,
    redis,
    log: { error: vi.fn(), warn: vi.fn(), info: vi.fn() }
  } as unknown as FastifyInstance;
  return { service: new ProductsService(fastify), redis };
}

describe('CSV import leaves what the file does not mention unchanged (ORD-1)', () => {
  it('keeps stock, threshold, flags, tags and tax attributes when the columns are missing', async () => {
    const store = seededStore();
    const { service, redis } = makeImportFastify(store);

    const result = await service.adminImportProductsCsv({
      csv: 'name,slug,description,categoryslug,sku,price\nHoney,honey,New text,pantry,SKU-1,6000'
    });

    expect(result).toMatchObject({ createdCount: 0, updatedCount: 1, failedCount: 0 });
    expect(store.products[0]).toEqual({ ...seededStore().products[0], description: 'New text' });
    expect(store.variants[0]).toEqual({ ...seededStore().variants[0], price: 6000 });
    expect(store.inventory).toEqual(seededStore().inventory);
    expect(store.ledger).toEqual([]);
    // An update-only run changes prices too, so the cached lists must go.
    expect(redis.del).toHaveBeenCalledWith('products:list:x');
  });

  it('keeps the same values when the columns exist but the cells are blank', async () => {
    const store = seededStore();
    const { service } = makeImportFastify(store);

    const result = await service.adminImportProductsCsv({
      csv: [
        'name,slug,description,categoryslug,tags,isfeatured,islocaldeliveryonly,sku,variantname,price,compareatprice,weight,quantity,lowstockthreshold,hsncode,gstrate',
        'Honey,honey,Old text,pantry,,,,SKU-1,, ,,,,,,'
      ].join('\n')
    });

    expect(result).toMatchObject({ updatedCount: 1, failedCount: 0 });
    expect(store).toEqual(seededStore());
  });

  it('changes the HSN code alone without losing the GST rate or other attributes', async () => {
    const store = seededStore();
    const { service } = makeImportFastify(store);

    await service.adminImportProductsCsv({
      csv: 'name,slug,description,categoryslug,hsncode\nHoney,honey,Old text,pantry,040900'
    });

    expect(store.products[0]?.attributes).toEqual({ hsnCode: '040900', gstRate: 18, fssaiNumber: 'F1' });
    expect(store.variants[0]).toMatchObject({ hsnCode: '040900', gstRatePercent: 18 });
  });

  it.each([
    ['405', false],
    ['0405', true],
    ['21069099', true]
  ])('takes an HSN code only with an even number of digits: %s (N6-5)', async (hsnCode, accepted) => {
    const store = seededStore();
    const { service } = makeImportFastify(store);

    const result = await service.adminImportProductsCsv({
      csv: `name,slug,description,categoryslug,hsncode\nHoney,honey,Old text,pantry,${hsnCode}`
    });

    expect(result).toMatchObject({ updatedCount: accepted ? 1 : 0, failedCount: accepted ? 0 : 1 });
    expect(store.variants[0]!.hsnCode).toBe(accepted ? hsnCode : '0409');
    if (!accepted) {
      expect(result.errors).toEqual([
        {
          line: 2,
          message: 'HSN 405 has an odd number of digits; Excel removes a leading 0. Format the column as text.'
        }
      ]);
    }
  });

  it('keeps a GST rate that is stored only on the variant when the file gives just an HSN code', async () => {
    const store = seededStore();
    store.products[0]!.attributes = null;
    const { service } = makeImportFastify(store);

    await service.adminImportProductsCsv({
      csv: 'name,slug,description,categoryslug,hsncode\nHoney,honey,Old text,pantry,040900'
    });

    expect(store.variants[0]).toMatchObject({ hsnCode: '040900', gstRatePercent: 18 });
  });

  it('still writes the values the file does give, including an explicit 0 and false', async () => {
    const store = seededStore();
    const { service } = makeImportFastify(store);

    await service.adminImportProductsCsv({
      csv: [
        'name,slug,description,categoryslug,tags,isfeatured,islocaldeliveryonly,sku,price,quantity,lowstockthreshold,gstrate',
        'Honey,honey,Old text,pantry,b|c,false,FALSE,SKU-1,5000,0,3,5'
      ].join('\n')
    });

    expect(store.products[0]).toMatchObject({
      tags: ['b', 'c'],
      isFeatured: false,
      isLocalDeliveryOnly: false,
      attributes: { hsnCode: '0409', gstRate: 5, fssaiNumber: 'F1' }
    });
    expect(store.inventory[0]).toMatchObject({ quantity: 0, lowStockThreshold: 3 });
    expect(store.ledger).toEqual([expect.objectContaining({ type: 'IMPORT', delta: -40, quantityAfter: 0 })]);
  });

  it('gives a new product and variant the defaults for missing columns', async () => {
    const store = seededStore();
    const { service } = makeImportFastify(store);

    await service.adminImportProductsCsv({
      csv: 'name,slug,description,categoryslug,sku,price\nJam,jam,Plum jam,pantry,SKU-2,3000'
    });

    expect(store.products[1]).toMatchObject({ tags: [], isFeatured: false, isLocalDeliveryOnly: false });
    expect(store.variants[1]).toMatchObject({ name: 'Jam', price: 3000, gstRatePercent: 5 });
    expect(store.inventory[1]).toMatchObject({ quantity: 0, lowStockThreshold: 5 });
  });
});

describe('CSV import cell parsing and row atomicity (ORD-6)', () => {
  it.each([['18%'], ['eighteen']])('refuses the line when the GST rate is "%s", not a number (JADM-8)', async (rate) => {
    const store = seededStore();
    const { service } = makeImportFastify(store);

    const result = await service.adminImportProductsCsv({
      csv: `name,slug,description,categoryslug,gstrate\nJam,jam,Plum jam,pantry,${rate}`
    });

    expect(result.errors).toEqual([{ line: 2, message: `Invalid gstrate: ${rate}. Use a number such as 18` }]);
    expect(store).toEqual(seededStore());
  });

  it('stores no compare price when the file says 0 (JADM-8)', async () => {
    const store = seededStore();
    const { service } = makeImportFastify(store);

    await service.adminImportProductsCsv({
      csv: 'name,slug,description,categoryslug,sku,price,compareatprice\nJam,jam,Plum jam,pantry,SKU-2,3000,0'
    });

    expect(store.variants[1]).toMatchObject({ sku: 'SKU-2', compareAtPrice: null });
  });

  it('refuses a price above the compare price that stays stored, and still imports other changes (PX-3)', async () => {
    const store = seededStore();
    store.variants[0]!.compareAtPrice = 6000;
    const { service } = makeImportFastify(store);
    const header = 'name,slug,description,categoryslug,sku,price,compareatprice,weight';

    const refused = await service.adminImportProductsCsv({
      csv: `${header}\nHoney,honey,Old text,pantry,SKU-1,6500,,`
    });
    expect(refused.errors).toEqual([{ line: 2, message: 'Compare-at price must be greater than the price' }]);
    expect(store.variants[0]).toMatchObject({ price: 5000, compareAtPrice: 6000 });

    const cleared = await service.adminImportProductsCsv({
      csv: `${header}\nHoney,honey,Old text,pantry,SKU-1,6500,0,`
    });
    expect(cleared.errors).toEqual([]);
    expect(store.variants[0]).toMatchObject({ price: 6500, compareAtPrice: null });

    // A pair stored wrongly by an earlier import does not block a line that changes no price.
    store.variants[0]!.compareAtPrice = 6000;
    const weightOnly = await service.adminImportProductsCsv({
      csv: `${header}\nHoney,honey,Old text,pantry,SKU-1,,,750`
    });
    expect(weightOnly.errors).toEqual([]);
    expect(store.variants[0]).toMatchObject({ weight: 750 });
  });

  it('reads quoted commas, doubled quotes and quoted line breaks as one row', async () => {
    const store = seededStore();
    const { service } = makeImportFastify(store);

    const result = await service.adminImportProductsCsv({
      csv: '\uFEFFname,slug,description,categoryslug,sku,price\r\n"Jam ""Best""",jam,"Sweet, sour\r\nand red",pantry,SKU-2,3000\r\n'
    });

    expect(result).toMatchObject({ createdCount: 1, failedCount: 0, errors: [] });
    expect(store.products[1]).toMatchObject({ name: 'Jam "Best"', slug: 'jam', description: 'Sweet, sour\nand red' });
    expect(store.variants[1]).toMatchObject({ sku: 'SKU-2', price: 3000 });
  });

  it('refuses the file before writing anything when a quote is never closed', async () => {
    const store = seededStore();
    const { service } = makeImportFastify(store);

    await expect(
      service.adminImportProductsCsv({
        csv: 'name,slug,description,categoryslug\nJam,jam,Plum,pantry\nTea,tea,"Green,pantry\nRice,rice,White,pantry'
      })
    ).rejects.toMatchObject({ statusCode: 400 });
    expect(store).toEqual(seededStore());
  });

  it.each([
    ['a bad price', 'Jam,jam,Plum jam,pantry,SKU-2,abc,5'],
    ['a blank price on a new SKU', 'Jam,jam,Plum jam,pantry,SKU-2,,5'],
    ['a bad quantity', 'Jam,jam,Plum jam,pantry,SKU-2,3000,"1,200"'],
    ['a SKU of another product', 'Jam,jam,Plum jam,pantry,SKU-1,3000,5']
  ])('leaves no half-created product behind for a row with %s', async (_label, row) => {
    const store = seededStore();
    const { service } = makeImportFastify(store);

    const result = await service.adminImportProductsCsv({
      csv: `name,slug,description,categoryslug,sku,price,quantity\n${row}`
    });

    expect(result).toMatchObject({ createdCount: 0, updatedCount: 0, failedCount: 1 });
    expect(result.errors[0]?.message).toMatch(/SKU/i);
    expect(store).toEqual(seededStore());
  });
});

describe('CSV import with the same SKU on two lines (STK2-7)', () => {
  it('imports the first line and reports the repeat, changing nothing for it', async () => {
    const store = seededStore();
    const { service } = makeImportFastify(store);

    const result = await service.adminImportProductsCsv({
      csv: [
        'name,slug,description,categoryslug,sku,price,quantity',
        'Honey,honey,Old text,pantry,SKU-1,6000,5',
        'Honey 2,honey,Other text,pantry,SKU-1,7000,12'
      ].join('\n')
    });

    expect(result).toMatchObject({
      updatedCount: 1,
      failedCount: 1,
      errors: [{ line: 3, message: 'SKU SKU-1 appears more than once in this file. Only its first line was used.' }]
    });
    expect(store.products[0]).toMatchObject({ name: 'Honey', description: 'Old text' });
    expect(store.variants[0]).toMatchObject({ price: 6000 });
    expect(store.inventory[0]).toMatchObject({ quantity: 5 });
  });
});
