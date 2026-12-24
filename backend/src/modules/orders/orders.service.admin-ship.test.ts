import { OrderStatus, PaymentStatus } from '@prisma/client';
import { describe, expect, it, vi } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { OrdersService } from './orders.service';

function buildOrder(overrides?: Partial<Record<string, unknown>>) {
  return {
    id: 'order_1',
    orderNumber: 'ORD-2026-00001',
    userId: 'user_1',
    status: OrderStatus.PROCESSING,
    shippingAddress: {
      fullName: 'Test User',
      phone: '9999999999',
      line1: 'Line 1',
      city: 'City',
      state: 'State',
      pincode: '560001'
    },
    subtotal: 10000,
    shippingCharge: 0,
    discountAmount: 0,
    total: 10000,
    notes: null,
    createdAt: new Date('2026-04-26T00:00:00.000Z'),
    updatedAt: new Date('2026-04-26T00:00:00.000Z'),
    items: [
      {
        id: 'order_item_1',
        variantId: 'variant_1',
        quantity: 1
      }
    ],
    statusHistory: [],
    payment: {
      id: 'payment_1',
      provider: 'RAZORPAY',
      providerOrderId: 'order_provider_1',
      providerPaymentId: 'pay_1',
      amount: 10000,
      status: PaymentStatus.CAPTURED,
      method: null
    },
    shipment: null,
    ...overrides
  };
}

describe('OrdersService admin ship enqueue', () => {
  it('enqueues create-shipment WITHOUT the removed merchant shipped-notification', async () => {
    const shippingAdd = vi.fn().mockResolvedValue(undefined);
    const notificationAdd = vi.fn().mockResolvedValue(undefined);
    const order = buildOrder();
    vi.stubEnv('NOTIFY_WHATSAPP_ENABLED', 'true');
    const fastify = {
      prisma: {
        storeSettings: {
          findUnique: vi.fn().mockResolvedValue({
            pickupPincode: '500001',
            contactEmail: 'merchant@example.com',
            contactPhone: '9888877777',
            notifySmsEnabled: true,
            notifyWhatsappEnabled: true,
            notifyEmailEnabled: true
          })
        },
        order: {
          findUnique: vi.fn().mockResolvedValue(order)
        }
      },
      queues: {
        shipping: {
          add: shippingAdd
        },
        notifications: {
          add: notificationAdd
        }
      },
      log: {
        error: vi.fn()
      }
    } as unknown as FastifyInstance;

    const service = new OrdersService(fastify);
    const result = await service.adminShipOrder('order_1');

    expect(shippingAdd).toHaveBeenCalledWith(
      'create-shipment',
      expect.objectContaining({
        orderId: 'order_1'
      }),
      undefined
    );
    // The store-contact "order shipped" alert was removed (2026-07-04) in favour
    // of per-admin opt-in AdminNewOrder notifications at order placement.
    expect(notificationAdd).not.toHaveBeenCalled();
    expect(result).toEqual(
      expect.objectContaining({
        id: 'order_1',
        status: OrderStatus.PROCESSING
      })
    );
    vi.unstubAllEnvs();
  });

  it('rejects ship enqueue for prepaid orders with uncaptured payment', async () => {
    const shippingAdd = vi.fn().mockResolvedValue(undefined);
    const order = buildOrder({
      payment: {
        id: 'payment_2',
        provider: 'RAZORPAY',
        providerOrderId: 'order_provider_2',
        providerPaymentId: null,
        amount: 10000,
        status: PaymentStatus.CREATED,
        method: null
      }
    });
    const fastify = {
      prisma: {
        storeSettings: {
          findUnique: vi.fn().mockResolvedValue({
            pickupPincode: '500001'
          })
        },
        order: {
          findUnique: vi.fn().mockResolvedValue(order)
        }
      },
      queues: {
        shipping: {
          add: shippingAdd
        },
        notifications: {
          add: vi.fn()
        }
      },
      log: {
        error: vi.fn()
      }
    } as unknown as FastifyInstance;

    const service = new OrdersService(fastify);
    await expect(service.adminShipOrder('order_1')).rejects.toMatchObject({
      code: 'VALIDATION_ERROR'
    });
    expect(shippingAdd).not.toHaveBeenCalled();
  });

  it.each([
    ['owed', { refundOwedPaise: 10000, refundPendingAmountPaise: 0 }, false],
    ['with the provider', { refundOwedPaise: 0, refundPendingAmountPaise: 10000 }, false],
    ['the rest is owed after a part refund', { refundedAmountPaise: 4000, refundOwedPaise: 6000 }, false],
    ['only partly owed', { refundOwedPaise: 9999, refundPendingAmountPaise: 0 }, true],
    ['partly paid out', { status: PaymentStatus.PARTIALLY_REFUNDED, refundedAmountPaise: 4000, refundOwedPaise: 0 }, true],
    [
      'partly paid out, with the rest owed',
      { status: PaymentStatus.PARTIALLY_REFUNDED, refundedAmountPaise: 4000, refundOwedPaise: 6000 },
      false
    ],
    [
      'partly paid out, with the rest at the provider',
      { status: PaymentStatus.PARTIALLY_REFUNDED, refundedAmountPaise: 4000, refundOwedPaise: 0, refundPendingAmountPaise: 6000 },
      false
    ]
  ])('a full refund that is %s decides whether the order can ship', async (_label, refund, canShip) => {
    const shippingAdd = vi.fn().mockResolvedValue(undefined);
    const order = buildOrder({
      payment: {
        id: 'payment_1',
        provider: 'RAZORPAY',
        providerOrderId: 'order_provider_1',
        providerPaymentId: 'pay_1',
        amount: 10000,
        status: PaymentStatus.CAPTURED,
        method: null,
        refundedAmountPaise: 0,
        refundPendingAmountPaise: 0,
        refundOwedSince: new Date(),
        ...refund
      }
    });
    const service = new OrdersService({
      prisma: {
        storeSettings: { findUnique: vi.fn().mockResolvedValue({ pickupPincode: '500001' }) },
        order: { findUnique: vi.fn().mockResolvedValue(order) }
      },
      queues: { shipping: { add: shippingAdd }, notifications: { add: vi.fn() } },
      log: { error: vi.fn() }
    } as unknown as FastifyInstance);

    const shipping = service.adminShipOrder('order_1');
    if (canShip) {
      await expect(shipping).resolves.toMatchObject({ canShipNow: true });
    } else {
      await expect(shipping).rejects.toMatchObject({ code: 'VALIDATION_ERROR', message: expect.stringContaining('refunded') });
    }
    expect(shippingAdd).toHaveBeenCalledTimes(canShip ? 1 : 0);
  });

  it('blocks re-ship while a courier booking intent is in flight (PENDING shipment, no AWB)', async () => {
    const shippingAdd = vi.fn().mockResolvedValue(undefined);
    const order = buildOrder({
      shipment: { id: 'ship_intent', provider: 'DELHIVERY', status: 'PENDING', awbNumber: null }
    });
    const fastify = {
      prisma: {
        storeSettings: { findUnique: vi.fn().mockResolvedValue({ pickupPincode: '500001' }) },
        order: { findUnique: vi.fn().mockResolvedValue(order) }
      },
      queues: { shipping: { add: shippingAdd }, notifications: { add: vi.fn() } },
      log: { error: vi.fn() }
    } as unknown as FastifyInstance;

    const service = new OrdersService(fastify);
    await expect(service.adminShipOrder('order_1')).rejects.toMatchObject({
      code: 'VALIDATION_ERROR',
      message: 'Shipment booking is in progress.'
    });
    expect(shippingAdd).not.toHaveBeenCalled();
  });

  describe('after the courier refused the booking for good', () => {
    const intent = (meta: Record<string, unknown>) => ({
      id: 'ship_intent',
      provider: 'SHIPROCKET',
      status: 'PENDING',
      awbNumber: null,
      webhookPayload: {
        bookingIntent: {
          clientReference: 'ORD-2026-00001-R1',
          startedAt: '2026-01-01T00:00:00.000Z',
          sweepRequeues: 3,
          contentKey: 'k',
          ...meta
        }
      }
    });
    /** Holds the shipment row, so a press reads what the press before it wrote. */
    const harness = (shipment: ReturnType<typeof intent>, order: Record<string, unknown> = {}) => {
      const row = structuredClone(shipment) as Record<string, unknown>;
      const jobs: unknown[] = [];
      let previous: Promise<unknown> = Promise.resolve();
      const client = {
        $queryRaw: async () => [],
        storeSettings: { findUnique: async () => ({ pickupPincode: '500001' }) },
        order: {
          findUnique: async () => ({ ...buildOrder(order), shipment: structuredClone(row) }),
          update: vi.fn(async (_args: { data: Record<string, unknown> }) => undefined)
        },
        shipment: {
          findUnique: async () => structuredClone(row),
          updateMany: async ({ data }: { data: Record<string, unknown> }) => {
            Object.assign(row, structuredClone(data));
            return { count: 1 };
          }
        },
        outboxMessage: { create: async ({ data }: { data: unknown }) => jobs.push(data) },
        // One after the other, as the order's row lock makes them.
        $transaction: (fn: (tx: unknown) => Promise<unknown>) => {
          const result = previous.then(() => fn(client));
          previous = result.catch(() => undefined);
          return result;
        }
      };
      const service = new OrdersService({ prisma: client, queues: {}, log: { error: vi.fn() } } as unknown as FastifyInstance);
      return { service, row, jobs, client };
    };

    it('books again under the same reference, once however often it is pressed', async () => {
      const { service, row, jobs, client } = harness(intent({ refusedAt: '2026-01-01T01:00:00.000Z' }));
      const presses = await Promise.allSettled([service.adminShipOrder('order_1'), service.adminShipOrder('order_1')]);
      expect(presses.map((press) => press.status).sort()).toEqual(['fulfilled', 'rejected']);
      await expect(service.adminShipOrder('order_1')).rejects.toMatchObject({ message: 'Shipment booking is in progress.' });

      // No job id: the queue would drop one it still remembers.
      expect(jobs).toEqual([{ queueName: 'shipping', jobName: 'create-shipment', payload: { orderId: 'order_1' } }]);
      const { bookingIntent } = row.webhookPayload as { bookingIntent: Record<string, unknown> };
      expect(bookingIntent).toMatchObject({ clientReference: 'ORD-2026-00001-R1', contentKey: 'k', sweepRequeues: 0 });
      expect(bookingIntent.refusedAt).toBeUndefined();
      expect(Date.parse(bookingIntent.startedAt as string)).toBeGreaterThan(Date.parse('2026-01-01T00:00:00.000Z'));
      // The page would otherwise show the old refusal as the answer to this press.
      expect(client.order.update.mock.calls[0]?.[0].data).toEqual({ shipmentBookingError: null, shipmentBookingFailedAt: null });
    });

    it('stays blocked while the outcome is unknown, and for an order that must not be shipped', async () => {
      const unknown = harness(intent({}));
      await expect(unknown.service.adminShipOrder('order_1')).rejects.toMatchObject({ message: 'Shipment booking is in progress.' });
      const unpaid = harness(intent({ refusedAt: '2026-01-01T01:00:00.000Z' }), {
        payment: { ...buildOrder().payment, status: PaymentStatus.CREATED }
      });
      await expect(unpaid.service.adminShipOrder('order_1')).rejects.toMatchObject({ statusCode: 422 });
      expect([...unknown.jobs, ...unpaid.jobs]).toEqual([]);
    });
  });
});
