import Fastify from 'fastify';
import { describe, expect, it, vi } from 'vitest';
import { getMyOrderByIdSchema } from './orders.schemas';
import { cancelRefusedReview } from '@common/shipping/shipment-review';
import { OrdersService } from './orders.service';

vi.mock('@modules/payments/payment-provider', () => ({
  createPaymentProvider: () => ({
    verifyWebhookSignature: () => true,
    verifyPaymentSignature: () => true
  })
}));

describe('OrdersService secure data flow', () => {
  it('scopes shipment tracking lookups to the requesting user', async () => {
    const findFirst = vi.fn(async () => ({
      id: 'shipment_1',
      awbNumber: 'awb_1',
      order: { statusHistory: [] },
      events: [
        {
          id: 'evt_1',
          shipmentId: 'shipment_1',
          status: 'IN_TRANSIT',
          location: 'Mumbai',
          description: 'On route',
          occurredAt: new Date('2026-01-01T00:00:00.000Z')
        }
      ]
    }));

    const service = new OrdersService({
      prisma: {
        shipment: { findFirst }
      }
    } as unknown as ConstructorParameters<typeof OrdersService>[0]);

    const result = await service.getShippingTracking('user_1', 'awb_1');
    expect(result).toHaveLength(1);
    expect(result[0]).not.toHaveProperty('shipmentId');
    expect(findFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          awbNumber: 'awb_1',
          order: { userId: 'user_1' }
        }
      })
    );
  });

  describe('an order of another customer', () => {
    /** One order of user_a that its owner could cancel or pay; the database is filtered as asked. */
    const build = (status: 'CONFIRMED' | 'PENDING_PAYMENT') => {
      const at = new Date();
      const row = {
        id: 'order_a',
        orderNumber: 'ORD-A',
        userId: 'user_a',
        status: status as string,
        paymentMode: 'PREPAID',
        shippingAddress: {},
        subtotal: 10000, shippingCharge: 0, discountAmount: 0, total: 10000, notes: null, createdAt: at, updatedAt: at,
        user: { email: null, phone: null },
        items: [],
        statusHistory: [],
        payment:
          status === 'CONFIRMED'
            ? { id: 'pay_a', status: 'CAPTURED', provider: 'RAZORPAY', providerOrderId: 'order_rzp_a', providerPaymentId: 'pay_rzp_a', amount: 10000 }
            : null,
        invoice: null,
        shipment: null,
        creditNotes: []
      };
      const findFirst = vi.fn(async ({ where }: { where: Record<string, unknown> }) =>
        Object.entries(where).every(([key, value]) => (row as Record<string, unknown>)[key] === value) ? { ...row } : null
      );
      const write = vi.fn(async () => ({ count: 1 }));
      const createProviderOrder = vi.fn(async () => ({ providerOrderId: 'order_rzp_new', amount: 10000, currency: 'INR' }));
      const prisma = {
        $queryRaw: async () => [],
        order: { findFirst, updateMany: write, findUniqueOrThrow: async () => ({ ...row }) },
        orderStatusHistory: { create: write, findFirst: async () => null },
        payment: { create: write, updateMany: write },
        couponUsage: { findMany: async () => [] },
        cartReservation: { findMany: async () => [], deleteMany: write, updateMany: write },
        storeSettings: { findUnique: async () => ({ cancellationWindowHours: 24 }) },
        outboxMessage: { create: write }
      };
      const service = new OrdersService({
        prisma: { ...prisma, $transaction: (run: (tx: typeof prisma) => Promise<unknown>) => run(prisma) },
        log: { error: vi.fn(), warn: vi.fn(), info: vi.fn() },
        queues: {},
        redis: null,
        checkoutRisk: { assertInitiatePaymentAllowed: async () => undefined }
      } as unknown as ConstructorParameters<typeof OrdersService>[0]);
      Object.assign(service, { razorpayAdapter: { createOrder: createProviderOrder } });
      return { service, findFirst, write, createProviderOrder };
    };

    it.each([
      ['cancelled', 'CONFIRMED', (service: OrdersService, userId: string) => service.cancelMyOrder(userId, 'order_a')],
      ['paid', 'PENDING_PAYMENT', (service: OrdersService, userId: string) => service.initiatePayment(userId, { orderId: 'order_a' })]
    ] as const)('is not found and cannot be %s', async (_name, status, act) => {
      const h = build(status);
      await expect(act(h.service, 'user_b')).rejects.toMatchObject({ code: 'NOT_FOUND', statusCode: 404 });
      expect(h.findFirst).toHaveBeenCalledWith(expect.objectContaining({ where: { id: 'order_a', userId: 'user_b' } }));
      expect(h.write).not.toHaveBeenCalled();
      expect(h.createProviderOrder).not.toHaveBeenCalled();

      // Its owner can, so the refusal above is about the customer and nothing else.
      await act(h.service, 'user_a');
      expect(h.write).toHaveBeenCalled();
    });
  });

  it('does not expose provider payment identifiers in customer order payloads', async () => {
    const findFirst = vi.fn(async () => ({
      id: 'order_1',
      orderNumber: 'ORD-2026-00001',
      userId: 'user_1',
      status: 'CONFIRMED',
      shippingAddress: {
        fullName: 'Jane Doe',
        phone: '9999999999',
        line1: 'Street 1',
        city: 'Hyderabad',
        state: 'TS',
        pincode: '500001'
      },
      subtotal: 10000,
      shippingCharge: 500,
      discountAmount: 0,
      total: 10500,
      notes: null,
      createdAt: new Date('2026-01-01T00:00:00.000Z'),
      updatedAt: new Date('2026-01-01T00:00:00.000Z'),
      items: [],
      statusHistory: [],
      payment: {
        id: 'pay_1',
        provider: 'RAZORPAY',
        providerOrderId: 'order_rzp_1',
        providerPaymentId: 'pay_rzp_1',
        amount: 10500,
        status: 'CAPTURED',
        method: 'upi',
        capturedAt: new Date('2026-01-01T00:00:10.000Z'),
        refundPendingAmountPaise: 0,
        refundedAmountPaise: 0
      },
      invoice: null,
      shipment: null
    }));

    const service = new OrdersService({
      prisma: {
        order: { findFirst },
        returnRequest: { findMany: vi.fn(async () => []) }
      }
    } as unknown as ConstructorParameters<typeof OrdersService>[0]);

    const result = await service.getMyOrderById('user_1', 'order_1');
    expect(result).not.toHaveProperty('userId');
    expect(result.payment).toBeTruthy();
    expect(result.payment).not.toHaveProperty('id');
    expect(result.payment).not.toHaveProperty('providerOrderId');
    expect(result.payment).not.toHaveProperty('providerPaymentId');
  });

  it('strips admin subject markers from customer-visible status history notes', async () => {
    const findFirst = vi.fn(async () => ({
      id: 'order_1',
      orderNumber: 'ORD-2026-00001',
      userId: 'user_1',
      status: 'PROCESSING',
      shippingAddress: {
        fullName: 'Jane Doe',
        phone: '9999999999',
        line1: 'Street 1',
        city: 'Hyderabad',
        state: 'TS',
        pincode: '500001'
      },
      subtotal: 10000,
      shippingCharge: 500,
      discountAmount: 0,
      total: 10500,
      notes: null,
      createdAt: new Date('2026-01-01T00:00:00.000Z'),
      updatedAt: new Date('2026-01-01T00:00:00.000Z'),
      items: [],
      statusHistory: [
        {
          id: 'hist_1',
          fromStatus: 'CONFIRMED',
          toStatus: 'PROCESSING',
          triggeredBy: 'ADMIN',
          note: 'Status moved to processing [admin:admin_123]',
          createdAt: new Date('2026-01-01T00:00:00.000Z')
        },
        // Written by an item edit before that edit stopped naming the admin here.
        {
          id: 'hist_0',
          fromStatus: 'CONFIRMED',
          toStatus: 'CONFIRMED',
          triggeredBy: 'admin:admin_123',
          note: 'Items updated by admin',
          createdAt: new Date('2026-01-01T00:00:00.000Z')
        }
      ],
      payment: null,
      invoice: null,
      shipment: null
    }));
    const service = new OrdersService({
      prisma: {
        order: { findFirst },
        returnRequest: { findMany: vi.fn(async () => []) }
      }
    } as unknown as ConstructorParameters<typeof OrdersService>[0]);
    const result = await service.getMyOrderById('user_1', 'order_1');
    // What an admin typed with a status change stays in the admin history.
    expect(result.statusHistory[0]?.note).toBeNull();
    expect(result.statusHistory[1]?.note).toBe('Items updated by admin');
    expect(result.statusHistory.map((row) => row.triggeredBy)).toEqual(['ADMIN', 'ADMIN']);
  });

  it('strips multiple admin markers and empty marker-only notes for customers', async () => {
    const findFirst = vi.fn(async () => ({
      id: 'order_2',
      orderNumber: 'ORD-2026-00002',
      userId: 'user_1',
      status: 'PROCESSING',
      shippingAddress: {
        fullName: 'Jane Doe',
        phone: '9999999999',
        line1: 'Street 1',
        city: 'Hyderabad',
        state: 'TS',
        pincode: '500001'
      },
      subtotal: 10000,
      shippingCharge: 500,
      discountAmount: 0,
      total: 10500,
      notes: null,
      createdAt: new Date('2026-01-01T00:00:00.000Z'),
      updatedAt: new Date('2026-01-01T00:00:00.000Z'),
      items: [],
      statusHistory: [
        {
          id: 'hist_2',
          fromStatus: 'CONFIRMED',
          toStatus: 'PROCESSING',
          triggeredBy: 'ADMIN',
          note: '[admin:admin_1]',
          createdAt: new Date('2026-01-01T00:00:00.000Z')
        },
        {
          id: 'hist_3',
          fromStatus: 'PROCESSING',
          toStatus: 'SHIPPED',
          triggeredBy: 'SYSTEM',
          note: 'Packed [admin:admin_1] and shipped [admin:admin_2]',
          createdAt: new Date('2026-01-01T00:00:10.000Z')
        }
      ],
      payment: null,
      invoice: null,
      shipment: null
    }));
    const service = new OrdersService({
      prisma: {
        order: { findFirst },
        returnRequest: { findMany: vi.fn(async () => []) }
      }
    } as unknown as ConstructorParameters<typeof OrdersService>[0]);
    const result = await service.getMyOrderById('user_1', 'order_2');
    expect(result.statusHistory[0]?.note).toBeNull();
    expect(result.statusHistory[1]?.note).toBe('Packed and shipped');
  });

  it('enriches customer order items with PDP slug, thumbnail and purchasability', async () => {
    const findFirst = vi.fn(async () => ({
      id: 'order_3',
      orderNumber: 'ORD-2026-00003',
      userId: 'user_1',
      status: 'DELIVERED',
      shippingAddress: {
        fullName: 'Jane Doe',
        phone: '9999999999',
        line1: 'Street 1',
        city: 'Hyderabad',
        state: 'TS',
        pincode: '500001'
      },
      subtotal: 10000,
      shippingCharge: 0,
      discountAmount: 0,
      total: 10000,
      notes: null,
      createdAt: new Date('2026-01-01T00:00:00.000Z'),
      updatedAt: new Date('2026-01-01T00:00:00.000Z'),
      items: [
        {
          id: 'item_1',
          variantId: 'variant_1',
          productName: 'Cold-Pressed Oil',
          variantName: '1L',
          sku: 'OIL-1L',
          quantity: 2,
          unitPrice: 5000,
          totalPrice: 10000,
          variant: {
            isActive: true,
            product: {
              slug: 'cold-pressed-oil',
              isActive: true,
              images: [{ url: 'https://cdn.example/oil.jpg' }]
            }
          }
        },
        {
          id: 'item_2',
          variantId: 'variant_2',
          productName: 'Retired Product',
          variantName: '500g',
          sku: 'RET-500',
          quantity: 1,
          unitPrice: 0,
          totalPrice: 0,
          variant: {
            isActive: false,
            product: { slug: 'retired-product', isActive: true, images: [] }
          }
        }
      ],
      statusHistory: [],
      payment: null,
      invoice: null,
      shipment: null
    }));
    const service = new OrdersService({
      prisma: {
        order: { findFirst },
        returnRequest: { findMany: vi.fn(async () => []) }
      }
    } as unknown as ConstructorParameters<typeof OrdersService>[0]);
    const result = await service.getMyOrderById('user_1', 'order_3');
    const items = result.items as Array<Record<string, unknown>>;
    expect(items[0]).toMatchObject({
      productSlug: 'cold-pressed-oil',
      imageUrl: 'https://cdn.example/oil.jpg',
      isPurchasable: true
    });
    // Deactivated variant: still enriched (slug shown) but flagged not purchasable; no image → null.
    expect(items[1]).toMatchObject({
      productSlug: 'retired-product',
      imageUrl: null,
      isPurchasable: false
    });
    // The raw Prisma relation must never leak into the API payload.
    expect(items[0]).not.toHaveProperty('variant');
  });

  describe('what the customer reads on their own order', () => {
    /** GET /orders/:id through the real response schema. */
    const readOrder = async (statusHistory: Array<Record<string, unknown>>, returnRequests: Array<Record<string, unknown>> = []) => {
      const at = new Date('2026-01-01T00:00:00.000Z');
      const item = (id: string, quantity: number) => ({
        id, variantId: `v_${id}`, productName: 'Rice', variantName: '1kg', sku: id, quantity, unitPrice: 100, totalPrice: 100 * quantity
      });
      const order = {
        id: 'order_9',
        orderNumber: 'ORD-9',
        userId: 'user_1',
        status: 'DELIVERED',
        paymentMode: 'PREPAID',
        shippingAddress: { fullName: 'Jane', phone: '9999999999', line1: 'Street 1', city: 'Hyderabad', state: 'TS', pincode: '500001' },
        subtotal: 500, shippingCharge: 0, discountAmount: 0, total: 500, notes: null, createdAt: at, updatedAt: at,
        items: [item('oi_1', 3), item('oi_2', 2)],
        statusHistory: statusHistory.map((row, index) => ({ id: `h${index}`, triggeredBy: 'ADMIN', createdAt: at, ...row })),
        payment: null, invoice: null, shipment: null
      };
      const service = new OrdersService({
        prisma: {
          order: { findFirst: async () => order },
          returnRequest: {
            // Only the selected columns, as Prisma returns them.
            findMany: async ({ select }: { select: Record<string, unknown> }) =>
              returnRequests.map((row, index) =>
                Object.fromEntries(
                  Object.entries({ id: `rr_${index}`, reason: 'Damaged', adminNote: null, items: [], createdAt: at, updatedAt: at, ...row }).filter(([key]) => key in select)
                )
              )
          }
        }
      } as unknown as ConstructorParameters<typeof OrdersService>[0]);
      const app = Fastify();
      app.get('/order', { schema: { response: { 200: getMyOrderByIdSchema.response[200] } } }, () => service.getMyOrderById('user_1', 'order_9'));
      const response = await app.inject({ url: '/order' });
      await app.close();
      expect(response.statusCode).toBe(200);
      return response.json() as {
        statusHistory: Array<{ note: string | null }>;
        items: Array<{ id: string; returnableQuantity: number }>;
        returnRequests: Array<{ adminNote: string | null }>;
      };
    };

    it('hides a report that the courier did not cancel the parcel', async () => {
      const { statusHistory } = await readOrder([
        { fromStatus: 'CANCELLED', toStatus: 'CANCELLED', triggeredBy: 'SHIPPING_WEBHOOK', note: cancelRefusedReview('AWB-1').note }
      ]);
      expect(JSON.stringify(statusHistory)).not.toMatch(/courier|AWB-1/i);
    });

    it('never shows what an admin typed with a status change (JREF-3)', async () => {
      const { statusHistory } = await readOrder([
        { fromStatus: 'CONFIRMED', toStatus: 'PROCESSING', note: 'Internal remark [admin:a1]' },
        { fromStatus: 'PROCESSING', toStatus: 'CANCELLED', note: 'Internal remark [admin:a1]' },
        { fromStatus: 'PROCESSING', toStatus: 'CANCELLED', note: 'Cancelled by admin: Internal remark [admin:a1]' },
        { fromStatus: 'DELIVERED', toStatus: 'REFUNDED', note: 'Refund paid outside the gateway (500 paise) by UPI — ref UTR1' },
        { fromStatus: 'DELIVERED', toStatus: 'DELIVERED', note: 'Refund initiated (500 paise). Internal remark [admin:a1]' },
        { fromStatus: 'SHIPPED', toStatus: 'DELIVERED', triggeredBy: 'WEBHOOK', note: 'Delivered by the courier' }
      ]);
      expect(JSON.stringify(statusHistory)).not.toContain('Internal remark');
      expect(statusHistory.map((row) => row.note)).toEqual(
        expect.arrayContaining([null, 'Cancelled by admin', expect.stringContaining('ref UTR1'), 'Delivered by the courier'])
      );
    });

    it('hides the placeholder of a return that was saved without a note, not a real note (JREF-4)', async () => {
      const { returnRequests } = await readOrder(
        [],
        [
          { status: 'APPROVED', adminNote: 'Updated by admin [admin:a1]' },
          { status: 'REJECTED', adminNote: 'Seal was opened [admin:a1]' }
        ]
      );
      expect(returnRequests.map((row) => row.adminNote)).toEqual([null, 'Seal was opened']);
    });

    it('says how many units of each item can still be returned (JREF-6)', async () => {
      const { items } = await readOrder(
        [],
        [
          { status: 'REFUNDED', items: [{ orderItemId: 'oi_1', quantity: 1 }, { orderItemId: 'oi_2', quantity: 2 }] },
          { status: 'REJECTED', items: [{ orderItemId: 'oi_1', quantity: 2 }] }
        ]
      );
      expect(items.map((item) => [item.id, item.returnableQuantity])).toEqual([['oi_1', 2], ['oi_2', 0]]);
    });
  });
});
