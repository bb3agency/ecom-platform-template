import { Prisma } from '@prisma/client';
import { describe, expect, it, vi } from 'vitest';
import { restockOnFullRefund } from './restock-on-full-refund';

/** Stock and ledger behave like the tables, so "exactly once" is checked on the quantity. */
function makeTx(order: Record<string, unknown>, options: { deducted?: boolean } = {}) {
  const ledger = new Set<string>();
  const stock = { quantity: 10 };
  const tx = {
    order: {
      findUnique: vi.fn().mockResolvedValue({
        id: 'order_1',
        paymentMode: 'PREPAID',
        deliveryEnabled: true,
        items: [{ variantId: 'v1', quantity: 3 }],
        shipment: null,
        ...order
      })
    },
    orderStatusHistory: {
      findFirst: vi.fn(async ({ where }: { where: { triggeredBy?: string } }) =>
        where.triggeredBy === 'PREPAID_CONFIRMED' && options.deducted === false ? null : { id: 'h1' }
      ),
      create: vi.fn()
    },
    inventory: {
      updateMany: vi.fn(async ({ data }: { data: { quantity: { increment: number } } }) => {
        stock.quantity += data.quantity.increment;
        return { count: 1 };
      }),
      findUnique: vi.fn(async () => ({ quantity: stock.quantity, lowStockThreshold: 0, lowStockAlerted: false }))
    },
    inventoryAdjustment: {
      findUnique: async ({ where }: { where: { idempotencyKey: string } }) => (ledger.has(where.idempotencyKey) ? { id: 'adj' } : null),
      create: vi.fn(async ({ data }: { data: { idempotencyKey: string } }) => {
        if (ledger.has(data.idempotencyKey)) {
          throw new Prisma.PrismaClientKnownRequestError('Unique constraint failed', { code: 'P2002', clientVersion: 'test' });
        }
        ledger.add(data.idempotencyKey);
        return { id: 'adj' };
      })
    }
  };
  const run = (priorStatus: 'CONFIRMED' | 'PROCESSING' | 'DELIVERED' | 'CANCELLED') =>
    restockOnFullRefund(tx as never, { orderId: 'order_1', priorStatus, actor: { type: 'SYSTEM' }, reason: 'r' });
  return { tx, stock, ledger, run };
}

describe('restockOnFullRefund', () => {
  it.each(['CONFIRMED', 'PROCESSING'] as const)('restocks a %s order under the key a cancel uses', async (status) => {
    const { stock, ledger, run, tx } = makeTx({});
    await run(status);
    expect(stock.quantity).toBe(13);
    expect([...ledger]).toEqual(['cancel:order_1:v1']);
    expect(tx.orderStatusHistory.create).not.toHaveBeenCalled();
  });

  it.each(['PENDING', 'BOOKED', 'CANCELLED'])('restocks when the shipment is only %s', async (status) => {
    const { stock, run } = makeTx({ shipment: { status } });
    await run('CONFIRMED');
    expect(stock.quantity).toBe(13);
  });

  it.each([
    ['was placed without delivery', { deliveryEnabled: false }],
    ['is already with the courier', { shipment: { status: 'PICKED_UP' } }]
  ])('leaves the stock alone and tells the merchant when the order %s', async (_label, order) => {
    const { stock, run, tx } = makeTx(order);
    await run('CONFIRMED');
    expect(stock.quantity).toBe(10);
    expect(tx.orderStatusHistory.create).toHaveBeenCalledWith({
      data: expect.objectContaining({ note: expect.stringMatching(/^Stock not returned/) })
    });
  });

  it('says nothing about stock that was never taken', async () => {
    const { stock, run, tx } = makeTx({ deliveryEnabled: false }, { deducted: false });
    await run('CONFIRMED');
    expect(stock.quantity).toBe(10);
    expect(tx.orderStatusHistory.create).not.toHaveBeenCalled();
  });

  it.each(['DELIVERED', 'CANCELLED'] as const)('does nothing for a %s order', async (status) => {
    const { stock, run, tx } = makeTx({});
    await run(status);
    expect(stock.quantity).toBe(10);
    expect(tx.order.findUnique).not.toHaveBeenCalled();
  });
});
