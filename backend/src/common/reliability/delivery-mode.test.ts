import { describe, expect, it, vi } from 'vitest';
import {
  isDeliveryEnabled,
  orderHasDelivery,
  readDeliveryMode,
  writeDeliveryMode,
  type DeliveryModeRow
} from './delivery-mode';

function fakeDb(initial: DeliveryModeRow | null = null) {
  let row = initial;
  const findUnique = vi.fn(async () => row);
  const upsert = vi.fn(async (args: { update: DeliveryModeRow }) => {
    row = args.update;
  });
  return { prisma: { deliveryModeState: { findUnique, upsert } }, findUnique };
}

const OFF: DeliveryModeRow = {
  deliveryEnabled: false,
  reason: 'pickup only for now',
  setByOpsUserId: 'ops_1',
  setAt: new Date('2026-12-22T10:00:00.000Z')
};

describe('delivery mode state', () => {
  it('treats a missing row as enabled', async () => {
    const { prisma } = fakeDb();
    expect(await readDeliveryMode(prisma)).toEqual({
      deliveryEnabled: true,
      reason: null,
      setByOpsUserId: null,
      setAt: null
    });
    expect(await isDeliveryEnabled(prisma)).toBe(true);
  });

  it('treats an unreadable state as enabled, logs it, and tries again on the next call', async () => {
    const { prisma, findUnique } = fakeDb(OFF);
    findUnique.mockRejectedValueOnce(new Error('db down'));
    const logger = { error: vi.fn() };

    expect(await isDeliveryEnabled(prisma, logger)).toBe(true);
    expect(logger.error).toHaveBeenCalledTimes(1);
    // The guess is not remembered: the very next read sees the real value.
    expect(await isDeliveryEnabled(prisma, logger)).toBe(false);
  });

  it('does not hide an unreadable state from the ops console', async () => {
    const { prisma, findUnique } = fakeDb();
    findUnique.mockRejectedValueOnce(new Error('db down'));
    await expect(readDeliveryMode(prisma)).rejects.toThrow('db down');
  });

  it('memoises display reads but always re-reads for a checkout', async () => {
    const { prisma, findUnique } = fakeDb();
    await isDeliveryEnabled(prisma);
    findUnique.mockResolvedValue(OFF);

    expect(await isDeliveryEnabled(prisma)).toBe(true);
    expect(await isDeliveryEnabled(prisma, undefined, { fresh: true })).toBe(false);
  });

  it('takes effect in this process as soon as it is written', async () => {
    const { prisma } = fakeDb();
    expect(await isDeliveryEnabled(prisma)).toBe(true);
    await writeDeliveryMode(prisma, OFF);
    expect(await isDeliveryEnabled(prisma)).toBe(false);
  });

  it('only an explicit false switches delivery off for an order', () => {
    expect(orderHasDelivery({ deliveryEnabled: false })).toBe(false);
    expect(orderHasDelivery({ deliveryEnabled: true })).toBe(true);
    expect(orderHasDelivery({})).toBe(true);
  });
});
