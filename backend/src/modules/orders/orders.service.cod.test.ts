import { OrderStatus, PaymentProvider, PaymentStatus } from '@prisma/client';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { invalidateStorefrontCouponsCache } from '@common/coupons/coupons-feature';
import { OrdersService } from './orders.service';
import { CartService } from '@modules/cart/cart.service';

// ---------------------------------------------------------------------------
// Shared helpers
// ---------------------------------------------------------------------------

function baseQueues() {
  return {
    analytics: { add: vi.fn() },
    shipping: { add: vi.fn() },
    orderProcessing: { add: vi.fn() },
    refunds: { add: vi.fn() },
    notifications: { add: vi.fn() }
  };
}

function baseLog() {
  return { error: vi.fn(), warn: vi.fn() };
}

// ---------------------------------------------------------------------------
// createOrder — COD path
// ---------------------------------------------------------------------------

function mockStoreSettingsFindUnique(
  base: Record<string, unknown> = { minOrderValuePaise: 0 },
  couponsEnabled = false
) {
  return vi.fn().mockImplementation(({ select }: { select?: Record<string, boolean> }) => {
    if (select?.couponsEnabled) {
      return Promise.resolve({ couponsEnabled });
    }
    return Promise.resolve(base);
  });
}

describe('OrdersService createOrder — COD', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    invalidateStorefrontCouponsCache();
    vi.spyOn(CartService.prototype, 'usesNoopShipping').mockReturnValue(true);
    vi.spyOn(CartService.prototype, 'checkPincodeServiceability').mockResolvedValue({
      pincode: '500001',
      serviceable: true
    });
    vi.spyOn(CartService.prototype, 'getDeliveryRates').mockResolvedValue({
      pincode: '500001',
      shippingCharge: 0,
      estimatedDays: 2
    });
  });

  function buildTx(isCodEnabled: boolean) {
    return {
      $executeRaw: vi.fn().mockResolvedValue(undefined),
      $queryRaw: vi.fn().mockResolvedValue([{ nextval: 1n }]),
      address: { findFirst: vi.fn().mockResolvedValue({ id: 'addr_1', userId: 'user_1', fullName: 'Test', phone: '9999999999', line1: 'L1', city: 'Hyd', state: 'TG', pincode: '500001', line2: null }) },
      cart: {
        findFirst: vi.fn().mockResolvedValue({
          id: 'cart_1',
          coupon: null,
          items: [{
            variantId: 'v1', quantity: 1, priceSnapshot: 10000,
            variant: { id: 'v1', name: 'V1', sku: 'SKU-1', productId: 'p1', isActive: true, product: { categoryId: 'c1', isActive: true }, inventory: { quantity: 5 } }
          }]
        }),
        update: vi.fn().mockResolvedValue(undefined)
      },
      storeSettings: {
        findUnique: vi.fn().mockResolvedValue({ isCodEnabled, cancellationWindowHours: 24 })
      },
      order: {
        // generateUniqueOrderNumber pre-insert check — null = candidate unused
        findUnique: vi.fn().mockResolvedValue(null),
        create: vi.fn().mockResolvedValue({ id: 'order_1', status: isCodEnabled ? OrderStatus.CONFIRMED : OrderStatus.PENDING_PAYMENT }),
        findUniqueOrThrow: vi.fn().mockResolvedValue({
          id: 'order_1', orderNumber: 'ORD-2026-00001', userId: 'user_1',
          status: isCodEnabled ? OrderStatus.CONFIRMED : OrderStatus.PENDING_PAYMENT,
          shippingAddress: { fullName: 'Test', phone: '9999999999', line1: 'L1', city: 'Hyd', state: 'TG', pincode: '500001' },
          subtotal: 10000, shippingCharge: 0, discountAmount: 0, total: 10000, notes: null,
          createdAt: new Date(), updatedAt: new Date(),
          items: [{ id: 'oi_1', variantId: 'v1', productName: 'V1', variantName: 'V1', sku: 'SKU-1', quantity: 1, unitPrice: 10000, totalPrice: 10000 }],
          statusHistory: [], payment: null, shipment: null, creditNotes: [], invoice: null, customer: null
        })
      },
      orderItem: { create: vi.fn().mockResolvedValue(undefined) },
      outboxMessage: { create: vi.fn().mockResolvedValue(undefined) },
      orderStatusHistory: { create: vi.fn().mockResolvedValue(undefined), findFirst: vi.fn().mockResolvedValue(null) },
      cartItem: { deleteMany: vi.fn().mockResolvedValue({ count: 1 }) },
      inventory: { findMany: vi.fn().mockResolvedValue([{ variantId: 'v1', quantity: 5 }]) },
      payment: { create: vi.fn().mockResolvedValue({ id: 'pay_1' }) }
    };
  }

  it('rejects COD order when isCodEnabled is false', async () => {
    const tx = buildTx(false);
    const fastify = {
      prisma: {
        order: { count: vi.fn().mockResolvedValue(0) },
        cart: { findUnique: vi.fn().mockResolvedValue(null) },
        storeSettings: { findUnique: vi.fn().mockResolvedValue({ minOrderValuePaise: 0 }) },
        address: { findFirst: vi.fn().mockResolvedValue({ id: 'addr_1', userId: 'user_1', pincode: '500001', fullName: 'Test', phone: '9999999999', line1: 'L1', city: 'Hyd', state: 'TG', line2: null }) },
        $transaction: vi.fn().mockImplementation(async (fn: (t: typeof tx) => Promise<unknown>) => fn(tx))
      },
      log: baseLog(),
      queues: baseQueues(),
      redis: { set: vi.fn() }
    } as unknown as FastifyInstance;

    const service = new OrdersService(fastify);
    await expect(
      service.createOrder('user_1', { addressId: 'addr_1', paymentMode: 'COD' })
    ).rejects.toMatchObject({ code: 'VALIDATION_ERROR', statusCode: 400 });
  });

  it('creates COD order with CONFIRMED status and payment record when enabled', async () => {
    const tx = buildTx(true);
    const fastify = {
      prisma: {
        order: { count: vi.fn().mockResolvedValue(0) },
        cart: { findUnique: vi.fn().mockResolvedValue(null) },
        storeSettings: { findUnique: vi.fn().mockResolvedValue({ minOrderValuePaise: 0 }) },
        address: { findFirst: vi.fn().mockResolvedValue({ id: 'addr_1', userId: 'user_1', pincode: '500001', fullName: 'Test', phone: '9999999999', line1: 'L1', city: 'Hyd', state: 'TG', line2: null }) },
        $transaction: vi.fn().mockImplementation(async (fn: (t: typeof tx) => Promise<unknown>) => fn(tx))
      },
      log: baseLog(),
      queues: baseQueues(),
      redis: { set: vi.fn() }
    } as unknown as FastifyInstance;

    const service = new OrdersService(fastify);
    await service.createOrder('user_1', { addressId: 'addr_1', paymentMode: 'COD' });

    expect(tx.payment.create).toHaveBeenCalledOnce();
    const paymentCallArg = tx.payment.create.mock.calls[0]?.[0] as { data: Record<string, unknown> } | undefined;
    expect(paymentCallArg?.data['provider']).toBe('COD');
  });

  it('queues the COD side effects inside the order transaction, so an order never exists without them', async () => {
    const tx = buildTx(true);
    const queues = baseQueues();
    const build = () =>
      new OrdersService({
        prisma: {
          order: { count: vi.fn().mockResolvedValue(0) },
          cart: { findUnique: vi.fn().mockResolvedValue(null) },
          storeSettings: { findUnique: vi.fn().mockResolvedValue({ minOrderValuePaise: 0 }) },
          address: tx.address,
          $transaction: vi.fn().mockImplementation(async (fn: (t: typeof tx) => Promise<unknown>) => fn(tx))
        },
        log: baseLog(),
        queues,
        redis: { set: vi.fn() }
      } as unknown as FastifyInstance);

    await build().createOrder('user_1', { addressId: 'addr_1', paymentMode: 'COD' });
    expect(tx.outboxMessage.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        queueName: 'orderProcessing',
        jobName: 'process-order-update',
        jobId: 'process-order-update-cod-created-order_1',
        payload: expect.objectContaining({ orderId: 'order_1', triggeredBy: 'COD_ORDER_CREATED' })
      })
    });
    expect(queues.orderProcessing.add).not.toHaveBeenCalled();

    // A failed outbox write rejects the transaction callback, which is what rolls the order back.
    tx.outboxMessage.create.mockRejectedValue(new Error('db down'));
    await expect(build().createOrder('user_1', { addressId: 'addr_1', paymentMode: 'COD' })).rejects.toThrow('db down');
  });

  it('finalizes coupon usage in transaction for COD orders with coupon', async () => {
      const coupon = {
        id: 'coupon_1',
        code: 'SAVE10',
        type: 'PERCENTAGE_OFF',
        value: 10,
        minOrderPaise: 0,
        maxUsesTotal: null,
        maxUsesPerUser: null,
        usesCount: 0,
        isActive: true,
        validFrom: new Date('2026-01-01T00:00:00.000Z'),
        validUntil: new Date(Date.now() + 30 * 24 * 60 * 60 * 1000),
        applicableTo: null
      };
      const tx: ReturnType<typeof buildTx> & Record<string, unknown> = buildTx(true);
      tx.storeSettings.findUnique = mockStoreSettingsFindUnique(
        { isCodEnabled: true, cancellationWindowHours: 24 },
        true
      );
      tx.cart.findFirst.mockResolvedValue({
        id: 'cart_1',
        coupon,
        items: [{
          variantId: 'v1',
          quantity: 1,
          priceSnapshot: 10000,
          variant: {
            id: 'v1',
            name: 'V1',
            sku: 'SKU-1',
            productId: 'p1',
            isActive: true,
            product: { categoryId: 'c1', name: 'Product', isActive: true },
            inventory: { quantity: 5 }
          }
        }]
      });
      tx.order = {
        ...tx.order,
        count: vi.fn().mockResolvedValue(0)
      } as typeof tx.order;
      tx.couponUsage = {
        findUnique: vi.fn().mockResolvedValue(null),
        create: vi.fn().mockResolvedValue(undefined),
        count: vi.fn().mockResolvedValue(0)
      };
      tx.coupon = {
        findUnique: vi.fn().mockResolvedValue({ usesCount: 0, maxUsesTotal: null, maxUsesPerUser: null }),
        updateMany: vi.fn().mockResolvedValue({ count: 1 })
      };
      const fastify = {
        prisma: {
          order: { count: vi.fn().mockResolvedValue(0) },
          cart: { findUnique: vi.fn().mockResolvedValue(null) },
          storeSettings: { findUnique: mockStoreSettingsFindUnique({ minOrderValuePaise: 0 }, true) },
          address: {
            findFirst: vi.fn().mockResolvedValue({
              id: 'addr_1',
              userId: 'user_1',
              pincode: '500001',
              fullName: 'Test',
              phone: '9999999999',
              line1: 'L1',
              city: 'Hyd',
              state: 'TG',
              line2: null
            })
          },
          $transaction: vi.fn().mockImplementation(async (fn: (t: typeof tx) => Promise<unknown>) => fn(tx))
        },
        log: baseLog(),
        queues: baseQueues(),
        redis: { set: vi.fn() }
      } as unknown as FastifyInstance;

      const service = new OrdersService(fastify);
      await service.createOrder('user_1', { addressId: 'addr_1', paymentMode: 'COD' });

      expect((tx.couponUsage as { create: ReturnType<typeof vi.fn> }).create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            couponId: 'coupon_1',
            orderId: 'order_1',
            userId: 'user_1'
          })
        })
      );
  });

  it('creates PREPAID order with PENDING_PAYMENT status and no COD payment record', async () => {
    const tx = buildTx(false);
    // override: storeSettings not needed for prepaid
    tx.storeSettings.findUnique.mockResolvedValue({ isCodEnabled: false, cancellationWindowHours: 24 });
    const fastify = {
      prisma: {
        order: { count: vi.fn().mockResolvedValue(0) },
        cart: { findUnique: vi.fn().mockResolvedValue(null) },
        storeSettings: { findUnique: vi.fn().mockResolvedValue({ minOrderValuePaise: 0 }) },
        address: { findFirst: vi.fn().mockResolvedValue({ id: 'addr_1', userId: 'user_1', pincode: '500001', fullName: 'Test', phone: '9999999999', line1: 'L1', city: 'Hyd', state: 'TG', line2: null }) },
        $transaction: vi.fn().mockImplementation(async (fn: (t: typeof tx) => Promise<unknown>) => fn(tx))
      },
      log: baseLog(),
      queues: baseQueues(),
      redis: { set: vi.fn() }
    } as unknown as FastifyInstance;

    const service = new OrdersService(fastify);
    await service.createOrder('user_1', { addressId: 'addr_1' }); // default PREPAID
    expect(tx.payment.create).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// retryPayment
// ---------------------------------------------------------------------------

describe('OrdersService retryPayment', () => {
  beforeEach(() => vi.clearAllMocks());

  function buildFastifyWithOrder(opts: { status: OrderStatus; paymentMode?: string }) {
    return {
      prisma: {
        order: {
          findFirst: vi.fn().mockResolvedValue({
            id: 'order_1',
            userId: 'user_1',
            status: opts.status,
            paymentMode: opts.paymentMode ?? 'PREPAID',
            payment: { id: 'pay_1', status: PaymentStatus.FAILED, providerOrderId: 'rpay_1', amount: 10000, currency: 'INR' }
          })
        },
        storeSettings: { findUnique: vi.fn().mockResolvedValue({ minOrderValuePaise: 0 }) }
      },
      log: baseLog(),
      queues: baseQueues(),
      redis: { set: vi.fn() }
    } as unknown as FastifyInstance;
  }

  it('throws VALIDATION_ERROR for COD orders', async () => {
    const fastify = buildFastifyWithOrder({ status: OrderStatus.PAYMENT_FAILED, paymentMode: 'COD' });
    const service = new OrdersService(fastify);
    await expect(service.retryPayment('user_1', 'order_1')).rejects.toMatchObject({
      code: 'VALIDATION_ERROR',
      statusCode: 400
    });
  });

  it('throws INVALID_STATUS_TRANSITION for non-payment-failed orders', async () => {
    const fastify = buildFastifyWithOrder({ status: OrderStatus.DELIVERED });
    const service = new OrdersService(fastify);
    await expect(service.retryPayment('user_1', 'order_1')).rejects.toMatchObject({
      code: 'INVALID_STATUS_TRANSITION',
      statusCode: 409
    });
  });

  it('throws NOT_FOUND when order does not belong to user', async () => {
    const fastify = {
      prisma: {
        order: { findFirst: vi.fn().mockResolvedValue(null) },
        storeSettings: { findUnique: vi.fn().mockResolvedValue({ minOrderValuePaise: 0 }) }
      },
      log: baseLog(),
      queues: baseQueues(),
      redis: { set: vi.fn() }
    } as unknown as FastifyInstance;
    const service = new OrdersService(fastify);
    await expect(service.retryPayment('user_1', 'order_999')).rejects.toMatchObject({
      code: 'NOT_FOUND',
      statusCode: 404
    });
  });

  it('transitions PAYMENT_FAILED to PENDING_PAYMENT before initiating payment', async () => {
    const orderUpdateMany = vi.fn().mockResolvedValue({ count: 1 });
    const historyCreate = vi.fn().mockResolvedValue(undefined);
    const reservationUpsert = vi.fn().mockResolvedValue(undefined);
    const fastify = {
      prisma: {
        order: {
          findFirst: vi
            .fn()
            .mockResolvedValueOnce({
              id: 'order_1',
              userId: 'user_1',
              status: OrderStatus.PAYMENT_FAILED,
              paymentMode: 'PREPAID',
              total: 10000,
              orderNumber: 'ORD-2026-00001',
              payment: {
                id: 'pay_1',
                status: PaymentStatus.FAILED,
                providerOrderId: 'rpay_1',
                amount: 10000,
                currency: 'INR'
              }
            })
            .mockResolvedValueOnce({
              coupons: [],
              items: [{ variantId: 'variant_1', quantity: 2 }]
            })
        },
        cart: {
          findFirst: vi.fn().mockResolvedValue({ id: 'cart_1', items: [] })
        },
        $transaction: vi.fn().mockImplementation(async (fn: (tx: unknown) => Promise<unknown>) =>
          fn({
            order: { updateMany: orderUpdateMany },
            orderStatusHistory: { create: historyCreate },
            $queryRaw: vi.fn().mockResolvedValue([]),
            inventory: { findUnique: vi.fn().mockResolvedValue({ quantity: 5 }) },
            cartReservation: {
              aggregate: vi.fn().mockResolvedValue({ _sum: { quantity: null } }),
              upsert: reservationUpsert
            }
          })
        ),
        storeSettings: { findUnique: vi.fn().mockResolvedValue({ minOrderValuePaise: 0 }) }
      },
      log: baseLog(),
      queues: baseQueues(),
      redis: { set: vi.fn() }
    } as unknown as FastifyInstance;
    const service = new OrdersService(fastify);
    const initiateSpy = vi
      .spyOn(OrdersService.prototype, 'initiatePayment')
      .mockResolvedValue({
        orderId: 'order_1',
        provider: PaymentProvider.RAZORPAY,
        providerOrderId: 'rpay_new',
        amount: 10000,
        currency: 'INR'
      });

    await service.retryPayment('user_1', 'order_1');

    expect(orderUpdateMany).toHaveBeenCalledWith({
      where: {
        id: 'order_1',
        userId: 'user_1',
        status: OrderStatus.PAYMENT_FAILED
      },
      data: { status: OrderStatus.PENDING_PAYMENT }
    });
    expect(historyCreate).toHaveBeenCalled();
    expect(reservationUpsert).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          cartId_variantId: {
            cartId: 'cart_1',
            variantId: 'variant_1'
          }
        },
        create: expect.objectContaining({
          cartId: 'cart_1',
          variantId: 'variant_1',
          quantity: 2
        })
      })
    );
    expect(initiateSpy).toHaveBeenCalledWith('user_1', { orderId: 'order_1' }, undefined);

    initiateSpy.mockRestore();
  });

  it('restores checkout reservations when retrying pending payment', async () => {
    const reservationUpsert = vi.fn().mockResolvedValue(undefined);
    const fastify = {
      prisma: {
        order: {
          findFirst: vi
            .fn()
            .mockResolvedValueOnce({
              id: 'order_2',
              userId: 'user_1',
              status: OrderStatus.PENDING_PAYMENT,
              paymentMode: 'PREPAID',
              total: 10000,
              orderNumber: 'ORD-2026-00002',
              payment: {
                id: 'pay_2',
                status: PaymentStatus.CREATED,
                providerOrderId: 'rpay_2',
                amount: 10000,
                currency: 'INR'
              }
            })
            .mockResolvedValueOnce({
              coupons: [],
              items: [{ variantId: 'variant_2', quantity: 1 }]
            }),
          updateMany: vi.fn().mockResolvedValue({ count: 1 })
        },
        cart: {
          findFirst: vi.fn().mockResolvedValue({ id: 'cart_1', items: [] })
        },
        $transaction: vi.fn(async (fn: (tx: unknown) => Promise<unknown>) =>
          fn({
            $queryRaw: vi.fn().mockResolvedValue([]),
            inventory: { findUnique: vi.fn().mockResolvedValue({ quantity: 5 }) },
            cartReservation: {
              aggregate: vi.fn().mockResolvedValue({ _sum: { quantity: null } }),
              upsert: reservationUpsert
            }
          })
        ),
        storeSettings: { findUnique: vi.fn().mockResolvedValue({ minOrderValuePaise: 0 }) }
      },
      log: baseLog(),
      queues: baseQueues(),
      redis: { set: vi.fn() }
    } as unknown as FastifyInstance;
    const service = new OrdersService(fastify);
    const initiateSpy = vi
      .spyOn(OrdersService.prototype, 'initiatePayment')
      .mockResolvedValue({
        orderId: 'order_2',
        provider: PaymentProvider.RAZORPAY,
        providerOrderId: 'rpay_new',
        amount: 10000,
        currency: 'INR'
      });

    await service.retryPayment('user_1', 'order_2');

    expect(reservationUpsert).toHaveBeenCalled();
    expect(initiateSpy).toHaveBeenCalledWith('user_1', { orderId: 'order_2' }, undefined);

    initiateSpy.mockRestore();
  });
});

// ---------------------------------------------------------------------------
// createReturnRequest
// ---------------------------------------------------------------------------

describe('OrdersService createReturnRequest', () => {
  beforeEach(() => vi.clearAllMocks());

  /** The same client inside the transaction; `onLock` is what another request committed first. */
  const inTx = <T extends object>(db: T, onLock: () => void = () => undefined) => {
    const tx = { ...db, $queryRaw: vi.fn(async () => (onLock(), [])) };
    return { ...tx, $transaction: vi.fn(async (fn: (arg: typeof tx) => Promise<unknown>) => fn(tx)) };
  };

  const deliveredOrder = {
    id: 'order_1',
    userId: 'user_1',
    status: OrderStatus.DELIVERED,
    items: [
      { id: 'oi_1', quantity: 2, productName: 'Rice' },
      { id: 'oi_2', quantity: 1, productName: 'Oil' }
    ],
    payment: { id: 'pay_1', status: PaymentStatus.CAPTURED }
  };

  it('throws INVALID_STATUS_TRANSITION for non-DELIVERED orders', async () => {
    const fastify = {
      prisma: inTx({
        order: {
          findFirst: vi.fn().mockResolvedValue({ ...deliveredOrder, status: OrderStatus.CONFIRMED })
        },
        storeSettings: { findUnique: vi.fn().mockResolvedValue({ returnsEnabled: true }) },
        returnRequest: {
          findFirst: vi.fn().mockResolvedValue(null),
          findMany: vi.fn().mockResolvedValue([])
        }
      }),
      log: baseLog(),
      queues: baseQueues(),
      redis: { set: vi.fn() }
    } as unknown as FastifyInstance;
    const service = new OrdersService(fastify);
    await expect(
      service.createReturnRequest('user_1', 'order_1', { items: [{ orderItemId: 'oi_1', quantity: 1 }], reason: 'damaged' })
    ).rejects.toMatchObject({ code: 'INVALID_STATUS_TRANSITION', statusCode: 409 });
  });

  it('throws VALIDATION_ERROR for quantity exceeding ordered amount', async () => {
    const returnRequestCreate = vi.fn();
    const fastify = {
      prisma: inTx({
        order: { findFirst: vi.fn().mockResolvedValue(deliveredOrder) },
        storeSettings: { findUnique: vi.fn().mockResolvedValue({ returnsEnabled: true }) },
        returnRequest: {
          create: returnRequestCreate,
          findFirst: vi.fn().mockResolvedValue(null),
          findMany: vi.fn().mockResolvedValue([])
        }
      }),
      log: baseLog(),
      queues: baseQueues(),
      redis: { set: vi.fn() }
    } as unknown as FastifyInstance;
    const service = new OrdersService(fastify);
    await expect(
      service.createReturnRequest('user_1', 'order_1', { items: [{ orderItemId: 'oi_1', quantity: 99 }], reason: 'damaged' })
    ).rejects.toMatchObject({ code: 'VALIDATION_ERROR', statusCode: 400 });
    expect(returnRequestCreate).not.toHaveBeenCalled();
  });

  it('refuses units of an item that already came back and were refunded', async () => {
    const returnRequestCreate = vi.fn().mockResolvedValue({ id: 'rr_2', createdAt: new Date() });
    const fastify = {
      prisma: inTx({
        order: { findFirst: vi.fn().mockResolvedValue(deliveredOrder) },
        storeSettings: { findUnique: vi.fn().mockResolvedValue({ returnsEnabled: true }) },
        returnRequest: {
          create: returnRequestCreate,
          findFirst: vi.fn().mockResolvedValue(null),
          findMany: vi.fn().mockResolvedValue([{ items: [{ orderItemId: 'oi_1', quantity: 1 }] }])
        }
      }),
      log: baseLog(),
      queues: baseQueues(),
      redis: { set: vi.fn() }
    } as unknown as FastifyInstance;
    const service = new OrdersService(fastify);
    const request = (quantity: number) =>
      service.createReturnRequest('user_1', 'order_1', { items: [{ orderItemId: 'oi_1', quantity }], reason: 'damaged' });

    await expect(request(2)).rejects.toMatchObject({
      code: 'VALIDATION_ERROR',
      statusCode: 400,
      message: 'You cannot return 2 of Rice. 1 can still be returned.'
    });
    expect(returnRequestCreate).not.toHaveBeenCalled();
    await expect(request(1)).resolves.toMatchObject({ id: 'rr_2' });
  });

  it('of two requests at the same moment, only the first is accepted', async () => {
    const returnRequestCreate = vi.fn();
    let open: { id: string; status: string } | null = null;
    const fastify = {
      prisma: inTx(
        {
          order: { findFirst: vi.fn().mockResolvedValue(deliveredOrder) },
          storeSettings: { findUnique: vi.fn().mockResolvedValue({ returnsEnabled: true }) },
          returnRequest: {
            create: returnRequestCreate,
            findFirst: vi.fn(async () => open),
            findMany: vi.fn().mockResolvedValue([])
          }
        },
        () => {
          open = { id: 'rr_first', status: 'REQUESTED' };
        }
      ),
      log: baseLog(),
      queues: baseQueues(),
      redis: { set: vi.fn() }
    } as unknown as FastifyInstance;
    await expect(
      new OrdersService(fastify).createReturnRequest('user_1', 'order_1', {
        items: [{ orderItemId: 'oi_1', quantity: 2 }],
        reason: 'damaged'
      })
    ).rejects.toMatchObject({ code: 'CONFLICT', statusCode: 409 });
    expect(returnRequestCreate).not.toHaveBeenCalled();
  });

  it('throws NOT_FOUND for unknown orderItemId', async () => {
    const fastify = {
      prisma: inTx({
        order: { findFirst: vi.fn().mockResolvedValue(deliveredOrder) },
        storeSettings: { findUnique: vi.fn().mockResolvedValue({ returnsEnabled: true }) },
        returnRequest: {
          findFirst: vi.fn().mockResolvedValue(null),
          findMany: vi.fn().mockResolvedValue([])
        }
      }),
      log: baseLog(),
      queues: baseQueues(),
      redis: { set: vi.fn() }
    } as unknown as FastifyInstance;
    const service = new OrdersService(fastify);
    await expect(
      service.createReturnRequest('user_1', 'order_1', { items: [{ orderItemId: 'oi_999', quantity: 1 }], reason: 'wrong item' })
    ).rejects.toMatchObject({ code: 'NOT_FOUND', statusCode: 404 });
  });

  it('creates return request with REQUESTED status for valid input', async () => {
    const returnRequestCreate = vi.fn().mockResolvedValue({
      id: 'rr_1',
      orderId: 'order_1',
      status: 'REQUESTED',
      reason: 'damaged',
      createdAt: new Date()
    });
    const fastify = {
      prisma: inTx({
        order: { findFirst: vi.fn().mockResolvedValue(deliveredOrder) },
        storeSettings: { findUnique: vi.fn().mockResolvedValue({ returnsEnabled: true }) },
        returnRequest: {
          create: returnRequestCreate,
          findFirst: vi.fn().mockResolvedValue(null),
          findMany: vi.fn().mockResolvedValue([])
        }
      }),
      log: baseLog(),
      queues: baseQueues(),
      redis: { set: vi.fn() }
    } as unknown as FastifyInstance;
    const service = new OrdersService(fastify);
    const result = await service.createReturnRequest('user_1', 'order_1', {
      items: [{ orderItemId: 'oi_1', quantity: 1 }],
      reason: 'damaged'
    });
    expect(result.status).toBe('REQUESTED');
    expect(result.orderId).toBe('order_1');
    expect(returnRequestCreate).toHaveBeenCalledOnce();
  });

  it('rejects new requests when the merchant has disabled returns', async () => {
    const returnRequestCreate = vi.fn();
    const fastify = {
      prisma: inTx({
        order: { findFirst: vi.fn().mockResolvedValue(deliveredOrder) },
        storeSettings: { findUnique: vi.fn().mockResolvedValue({ returnsEnabled: false }) },
        returnRequest: {
          create: returnRequestCreate,
          findFirst: vi.fn().mockResolvedValue(null),
          findMany: vi.fn().mockResolvedValue([])
        }
      }),
      log: baseLog(),
      queues: baseQueues(),
      redis: { set: vi.fn() }
    } as unknown as FastifyInstance;
    const service = new OrdersService(fastify);
    await expect(
      service.createReturnRequest('user_1', 'order_1', {
        items: [{ orderItemId: 'oi_1', quantity: 1 }],
        reason: 'damaged'
      })
    ).rejects.toMatchObject({ code: 'VALIDATION_ERROR', statusCode: 400 });
    expect(returnRequestCreate).not.toHaveBeenCalled();
  });

  it('throws 409 CONFLICT when an open return already exists for the order', async () => {
    const returnRequestCreate = vi.fn();
    const fastify = {
      prisma: inTx({
        order: { findFirst: vi.fn().mockResolvedValue(deliveredOrder) },
        storeSettings: { findUnique: vi.fn().mockResolvedValue({ returnsEnabled: true }) },
        returnRequest: {
          create: returnRequestCreate,
          findFirst: vi.fn().mockResolvedValue({ id: 'rr_open', status: 'REQUESTED' })
        }
      }),
      log: baseLog(),
      queues: baseQueues(),
      redis: { set: vi.fn() }
    } as unknown as FastifyInstance;
    const service = new OrdersService(fastify);
    await expect(
      service.createReturnRequest('user_1', 'order_1', {
        items: [{ orderItemId: 'oi_1', quantity: 1 }],
        reason: 'damaged'
      })
    ).rejects.toMatchObject({ code: 'CONFLICT', statusCode: 409 });
    expect(returnRequestCreate).not.toHaveBeenCalled();
  });
});

describe('OrdersService admin return-request operations', () => {
  beforeEach(() => vi.clearAllMocks());

  const outboxCreate = vi.fn(async (_args: { data: { queueName: string; jobName: string; payload: unknown } }) => undefined);
  /** The decision and its message are saved in one transaction. */
  const inTransaction = (delegates: Record<string, unknown>) => {
    const prisma = {
      ...delegates,
      outboxMessage: { create: outboxCreate },
      $transaction: async (run: (tx: unknown) => Promise<unknown>) => run(prisma)
    };
    return prisma;
  };

  it('rejects invalid status transitions (terminal states are immutable)', async () => {
    const returnRequestUpdate = vi.fn();
    const fastify = {
      prisma: inTransaction({
        returnRequest: {
          findUnique: vi.fn().mockResolvedValue({ id: 'rr_1', orderId: 'order_1', status: 'REJECTED' }),
          updateMany: returnRequestUpdate
        }
      }),
      log: baseLog(),
      queues: baseQueues(),
      redis: { set: vi.fn() }
    } as unknown as FastifyInstance;
    const service = new OrdersService(fastify);
    await expect(
      service.adminUpdateReturnRequest('admin_1', 'rr_1', { status: 'APPROVED' })
    ).rejects.toMatchObject({ code: 'INVALID_STATUS_TRANSITION', statusCode: 409 });
    expect(returnRequestUpdate).not.toHaveBeenCalled();
  });

  it('notifies the customer via multi-channel routing when the return status changes', async () => {
    const fastify = {
      prisma: inTransaction({
        returnRequest: {
          findUnique: vi.fn().mockResolvedValue({ id: 'rr_1', orderId: 'order_1', status: 'REQUESTED' }),
          updateMany: vi.fn().mockResolvedValue({ count: 1 }),
          findUniqueOrThrow: vi.fn().mockResolvedValue({
            id: 'rr_1',
            orderId: 'order_1',
            status: 'APPROVED',
            adminNote: 'ok [admin:admin_1]',
            updatedAt: new Date()
          })
        },
        order: {
          findUnique: vi.fn().mockResolvedValue({
            orderNumber: 'ORD-K4MQ-2F9X',
            user: { email: 'c@example.com', phone: '9999999999' }
          })
        }
      }),
      log: baseLog(),
      queues: baseQueues(),
      redis: { set: vi.fn() }
    } as unknown as FastifyInstance;
    const service = new OrdersService(fastify);
    await service.adminUpdateReturnRequest('admin_1', 'rr_1', { status: 'APPROVED', adminNote: 'ok' });
    // send-primary honours the merchant's per-template channel toggles (email/WhatsApp/SMS)
    // and carries BOTH identifiers so any enabled channel can deliver.
    expect(outboxCreate).toHaveBeenCalledWith({
      data: expect.objectContaining({
        queueName: 'notifications',
        jobName: 'send-primary',
        jobId: expect.stringMatching(/^return-request-update-rr_1-APPROVED-\d+$/),
        payload: {
          email: 'c@example.com',
          phone: '9999999999',
          template: 'ReturnRequestUpdate',
          data: {
            orderNumber: 'ORD-K4MQ-2F9X',
            orderId: 'ORD-K4MQ-2F9X',
            returnStatus: 'APPROVED',
            returnStatusLine: expect.stringContaining('approved'),
            note: 'ok'
          }
        }
      })
    });
  });

  it.each([
    ['the stored note when the request leaves it out', { stored: 'Bring the box [admin:admin_9]', sent: undefined, mailed: 'Bring the box' }],
    ['no note once it was cleared', { stored: 'Bring the box [admin:admin_9]', sent: '', mailed: undefined }],
    ['no note when none was ever written', { stored: 'Updated by admin [admin:admin_9]', sent: undefined, mailed: undefined }]
  ])('mails %s (F7-3)', async (_name, { stored, sent, mailed }) => {
    const row = { id: 'rr_1', orderId: 'order_1', adminNote: stored, updatedAt: new Date() };
    const service = new OrdersService({
      prisma: inTransaction({
        returnRequest: {
          findUnique: vi.fn().mockResolvedValue({ ...row, status: 'REQUESTED' }),
          updateMany: vi.fn().mockResolvedValue({ count: 1 }),
          findUniqueOrThrow: vi.fn().mockResolvedValue({ ...row, status: 'APPROVED' })
        },
        order: { findUnique: vi.fn().mockResolvedValue({ orderNumber: 'ORD-1', user: { email: 'c@example.com', phone: null } }) }
      }),
      log: baseLog(),
      queues: baseQueues(),
      redis: { set: vi.fn() }
    } as unknown as FastifyInstance);
    await service.adminUpdateReturnRequest('admin_1', 'rr_1', {
      status: 'APPROVED',
      ...(sent === undefined ? {} : { adminNote: sent })
    });
    const message = outboxCreate.mock.calls[0]![0].data.payload as { data: { note?: string } };
    expect(message.data.note).toBe(mailed);
  });

  it.each([
    ['ok [admin:admin_1]', 'ok [admin:admin_2]'],
    ['ok [admin:admin_1] [admin:admin_1]', 'ok [admin:admin_2]'],
    ['Updated by admin [admin:admin_1]', 'Updated by admin [admin:admin_2]'],
    ['[admin:admin_1]', 'Updated by admin [admin:admin_2]'],
    ['ok', 'ok [admin:admin_2]']
  ])('saving the note "%s" again stores one admin tag', async (submitted, stored) => {
    const updateMany = vi.fn(async (_args: { data: { adminNote: string } }) => ({ count: 1 }));
    const service = new OrdersService({
      prisma: inTransaction({
        returnRequest: {
          findUnique: vi.fn().mockResolvedValue({ id: 'rr_1', orderId: 'order_1', status: 'APPROVED' }),
          updateMany,
          findUniqueOrThrow: vi.fn(async () => ({
            id: 'rr_1',
            orderId: 'order_1',
            status: 'APPROVED',
            updatedAt: new Date()
          }))
        },
        order: { findUnique: vi.fn().mockResolvedValue({ orderNumber: 'ORD-1', user: { email: 'c@example.com' } }) }
      }),
      log: baseLog(),
      queues: baseQueues(),
      redis: { set: vi.fn() }
    } as unknown as FastifyInstance);

    await service.adminUpdateReturnRequest('admin_2', 'rr_1', { status: 'APPROVED', adminNote: submitted });

    expect(updateMany.mock.calls[0]?.[0].data.adminNote).toBe(stored);
  });

  it.each([
    ['left out', undefined, 'Refund by UPI [admin:admin_1]', 'Refund by UPI [admin:admin_2]'],
    ['left out while none is stored', undefined, null, 'Updated by admin [admin:admin_2]'],
    ['sent empty', '', 'Refund by UPI [admin:admin_1]', 'Updated by admin [admin:admin_2]']
  ])('a note that is %s keeps or clears the stored one (B5-5)', async (_label, adminNote, before, after) => {
    const row = { id: 'rr_1', orderId: 'order_1', status: 'REQUESTED', adminNote: before as string | null, updatedAt: new Date() };
    const service = new OrdersService({
      prisma: inTransaction({
        returnRequest: {
          findUnique: vi.fn(async () => ({ ...row })),
          updateMany: vi.fn(async ({ data }: { data: Partial<typeof row> }) => ({ count: Object.assign(row, data) ? 1 : 0 })),
          findUniqueOrThrow: vi.fn(async () => ({ ...row }))
        },
        order: { findUnique: vi.fn().mockResolvedValue({ orderNumber: 'ORD-1', user: { email: 'c@example.com' } }) }
      }),
      log: baseLog(),
      queues: baseQueues(),
      redis: { set: vi.fn() }
    } as unknown as FastifyInstance);
    await service.adminUpdateReturnRequest('admin_2', 'rr_1', {
      status: 'APPROVED',
      ...(adminNote !== undefined ? { adminNote } : {})
    });
    expect(row).toMatchObject({ status: 'APPROVED', adminNote: after });
  });

  it('throws NOT_FOUND when admin updates missing return request', async () => {
    const fastify = {
      prisma: {
        returnRequest: {
          findUnique: vi.fn().mockResolvedValue(null)
        }
      },
      log: baseLog(),
      queues: baseQueues(),
      redis: { set: vi.fn() }
    } as unknown as FastifyInstance;

    const service = new OrdersService(fastify);
    await expect(
      service.adminUpdateReturnRequest('admin_1', 'rr_missing', { status: 'APPROVED' })
    ).rejects.toMatchObject({ code: 'NOT_FOUND', statusCode: 404 });
  });

  it('updates return request status with admin attribution', async () => {
    const returnRequestUpdate = vi.fn().mockResolvedValue({ count: 1 });
    const stored = vi.fn().mockResolvedValue({
      id: 'rr_1',
      orderId: 'order_1',
      status: 'APPROVED',
      adminNote: 'approved [admin:admin_1]',
      updatedAt: new Date()
    });
    const fastify = {
      prisma: inTransaction({
        returnRequest: {
          findUnique: vi.fn().mockResolvedValue({ id: 'rr_1', orderId: 'order_1', status: 'REQUESTED' }),
          updateMany: returnRequestUpdate,
          findUniqueOrThrow: stored
        },
        order: { findUnique: vi.fn().mockResolvedValue({ orderNumber: 'ORD-1', user: { email: 'c@example.com' } }) }
      }),
      log: baseLog(),
      queues: baseQueues(),
      redis: { set: vi.fn() }
    } as unknown as FastifyInstance;

    const service = new OrdersService(fastify);
    const result = await service.adminUpdateReturnRequest('admin_1', 'rr_1', {
      status: 'APPROVED',
      adminNote: 'approved'
    });

    expect(result.status).toBe('APPROVED');
    expect(returnRequestUpdate).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: 'rr_1', status: 'REQUESTED' },
        data: expect.objectContaining({
          status: 'APPROVED',
          adminNote: expect.stringContaining('[admin:admin_1]')
        })
      })
    );
  });

  it('refuses to save over a return that another admin settled meanwhile', async () => {
    const service = new OrdersService({
      prisma: inTransaction({
        returnRequest: {
          findUnique: vi.fn().mockResolvedValue({ id: 'rr_1', orderId: 'order_1', status: 'PICKED_UP' }),
          // The row is REFUNDED by now, so nothing matches the status that was read.
          updateMany: vi.fn().mockResolvedValue({ count: 0 }),
          update: vi.fn().mockResolvedValue({ id: 'rr_1', orderId: 'order_1', status: 'PICKED_UP', updatedAt: new Date() })
        },
        order: { findUnique: vi.fn().mockResolvedValue({ orderNumber: 'ORD-1', user: { email: 'c@example.com' } }) }
      }),
      log: baseLog(),
      queues: baseQueues(),
      redis: { set: vi.fn() }
    } as unknown as FastifyInstance);

    await expect(
      service.adminUpdateReturnRequest('admin_1', 'rr_1', { status: 'PICKED_UP', adminNote: 'late note' })
    ).rejects.toMatchObject({ code: 'CONFLICT', statusCode: 409 });
    expect(outboxCreate).not.toHaveBeenCalled();
  });

  it('lists return requests with mapped customer payload', async () => {
    const fastify = {
      prisma: {
        returnRequest: {
          findMany: vi.fn().mockResolvedValue([
            {
              id: 'rr_1',
              orderId: 'order_1',
              order: { orderNumber: 'ORD-2026-00001' },
              userId: 'user_1',
              user: { email: 'user@example.com', firstName: 'Ada', lastName: 'Lovelace' },
              status: 'REQUESTED',
              reason: 'damaged',
              createdAt: new Date()
            }
          ]),
          count: vi.fn().mockResolvedValue(1)
        }
      },
      log: baseLog(),
      queues: baseQueues(),
      redis: { set: vi.fn() }
    } as unknown as FastifyInstance;

    const service = new OrdersService(fastify);
    const result = await service.adminListReturnRequests({ status: 'REQUESTED', page: 1, limit: 20 });

    expect(result.total).toBe(1);
    expect(result.items[0]).toEqual(
      expect.objectContaining({
        id: 'rr_1',
        orderId: 'order_1',
        orderNumber: 'ORD-2026-00001',
        userId: 'user_1',
        customerEmail: 'user@example.com',
        customerName: 'Ada Lovelace',
        status: 'REQUESTED',
        reason: 'damaged'
      })
    );
  });
});

// ---------------------------------------------------------------------------
// cancelMyOrder — cancellation window enforcement
// ---------------------------------------------------------------------------

describe('OrdersService cancelMyOrder — cancellation window', () => {
  beforeEach(() => vi.clearAllMocks());

  function buildCancelFastify(createdAt: Date, windowHours: number) {
    const tx = {
      $queryRaw: vi.fn().mockResolvedValue([]),
      order: {
        findFirst: vi.fn().mockResolvedValue({
          id: 'order_1',
          userId: 'user_1',
          status: OrderStatus.CONFIRMED,
          createdAt,
          payment: null,
          items: [{ variantId: 'variant_1', quantity: 1 }]
        }),
        update: vi.fn().mockResolvedValue({ id: 'order_1', status: OrderStatus.CANCELLED }),
        findUniqueOrThrow: vi.fn().mockResolvedValue({
          id: 'order_1', orderNumber: 'ORD-2026-00001', userId: 'user_1',
          status: OrderStatus.CANCELLED,
          shippingAddress: {}, subtotal: 0, shippingCharge: 0, discountAmount: 0, total: 0,
          notes: null, createdAt, updatedAt: new Date(),
          items: [], statusHistory: [], payment: null, shipment: null, creditNotes: [], invoice: null, customer: null
        })
      },
      storeSettings: {
        findUnique: vi.fn().mockResolvedValue({ cancellationWindowHours: windowHours })
      },
      orderStatusHistory: { create: vi.fn().mockResolvedValue(undefined), findFirst: vi.fn().mockResolvedValue(null) },
      inventory: {
        updateMany: vi.fn().mockResolvedValue({ count: 1 }),
        findUnique: vi
          .fn()
          .mockResolvedValue({ quantity: 5, lowStockThreshold: 0, lowStockAlerted: false })
      },
      inventoryAdjustment: { findUnique: async () => null, create: vi.fn().mockResolvedValue({ id: 'adj_1' }) },
      couponUsage: {
        findMany: vi.fn().mockResolvedValue([]),
        delete: vi.fn().mockResolvedValue(undefined)
      }
    };
    return {
      fastify: {
        prisma: {
          $transaction: vi.fn().mockImplementation(async (fn: (t: typeof tx) => Promise<unknown>) => fn(tx))
        },
        log: baseLog(),
        queues: baseQueues(),
        redis: { set: vi.fn() }
      } as unknown as FastifyInstance,
      tx
    };
  }

  it('allows cancellation within the window', async () => {
    const recentlyCreated = new Date(Date.now() - 30 * 60 * 1000); // 30 min ago
    const { fastify, tx } = buildCancelFastify(recentlyCreated, 24);
    const service = new OrdersService(fastify);
    await service.cancelMyOrder('user_1', 'order_1', { reason: 'changed mind' });
    expect(tx.order.update).toHaveBeenCalledOnce();
  });

  it('rejects cancellation after window expires', async () => {
    const oldOrder = new Date(Date.now() - 25 * 60 * 60 * 1000); // 25 hours ago
    const { fastify } = buildCancelFastify(oldOrder, 24);
    const service = new OrdersService(fastify);
    await expect(
      service.cancelMyOrder('user_1', 'order_1', { reason: 'changed mind' })
    ).rejects.toMatchObject({ code: 'INVALID_STATUS_TRANSITION', statusCode: 409 });
  });

  it('respects custom window from store settings', async () => {
    const twoHoursAgo = new Date(Date.now() - 2 * 60 * 60 * 1000);
    const { fastify, tx } = buildCancelFastify(twoHoursAgo, 3); // 3-hour window
    const service = new OrdersService(fastify);
    await service.cancelMyOrder('user_1', 'order_1', { reason: 'changed mind' });
    expect(tx.order.update).toHaveBeenCalledOnce();
  });

  it('rejects if window is 1h and order is 2h old', async () => {
    const twoHoursAgo = new Date(Date.now() - 2 * 60 * 60 * 1000);
    const { fastify } = buildCancelFastify(twoHoursAgo, 1);
    const service = new OrdersService(fastify);
    await expect(
      service.cancelMyOrder('user_1', 'order_1', { reason: 'changed mind' })
    ).rejects.toMatchObject({ code: 'INVALID_STATUS_TRANSITION', statusCode: 409 });
  });
});
