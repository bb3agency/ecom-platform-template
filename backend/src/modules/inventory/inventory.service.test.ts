import { Prisma, StockActorType, StockMovementType } from '@prisma/client';
import { describe, expect, it, vi } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { InventoryService } from './inventory.service';

type InventoryRow = {
  id: string;
  variantId: string;
  quantity: number;
  lowStockThreshold: number;
  lowStockAlerted: boolean;
  updatedAt: Date;
};

type LedgerRow = {
  variantId: string;
  type: StockMovementType;
  delta: number;
  quantityBefore: number | null;
  quantityAfter: number;
  reason: string | null;
  actorType: StockActorType;
  adminUserId: string | null;
  actorLabel: string | null;
  batchId: string | null;
  idempotencyKey: string;
  createdAt: Date;
};

function makeRow(overrides: Partial<InventoryRow> & { variantId: string }): InventoryRow {
  return {
    id: `inv_${overrides.variantId}`,
    quantity: 10,
    lowStockThreshold: 5,
    lowStockAlerted: false,
    updatedAt: new Date('2026-12-01T00:00:00.000Z'),
    ...overrides
  };
}

/**
 * In-memory Prisma stand-in: real delegate semantics (guarded updateMany, unique
 * idempotency key, callback `$transaction`) without `vi.mock` on a cross-module path,
 * per CLAUDE.md §7. The same object is handed to callbacks as the transaction client,
 * so the service and the stock helper exercise their real code paths.
 */
function createFakePrisma(options: {
  rows: InventoryRow[];
  ledger?: LedgerRow[];
  /** Simulate another writer committing between the service's read and its CAS. */
  concurrentChange?: boolean;
  /** Pre-seed an idempotency key so the ledger insert collides. */
  usedKeys?: string[];
}) {
  const rows = options.rows;
  const ledger: LedgerRow[] = options.ledger ?? [];
  const usedKeys = new Set(options.usedKeys ?? []);
  let transactions = 0;

  const matches = (row: InventoryRow, where: Record<string, unknown>): boolean => {
    for (const [key, expected] of Object.entries(where)) {
      if (key === 'variantId') {
        if (typeof expected === 'object' && expected !== null && 'in' in expected) {
          if (!(expected as { in: string[] }).in.includes(row.variantId)) return false;
          continue;
        }
        if (row.variantId !== expected) return false;
        continue;
      }
      if (key === 'updatedAt') {
        if (row.updatedAt.getTime() !== (expected as Date).getTime()) return false;
        continue;
      }
      if (key === 'quantity' && typeof expected === 'object' && expected !== null && 'gte' in expected) {
        if (row.quantity < (expected as { gte: number }).gte) return false;
        continue;
      }
      if (key === 'lowStockAlerted') {
        if (row.lowStockAlerted !== expected) return false;
        continue;
      }
    }
    return true;
  };

  const client = {
    user: {
      findUnique: vi.fn(async () => ({ email: 'ops@example.test', firstName: 'Ops', lastName: 'Admin' }))
    },
    cartReservation: {
      groupBy: vi.fn(async () => [] as Array<{ variantId: string; _sum: { quantity: number | null } }>)
    },
    inventory: {
      // Copy, like Prisma: the caller must not observe later in-place mutations.
      findUnique: vi.fn(async ({ where }: { where: { variantId: string } }) => {
        const row = rows.find((candidate) => candidate.variantId === where.variantId);
        return row ? { ...row } : null;
      }),
      findMany: vi.fn(async (args: { where?: Record<string, unknown>; cursor?: { id: string }; skip?: number } = {}) => {
        let candidates = [...rows].sort((left, right) => left.id.localeCompare(right.id));
        if (args.cursor) {
          const index = candidates.findIndex((row) => row.id === args.cursor?.id);
          candidates = candidates.slice(index + (args.skip ?? 0));
        }
        if (args.where) {
          candidates = candidates.filter((row) => matches(row, args.where as Record<string, unknown>));
        }
        return candidates.map((row) => ({ ...row }));
      }),
      count: vi.fn(async () => rows.length),
      create: vi.fn(async ({ data }: { data: Partial<InventoryRow> & { variantId: string } }) => {
        const created = makeRow({ ...data, variantId: data.variantId });
        rows.push(created);
        return { ...created };
      }),
      updateMany: vi.fn(
        async ({ where, data }: { where: Record<string, unknown>; data: Record<string, unknown> }) => {
          const targets = rows.filter((row) => matches(row, where));
          for (const row of targets) {
            if (typeof data.quantity === 'object' && data.quantity !== null) {
              const change = data.quantity as { increment?: number; decrement?: number };
              row.quantity += (change.increment ?? 0) - (change.decrement ?? 0);
            } else if (typeof data.quantity === 'number') {
              row.quantity = data.quantity;
            }
            if (typeof data.lowStockThreshold === 'number') {
              row.lowStockThreshold = data.lowStockThreshold;
            }
            if (typeof data.lowStockAlerted === 'boolean') {
              row.lowStockAlerted = data.lowStockAlerted;
            }
            row.updatedAt = new Date(row.updatedAt.getTime() + 1000);
          }
          return { count: targets.length };
        }
      )
    },
    inventoryAdjustment: {
      findUnique: async ({ where }: { where: { idempotencyKey: string } }) => (usedKeys.has(where.idempotencyKey) ? { id: 'adj' } : null),
      create: vi.fn(async ({ data }: { data: LedgerRow }) => {
        if (usedKeys.has(data.idempotencyKey)) {
          throw new Prisma.PrismaClientKnownRequestError('Unique constraint failed', {
            code: 'P2002',
            clientVersion: '6.0.0'
          });
        }
        usedKeys.add(data.idempotencyKey);
        const row = { ...data, createdAt: new Date() };
        ledger.push(row);
        return row;
      }),
      findMany: vi.fn(async () => ledger),
      count: vi.fn(async () => ledger.length)
    },
    $transaction: vi.fn(async (arg: unknown) => {
      transactions += 1;
      if (typeof arg === 'function') {
        if (options.concurrentChange) {
          for (const row of rows) {
            row.updatedAt = new Date(row.updatedAt.getTime() + 5000);
          }
        }
        return (arg as (tx: unknown) => Promise<unknown>)(client);
      }
      return Promise.all(arg as Promise<unknown>[]);
    })
  };

  return { client, rows, ledger, transactionCount: () => transactions };
}

function makeFastify(prisma: unknown): FastifyInstance {
  return {
    prisma,
    redis: {
      scan: vi.fn().mockResolvedValue(['0', []]),
      del: vi.fn().mockResolvedValue(0)
    },
    log: { error: vi.fn(), warn: vi.fn(), info: vi.fn() }
  } as unknown as FastifyInstance;
}

function withVariant<T extends InventoryRow>(row: T) {
  return {
    ...row,
    variant: {
      id: row.variantId,
      name: 'Variant',
      sku: `SKU-${row.variantId}`,
      product: { id: 'prod_1', name: 'Product', slug: 'product' }
    }
  };
}

describe('InventoryService.updateInventory', () => {
  it('writes the quantity and its ledger row in ONE transaction, attributed to the admin', async () => {
    const fake = createFakePrisma({ rows: [makeRow({ variantId: 'variant_1', quantity: 2, lowStockThreshold: 5, lowStockAlerted: true })] });
    fake.client.inventory.findUnique = vi.fn(async ({ where }: { where: { variantId: string } }) => {
      const row = fake.rows.find((candidate) => candidate.variantId === where.variantId);
      return row ? withVariant({ ...row }) : null;
    }) as never;

    const service = new InventoryService(makeFastify(fake.client));
    const result = await service.updateInventory(
      'variant_1',
      { quantity: 10, reason: 'Stock count correction' },
      { adminUserId: 'admin_1' }
    );

    expect(fake.transactionCount()).toBe(1);
    expect(fake.rows[0]!.quantity).toBe(10);
    // The audit row exists, inside the same transaction as the quantity change.
    expect(fake.ledger).toHaveLength(1);
    expect(fake.ledger[0]).toMatchObject({
      variantId: 'variant_1',
      type: StockMovementType.MANUAL_ADJUST,
      delta: 8,
      quantityBefore: 2,
      quantityAfter: 10,
      reason: 'Stock count correction',
      actorType: StockActorType.ADMIN,
      adminUserId: 'admin_1',
      actorLabel: 'ops@example.test'
    });
    expect(result.quantity).toBe(10);
    // A restock above threshold re-arms low-stock alerting.
    expect(fake.rows[0]!.lowStockAlerted).toBe(false);
  });

  it('falls back to a default reason when the operator supplies none', async () => {
    const fake = createFakePrisma({ rows: [makeRow({ variantId: 'variant_1', quantity: 4 })] });
    fake.client.inventory.findUnique = vi.fn(async ({ where }: { where: { variantId: string } }) => {
      const row = fake.rows.find((candidate) => candidate.variantId === where.variantId);
      return row ? withVariant({ ...row }) : null;
    }) as never;

    const service = new InventoryService(makeFastify(fake.client));
    await service.updateInventory('variant_1', { quantity: 6 }, { adminUserId: 'admin_1' });

    expect(fake.ledger[0]!.reason).toBe('Manual stock adjustment (admin)');
  });

  it('returns 409 when the row changed concurrently, and writes nothing', async () => {
    const fake = createFakePrisma({
      rows: [makeRow({ variantId: 'variant_1', quantity: 10 })],
      concurrentChange: true
    });

    const service = new InventoryService(makeFastify(fake.client));
    await expect(
      service.updateInventory('variant_1', { quantity: 99 }, { adminUserId: 'admin_1' })
    ).rejects.toMatchObject({ statusCode: 409 });

    expect(fake.ledger).toHaveLength(0);
    expect(fake.rows[0]!.quantity).toBe(10);
  });

  it('returns 409 and writes nothing when stock moved since the operator loaded the row (ORD-2)', async () => {
    // Loaded as 10; two units have been sold since.
    const { client, rows, ledger } = createFakePrisma({ rows: [makeRow({ variantId: 'v1', quantity: 8 })] });

    await expect(
      new InventoryService(makeFastify(client)).updateInventory('v1', { quantity: 15, expectedQuantity: 10 })
    ).rejects.toMatchObject({ statusCode: 409, code: 'CONFLICT' });
    expect(rows[0]?.quantity).toBe(8);
    expect(ledger).toEqual([]);
  });

  it('applies the edit when expectedQuantity still matches (ORD-2)', async () => {
    const { client, rows } = createFakePrisma({ rows: [makeRow({ variantId: 'v1', quantity: 8 })] });
    client.inventory.findUnique.mockImplementation(async () => withVariant({ ...rows[0]! }));

    await new InventoryService(makeFastify(client)).updateInventory('v1', { quantity: 15, expectedQuantity: 8 });
    expect(rows[0]?.quantity).toBe(15);
  });

  it('treats a duplicate idempotency key as a no-op instead of double-applying', async () => {
    const fake = createFakePrisma({
      rows: [makeRow({ variantId: 'variant_1', quantity: 10 })],
      usedKeys: [`adjust:${new Date('2026-12-01T00:00:00.000Z').getTime()}-15:variant_1`]
    });
    fake.client.inventory.findUnique = vi.fn(async ({ where }: { where: { variantId: string } }) => {
      const row = fake.rows.find((candidate) => candidate.variantId === where.variantId);
      return row ? withVariant({ ...row }) : null;
    }) as never;

    const service = new InventoryService(makeFastify(fake.client));
    await service.updateInventory('variant_1', { quantity: 15 }, { adminUserId: 'admin_1' });

    // The helper reversed its own change: stock is untouched and no second ledger row exists.
    expect(fake.rows[0]!.quantity).toBe(10);
    expect(fake.ledger).toHaveLength(0);
  });

  it('reports the real reserved figure, not a hardcoded zero', async () => {
    const fake = createFakePrisma({ rows: [makeRow({ variantId: 'variant_1', quantity: 10 })] });
    fake.client.inventory.findUnique = vi.fn(async ({ where }: { where: { variantId: string } }) => {
      const row = fake.rows.find((candidate) => candidate.variantId === where.variantId);
      return row ? withVariant({ ...row }) : null;
    }) as never;
    fake.client.cartReservation.groupBy = vi.fn(async () => [
      { variantId: 'variant_1', _sum: { quantity: 7 } }
    ]) as never;

    const service = new InventoryService(makeFastify(fake.client));
    const result = await service.updateInventory('variant_1', { quantity: 10 }, { adminUserId: 'admin_1' });

    expect(result.reservedQuantity).toBe(7);
    expect(result.availableQuantity).toBe(3);
  });

  it('throws 404 when the variant has no inventory row', async () => {
    const fake = createFakePrisma({ rows: [] });
    const service = new InventoryService(makeFastify(fake.client));
    await expect(service.updateInventory('missing', { quantity: 1 })).rejects.toMatchObject({ statusCode: 404 });
  });
});

describe('InventoryService.adminBulkUpdateInventory', () => {
  it('writes one ledger row per item, all sharing the run batchId', async () => {
    const fake = createFakePrisma({
      rows: [
        makeRow({ variantId: 'variant_1', quantity: 10 }),
        makeRow({ variantId: 'variant_2', quantity: 4 })
      ]
    });

    const service = new InventoryService(makeFastify(fake.client));
    const result = await service.adminBulkUpdateInventory(
      {
        updates: [
          { variantId: 'variant_1', quantity: 25 },
          { variantId: 'variant_2', quantity: 1 }
        ]
      },
      { adminUserId: 'admin_1' }
    );

    expect(result.updated).toBe(2);
    expect(result.failed).toEqual([]);
    expect(result.batchId).toMatch(/^[0-9a-f-]{36}$/);
    expect(fake.ledger).toHaveLength(2);
    expect(new Set(fake.ledger.map((row) => row.batchId))).toEqual(new Set([result.batchId]));
    expect(fake.ledger.map((row) => row.type)).toEqual([
      StockMovementType.BULK_ADJUST,
      StockMovementType.BULK_ADJUST
    ]);
    expect(fake.ledger.map((row) => row.idempotencyKey)).toEqual([
      `bulk:${result.batchId}:variant_1`,
      `bulk:${result.batchId}:variant_2`
    ]);
    expect(fake.rows.find((row) => row.variantId === 'variant_1')!.quantity).toBe(25);
    expect(fake.rows.find((row) => row.variantId === 'variant_2')!.quantity).toBe(1);
  });

  it('reports unknown variantIds in failed[] without aborting the run', async () => {
    const fake = createFakePrisma({ rows: [makeRow({ variantId: 'variant_1', quantity: 10 })] });

    const service = new InventoryService(makeFastify(fake.client));
    const result = await service.adminBulkUpdateInventory(
      {
        updates: [
          { variantId: 'variant_1', quantity: 50 },
          { variantId: 'variant_missing', quantity: 10 }
        ]
      },
      { adminUserId: 'admin_1' }
    );

    expect(result.updated).toBe(1);
    expect(result.failed).toEqual(['variant_missing']);
    expect(fake.ledger).toHaveLength(1);
  });

  it('rolls the whole batch back with 409 when any item changed concurrently', async () => {
    const fake = createFakePrisma({
      rows: [
        makeRow({ variantId: 'variant_1', quantity: 10 }),
        makeRow({ variantId: 'variant_2', quantity: 10 })
      ],
      concurrentChange: true
    });

    const service = new InventoryService(makeFastify(fake.client));
    await expect(
      service.adminBulkUpdateInventory(
        { updates: [{ variantId: 'variant_1', quantity: 1 }, { variantId: 'variant_2', quantity: 2 }] },
        { adminUserId: 'admin_1' }
      )
    ).rejects.toMatchObject({ statusCode: 409 });

    expect(fake.ledger).toHaveLength(0);
  });

  it('returns early for empty updates and still reports a batchId', async () => {
    const fake = createFakePrisma({ rows: [] });
    const service = new InventoryService(makeFastify(fake.client));
    const result = await service.adminBulkUpdateInventory({ updates: [] });

    expect(result.updated).toBe(0);
    expect(result.failed).toEqual([]);
    expect(result.batchId).toMatch(/^[0-9a-f-]{36}$/);
  });

  it('throws for more than 100 items', async () => {
    const fake = createFakePrisma({ rows: [] });
    const service = new InventoryService(makeFastify(fake.client));
    const updates = Array.from({ length: 101 }, (_, index) => ({ variantId: `v${index}`, quantity: index }));
    await expect(service.adminBulkUpdateInventory({ updates })).rejects.toMatchObject({ statusCode: 400 });
  });
});

describe('InventoryService low-stock and list filtering', () => {
  function seedCatalogue() {
    return createFakePrisma({
      rows: [
        makeRow({ variantId: 'variant_a', quantity: 0, lowStockThreshold: 5 }), // out
        makeRow({ variantId: 'variant_b', quantity: 3, lowStockThreshold: 5 }), // low
        makeRow({ variantId: 'variant_c', quantity: 50, lowStockThreshold: 5 }) // healthy
      ]
    });
  }

  function decorateVariants(fake: ReturnType<typeof createFakePrisma>) {
    const original = fake.client.inventory.findMany;
    fake.client.inventory.findMany = vi.fn(async (args: Record<string, unknown> = {}) => {
      const rows = (await (original as unknown as (a: unknown) => Promise<InventoryRow[]>)(args)) as InventoryRow[];
      return args.include ? rows.map((row) => withVariant(row)) : rows;
    }) as never;
  }

  it('paginates low stock and reports accurate metadata', async () => {
    const fake = seedCatalogue();
    decorateVariants(fake);

    const service = new InventoryService(makeFastify(fake.client));
    const firstPage = await service.listLowStock({ page: 1, limit: 1 });

    expect(firstPage.meta).toEqual({ page: 1, limit: 1, total: 2, totalPages: 2 });
    expect(firstPage.items).toHaveLength(1);
    expect(firstPage.items[0]!.variantId).toBe('variant_a');

    const secondPage = await service.listLowStock({ page: 2, limit: 1 });
    expect(secondPage.items.map((item) => item.variantId)).toEqual(['variant_b']);

    const emptyPage = await service.listLowStock({ page: 3, limit: 1 });
    expect(emptyPage.items).toEqual([]);
    expect(emptyPage.meta.total).toBe(2);
  });

  it('counts a fully reserved variant as out of stock', async () => {
    const fake = seedCatalogue();
    decorateVariants(fake);
    fake.client.cartReservation.groupBy = vi.fn(async () => [
      { variantId: 'variant_c', _sum: { quantity: 50 } }
    ]) as never;

    const service = new InventoryService(makeFastify(fake.client));
    const out = await service.listInventory({ stock: 'out' });

    expect(out.meta.total).toBe(2);
    expect(out.items.map((item) => item.variantId).sort()).toEqual(['variant_a', 'variant_c']);
  });

  it('filters the inventory list to low stock before paginating', async () => {
    const fake = seedCatalogue();
    decorateVariants(fake);

    const service = new InventoryService(makeFastify(fake.client));
    const low = await service.listInventory({ stock: 'low', page: 1, limit: 10 });

    expect(low.meta.total).toBe(1);
    expect(low.items.map((item) => item.variantId)).toEqual(['variant_b']);
  });

  it('leaves the unfiltered list untouched', async () => {
    const fake = seedCatalogue();
    decorateVariants(fake);

    const service = new InventoryService(makeFastify(fake.client));
    const all = await service.listInventory({ page: 1, limit: 10 });

    expect(all.meta.total).toBe(3);
    expect(all.items).toHaveLength(3);
  });
});

describe('InventoryService.adminGetInventoryHistory', () => {
  it('returns the ledger fields the admin UI needs', async () => {
    const fake = createFakePrisma({
      rows: [makeRow({ variantId: 'variant_1' })],
      ledger: [
        {
          variantId: 'variant_1',
          type: StockMovementType.BULK_ADJUST,
          delta: 10,
          quantityBefore: 50,
          quantityAfter: 60,
          reason: 'Bulk stock update (admin)',
          actorType: StockActorType.ADMIN,
          adminUserId: 'admin_1',
          actorLabel: 'ops@example.test',
          batchId: 'batch_1',
          idempotencyKey: 'bulk:batch_1:variant_1',
          createdAt: new Date('2026-01-15T10:00:00Z')
        }
      ]
    });

    const service = new InventoryService(makeFastify(fake.client));
    const result = await service.adminGetInventoryHistory('variant_1', { page: 1, limit: 20 });

    expect(result).toMatchObject({ variantId: 'variant_1', total: 1, page: 1, limit: 20 });
    expect(result.items[0]).toMatchObject({
      type: StockMovementType.BULK_ADJUST,
      delta: 10,
      quantityBefore: 50,
      quantityAfter: 60,
      adminUserId: 'admin_1',
      actorLabel: 'ops@example.test',
      batchId: 'batch_1'
    });
    expect(result.items[0]!.createdAt).toBe('2026-01-15T10:00:00.000Z');
  });

  it('throws NOT_FOUND when the variant does not exist', async () => {
    const fake = createFakePrisma({ rows: [] });
    const service = new InventoryService(makeFastify(fake.client));
    await expect(service.adminGetInventoryHistory('missing_variant', {})).rejects.toMatchObject({ statusCode: 404 });
  });
});
