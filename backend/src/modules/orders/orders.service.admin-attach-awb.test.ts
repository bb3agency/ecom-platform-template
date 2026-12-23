import { OrderStatus } from '@prisma/client';
import type { FastifyInstance } from 'fastify';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ERROR_CODES } from '@common/errors/error-codes';
import { OrdersService } from './orders.service';

const findShipmentByAwb = vi.fn();
vi.mock('@modules/shipping/shipping-provider', async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return {
    ...actual,
    createShippingAdapterForProvider: () => ({ findShipmentByAwb })
  };
});

/**
 * Recovery path for a parcel booked outside the app — the merchant cloned the order in
 * the courier dashboard after our reference was cancelled, shipped it from there, and the
 * order here would otherwise stay "not booked" with the customer never getting tracking.
 */
describe('OrdersService adminAttachAwb', () => {
  /** `lockedShipment`, `lockedStatus`: the order as it is once its row lock is held. */
  function buildHarness(order: Record<string, unknown> | null, lockedShipment: unknown = order?.shipment ?? null, lockedStatus = order?.status) {
    const tx = {
      $queryRaw: vi.fn().mockResolvedValue([]),
      $executeRaw: vi.fn().mockResolvedValue(1),
      shipment: {
        findMany: vi.fn().mockResolvedValue([]),
        upsert: vi.fn().mockResolvedValue(undefined)
      },
      order: {
        findUniqueOrThrow: vi.fn().mockResolvedValue({ status: lockedStatus, payment: null, shipment: lockedShipment }),
        update: vi.fn().mockResolvedValue(undefined)
      },
      orderStatusHistory: { create: vi.fn().mockResolvedValue(undefined) }
    };
    const fastify = {
      log: { error: vi.fn() },
      prisma: {
        order: { findUnique: vi.fn().mockResolvedValue(order) },
        $transaction: vi.fn(async (fn: (arg: typeof tx) => Promise<unknown>) => fn(tx))
      }
    } as unknown as FastifyInstance;
    const service = new OrdersService(fastify);
    // The customer notification is exercised by its own tests; stub it so a messaging
    // failure cannot mask the attach behaviour under test.
    vi.spyOn(service, 'adminRetriggerNotification').mockResolvedValue({ queuedJobs: 1 } as never);
    return { tx, service };
  }

  beforeEach(() => {
    findShipmentByAwb.mockReset();
    // Default: the courier does not recognise the AWB, so nothing extra is stored.
    findShipmentByAwb.mockResolvedValue({ state: 'not_found', providerPayload: {} });
  });

  const baseOrder = {
    id: 'order_1',
    orderNumber: 'ORD-2026-00001',
    status: OrderStatus.SHIPPED,
    selectedShippingProvider: 'SHIPROCKET',
    shipment: null
  };

  it('attaches the AWB, books the shipment and records who did it', async () => {
    const { tx, service } = buildHarness({ ...baseOrder });

    const result = await service.adminAttachAwb('order_1', { awbNumber: ' 1234567890 ' });

    expect(result.attached).toBe(true);
    expect(result.awbNumber).toBe('1234567890');
    expect(tx.shipment.upsert).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { orderId: 'order_1' },
        create: expect.objectContaining({ awbNumber: '1234567890', status: 'BOOKED' })
      })
    );
    // A recorded booking failure is history once a real AWB is attached.
    expect(tx.order.update).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ shipmentBookingError: null })
      })
    );
    expect(tx.orderStatusHistory.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ triggeredBy: 'ADMIN' })
      })
    );
  });


  // Label generation and pickup scheduling are keyed by Shiprocket's own shipment id, not
  // the AWB. Resolving it at attach time is what makes those two actions work on a parcel
  // booked in the courier dashboard; without it both fail with "no Shiprocket shipment ID".
  it("stores Shiprocket's shipment id resolved from the AWB", async () => {
    findShipmentByAwb.mockResolvedValue({
      state: 'found',
      awbNumber: '7D137089279',
      shiprocketShipmentId: 'SR-SHIP-99',
      shiprocketOrderId: 'SR-ORD-99',
      providerPayload: {}
    });
    const { tx, service } = buildHarness({ ...baseOrder });

    await service.adminAttachAwb('order_1', { awbNumber: '7D137089279' });

    expect(tx.shipment.upsert).toHaveBeenCalledWith(
      expect.objectContaining({
        create: expect.objectContaining({ shiprocketShipmentId: 'SR-SHIP-99' })
      })
    );
    // The order-level id is what a later cancel needs.
    expect(tx.order.update).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ shiprocketOrderId: 'SR-ORD-99' })
      })
    );
  });

  it('still attaches the AWB when the courier lookup fails', async () => {
    findShipmentByAwb.mockRejectedValue(new Error('Shiprocket unreachable'));
    const { tx, service } = buildHarness({ ...baseOrder });

    const result = await service.adminAttachAwb('order_1', { awbNumber: '7D137089279' });

    // The AWB and the customer's tracking matter more than the id, which label/pickup
    // resolve on demand later.
    expect(result.attached).toBe(true);
    expect(tx.shipment.upsert).toHaveBeenCalled();
  });

  it('refuses when the order already has an AWB, so a live booking is never overwritten', async () => {
    const { tx, service } = buildHarness({
      ...baseOrder,
      shipment: { awbNumber: 'EXISTING', provider: 'SHIPROCKET' }
    });

    await expect(service.adminAttachAwb('order_1', { awbNumber: 'NEW123' })).rejects.toMatchObject({
      statusCode: 409
    });
    expect(tx.shipment.upsert).not.toHaveBeenCalled();
  });

  it('refuses for a local delivery order, which never has a courier AWB', async () => {
    const { tx, service } = buildHarness({ ...baseOrder, selectedShippingProvider: 'LOCAL' });

    await expect(service.adminAttachAwb('order_1', { awbNumber: 'NEW123' })).rejects.toMatchObject({
      code: ERROR_CODES.VALIDATION_ERROR
    });
    expect(tx.shipment.upsert).not.toHaveBeenCalled();
  });

  it('refuses on a cancelled order', async () => {
    const { tx, service } = buildHarness({ ...baseOrder, status: OrderStatus.CANCELLED });

    await expect(service.adminAttachAwb('order_1', { awbNumber: 'NEW123' })).rejects.toMatchObject({
      statusCode: 422
    });
    expect(tx.shipment.upsert).not.toHaveBeenCalled();
  });

  it('404s for an unknown order', async () => {
    const { service } = buildHarness(null);
    await expect(service.adminAttachAwb('nope', { awbNumber: 'NEW123' })).rejects.toMatchObject({
      statusCode: 404
    });
  });

  it('replaces a booking the courier cancelled and keeps nothing of it', async () => {
    const { tx, service } = buildHarness({
      ...baseOrder,
      shipment: { awbNumber: 'AWB-DEAD', status: 'CANCELLED', provider: 'SHIPROCKET', labelUrl: 'https://old' }
    });

    await service.adminAttachAwb('order_1', { awbNumber: 'AWB-NEW' });

    expect(tx.shipment.upsert).toHaveBeenCalledWith(
      expect.objectContaining({
        update: expect.objectContaining({
          awbNumber: 'AWB-NEW',
          labelUrl: null,
          pickupScheduledDate: null,
          shiprocketShipmentId: null
        })
      })
    );
    // The dead booking's order id must not be used to cancel the new parcel.
    expect(tx.order.update).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ shiprocketOrderId: null }) })
    );
  });

  it.each([
    ['the courier of the parcel before it', 'SHIPROCKET', 'DELHIVERY', 'DELHIVERY'],
    ['the courier chosen at checkout when there was no parcel', 'DELHIVERY', null, 'DELHIVERY'],
    ['Shiprocket when neither is known', null, null, 'SHIPROCKET']
  ])('without a named courier takes %s (S7-5)', async (_name, selectedShippingProvider, before, expected) => {
    const { tx, service } = buildHarness({
      ...baseOrder,
      selectedShippingProvider,
      shipment: before && { awbNumber: 'AWB-DEAD', status: 'CANCELLED', provider: before }
    });
    await service.adminAttachAwb('order_1', { awbNumber: 'AWB-NEW' });
    expect(tx.shipment.upsert).toHaveBeenCalledWith(
      expect.objectContaining({ update: expect.objectContaining({ provider: expected }) })
    );
  });

  describe('while a courier booking may be running', () => {
    const intent = (ageMinutes: number) => ({
      status: 'PENDING',
      awbNumber: null,
      provider: 'SHIPROCKET',
      updatedAt: new Date(Date.now() - ageMinutes * 60_000)
    });
    const attach = async (seen: unknown, locked: unknown) => {
      const { tx, service } = buildHarness({ ...baseOrder, shipment: seen }, locked);
      const result = service.adminAttachAwb('order_1', { awbNumber: 'AWB-MANUAL' });
      return { tx, result };
    };

    it.each([
      ['already known', intent(1), intent(1)],
      ['started after the order was read', null, intent(0)]
    ])('refuses when the booking is %s', async (_label, seen, locked) => {
      const { tx, result } = await attach(seen, locked);
      await expect(result).rejects.toMatchObject({ statusCode: 409, code: ERROR_CODES.CONFLICT });
      expect(tx.shipment.upsert).not.toHaveBeenCalled();
    });

    it('refuses when the booking finished at the same moment', async () => {
      const { tx, result } = await attach(null, { status: 'BOOKED', awbNumber: 'AWB-JOB', updatedAt: new Date() });
      await expect(result).rejects.toThrow('already has AWB AWB-JOB');
      expect(tx.shipment.upsert).not.toHaveBeenCalled();
    });

    it('works at once after the courier refused the booking', async () => {
      const refused = {
        ...intent(1),
        webhookPayload: {
          bookingIntent: {
            clientReference: 'ORD-2026-00001',
            startedAt: new Date().toISOString(),
            sweepRequeues: 0,
            refusedAt: new Date().toISOString()
          }
        }
      };
      const { tx, result } = await attach(refused, refused);
      await expect(result).resolves.toMatchObject({ attached: true });
      expect(tx.order.findUniqueOrThrow).toHaveBeenCalledWith(
        expect.objectContaining({
          select: expect.objectContaining({ shipment: { select: expect.objectContaining({ webhookPayload: true }) } })
        })
      );
    });

    it('works again once no job can be behind the booking any more', async () => {
      const { result } = await attach(intent(16), intent(16));
      await expect(result).resolves.toMatchObject({ attached: true });
    });
  });

  it('does not ship an order that was cancelled at the same moment', async () => {
    const { tx, service } = buildHarness({ ...baseOrder, status: OrderStatus.CONFIRMED }, null, OrderStatus.CANCELLED);

    await expect(service.adminAttachAwb('order_1', { awbNumber: 'AWB-NEW' })).rejects.toMatchObject({
      code: ERROR_CODES.INVALID_STATUS_TRANSITION
    });
    expect(tx.orderStatusHistory.create).not.toHaveBeenCalled();
  });
});

describe('OrdersService courier cancellation job', () => {
  function enqueueFor(shipment: { awbNumber: string | null; status: string }) {
    const create = vi.fn().mockResolvedValue(undefined);
    const service = new OrdersService({ log: { error: vi.fn() }, prisma: {} } as unknown as FastifyInstance);
    const queue = (
      service as unknown as {
        queueShipmentCancellation: (tx: unknown, orderId: string, shipment: unknown) => Promise<void>;
      }
    ).queueShipmentCancellation({ outboxMessage: { create } }, 'order_1', shipment);
    return queue.then(() => create);
  }

  it('carries no fixed job id, so an earlier job with the same id cannot swallow it', async () => {
    const create = await enqueueFor({ awbNumber: 'AWB-1', status: 'BOOKED' });
    expect(create).toHaveBeenCalledExactlyOnceWith({
      data: { queueName: 'shipping', jobName: 'cancel-shipment', payload: { orderId: 'order_1', awbNumber: 'AWB-1' } }
    });
  });

  it.each(['CANCELLED', 'DELIVERED', 'RTO_INITIATED', 'RTO_DELIVERED'])(
    'is not sent for a parcel that is %s',
    async (status) => {
      expect(await enqueueFor({ awbNumber: 'AWB-1', status })).not.toHaveBeenCalled();
    }
  );
});
