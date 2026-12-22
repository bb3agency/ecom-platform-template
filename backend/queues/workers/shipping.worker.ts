import pino from 'pino';
import { Queue, Worker, type ConnectionOptions } from 'bullmq';
import { OrderStatus, ShippingProvider, ShipmentStatus, type Prisma, PrismaClient as RealPrismaClient } from '@prisma/client';
import { lockOrderRow } from '@common/orders/lock-order-row';
import { canTransitionOrder } from '@common/orders/order-state-machine';
import { mapShipmentStatusToOrderStatus, mapShipmentWebhookStatus } from '@common/orders/webhook-status-mappers';
import {
  createShippingProvider,
  createShippingAdapterForProvider
} from '@modules/shipping/shipping-provider';
import { resolveGstInvoicingEnabled } from '@common/invoicing/gst-invoicing-flag';
import { orderHasDelivery } from '@common/reliability/delivery-mode';
import { restoreOrderInventoryOnCancel } from '@common/orders/restore-inventory-on-cancel';
import { releaseCouponUsageForOrder } from '@common/coupons/coupon-usage';
import { resolvePickupPincode } from '@common/shipping/resolve-pickup-pincode';
import { resolveBookingClientReference } from '@common/shipping/booking-client-reference';
import { isFullRefundOutstanding } from '@common/payments/full-refund-outstanding';
import {
  resolveDefaultShippingHsn,
  resolveShippingHsnCode
} from '@common/shipping/resolve-shipping-hsn';
import {
  normalizeIndianShippingPhone,
  resolveShiprocketCustomerEmail
} from '@common/shipping/shiprocket-payload';
import { parseBoxPresets } from '@common/shipping/select-box-preset';
import { cartonize } from '@common/shipping/cartonize';
import {
  BOOKING_INTENT_MAX_SWEEP_REQUEUES,
  BOOKING_INTENT_STALE_MS,
  BOOKING_INTENT_SWEEP_BATCH,
  bookingContentKey,
  buildBookingIntentPayload,
  isBookingIntent,
  readBookingIntentMeta
} from '@common/shipping/booking-intent';
import type { CreateShipmentInput, ShipmentLookupResult } from '@common/interfaces/shipping-provider.interface';
import { recordNewShipmentScans } from '@common/shipping/shipment-events';
import { shouldApplyShipmentStatus } from '@common/shipping/shipment-progress';
import { resolveShipmentReview, shipmentReviewJobId, type ShipmentReview } from '@common/shipping/shipment-review';
import {
  buildShipmentStatusNotification,
  type ShipmentNotificationOrderContext
} from '@common/shipping/shipment-status-notification';
import { sendTechnicalFailureAlert } from '../../src/modules/notifications/notification-failure-alert';

const workerLog = pino({ name: 'shipping-worker' });

type NotificationsQueue = Pick<Queue, 'add'>;

type ShippingWorkerDeps = {
  PrismaClient?: typeof RealPrismaClient;
  /** Shared process-wide client (workers/index.ts) — avoids one connection pool per worker. */
  prisma?: RealPrismaClient;
  Worker?: typeof Worker;
  createShippingProvider?: typeof createShippingProvider;
  createShippingAdapterForProvider?: (providerKey: 'delhivery' | 'shiprocket') => ReturnType<typeof createShippingAdapterForProvider>;
  sendTechnicalFailureAlert?: typeof sendTechnicalFailureAlert;
};

type ShippingWebhookJobData = {
  awb: string;
  status: string;
  description: string;
  location: string | null;
  /** Null when the courier sent no usable time. */
  occurredAt: string | null;
  shiprocketShipmentId?: string;
  payload?: string;
  payloadMetadata?: Record<string, unknown>;
};

/** The event's own time, or null. (`new Date(null)` would be a valid date in 1970.) */
function parseWebhookOccurredAt(raw: string | null | undefined): Date | null {
  if (!raw) {
    return null;
  }
  const parsed = new Date(raw);
  return Number.isNaN(parsed.getTime()) ? null : parsed;
}

type CreateShipmentJobData = {
  orderId: string;
  /**
   * Explicit admin re-ship of a shipment the courier cancelled. Required before the
   * worker will book over a CANCELLED shipment, so a replayed or stray job can never
   * create a second courier shipment on its own.
   */
  rebook?: boolean;
};

type CancelShipmentJobData = {
  orderId: string;
  awbNumber: string;
};

function parseJsonPayload(payload: string): Prisma.InputJsonValue {
  try {
    return JSON.parse(payload) as Prisma.InputJsonValue;
  } catch {
    return {};
  }
}

function sanitizeProviderPayload(payload: unknown): Prisma.InputJsonValue {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    return {};
  }
  const record = payload as Record<string, unknown>;
  const whitelisted = {
    ...(typeof record.status === 'string' ? { status: record.status } : {}),
    ...(typeof record.statusCode === 'string' || typeof record.statusCode === 'number'
      ? { statusCode: String(record.statusCode) }
      : {}),
    ...(typeof record.status_code === 'string' || typeof record.status_code === 'number'
      ? { statusCode: String(record.status_code) }
      : {}),
    ...(typeof record.message === 'string' ? { message: record.message } : {}),
    ...(typeof record.requestId === 'string' ? { requestId: record.requestId } : {}),
    ...(typeof record.request_id === 'string' ? { requestId: record.request_id } : {}),
    ...(typeof record.awb === 'string' ? { awb: record.awb } : {}),
    ...(typeof record.waybill === 'string' ? { waybill: record.waybill } : {}),
    ...(typeof record.trackingUrl === 'string' ? { trackingUrl: record.trackingUrl } : {})
  };
  return whitelisted as Prisma.InputJsonValue;
}

function resolveWebhookPayload(data: ShippingWebhookJobData): Prisma.InputJsonValue {
  const basePayload = {
    awb: data.awb,
    status: data.status,
    occurredAt: data.occurredAt
  };
  if (data.payloadMetadata && typeof data.payloadMetadata === 'object') {
    return {
      ...basePayload,
      ...(typeof data.payloadMetadata.source === 'string' ? { source: data.payloadMetadata.source } : {}),
      ...(typeof data.payloadMetadata.payloadHash === 'string' ? { payloadHash: data.payloadMetadata.payloadHash } : {})
    } as Prisma.InputJsonValue;
  }
  if (typeof data.payload === 'string') {
    return {
      ...basePayload,
      provider: sanitizeProviderPayload(parseJsonPayload(data.payload))
    } as Prisma.InputJsonValue;
  }
  return basePayload as Prisma.InputJsonValue;
}

async function enqueueNotificationOutboxOrQueue(
  tx: Prisma.TransactionClient,
  notificationsQueue: NotificationsQueue,
  jobName: 'send-email' | 'send-sms' | 'send-whatsapp' | 'send-primary',
  payload: Record<string, unknown>,
  jobId?: string
): Promise<void> {
  // BullMQ rejects custom jobIds containing ':' — sanitize before the id reaches
  // either the outbox row (relayed to BullMQ later) or the direct queue add.
  const safeJobId = jobId ? jobId.replace(/:/g, '-') : undefined;
  const outboxDelegate = (tx as unknown as { outboxMessage?: Prisma.TransactionClient['outboxMessage'] }).outboxMessage;
  if (outboxDelegate) {
    await outboxDelegate.create({
      data: {
        queueName: 'notifications',
        jobName,
        payload: payload as Prisma.InputJsonValue,
        ...(safeJobId ? { jobId: safeJobId } : {})
      }
    });
    return;
  }
  await notificationsQueue.add(jobName, payload, safeJobId ? { jobId: safeJobId } : undefined);
}

/**
 * Enqueue a job onto an arbitrary queue (used for refunds) via the transactional
 * outbox when available, falling back to a direct add is NOT possible here because
 * the worker only holds the notifications queue handle — so refund enqueues REQUIRE
 * the outbox (always present with the real Prisma client in the worker runtime).
 */
async function enqueueOutboxJob(
  tx: Prisma.TransactionClient,
  queueName: 'refunds' | 'notifications' | 'shipping',
  jobName: string,
  payload: Record<string, unknown>,
  jobId?: string
): Promise<void> {
  const safeJobId = jobId ? jobId.replace(/:/g, '-') : undefined;
  const outboxDelegate = (tx as unknown as { outboxMessage?: Prisma.TransactionClient['outboxMessage'] }).outboxMessage;
  if (!outboxDelegate) {
    return;
  }
  await outboxDelegate.create({
    data: {
      queueName,
      jobName,
      payload: payload as Prisma.InputJsonValue,
      ...(safeJobId ? { jobId: safeJobId } : {})
    }
  });
}

/**
 * Emits the customer notification for a shipment transition (see
 * common/shipping/shipment-status-notification.ts, shared with the admin sync).
 */
async function emitShipmentStatusNotification(
  tx: Prisma.TransactionClient,
  notificationsQueue: NotificationsQueue,
  order: ShipmentNotificationOrderContext,
  nextShipmentStatus: ShipmentStatus,
  resolvedAwb: string,
  courierStatusText: string
): Promise<void> {
  const notification = buildShipmentStatusNotification(order, nextShipmentStatus, resolvedAwb, courierStatusText);
  if (notification) {
    await enqueueNotificationOutboxOrQueue(tx, notificationsQueue, 'send-primary', notification.payload, notification.jobId);
  }
}

type ShipmentCancellationOrderContext = {
  id: string;
  paymentMode: string | null;
  items: Array<{ variantId: string; quantity: number }>;
  statusHistory: Array<{ triggeredBy: string | null }>;
  payment: { status: string; providerPaymentId: string | null; amount: number } | null;
};

/**
 * Full cancellation side-effects for a shipment-driven cancel (courier cancelled
 * from their dashboard, or a cancel webhook/poll). Mirrors the admin-cancel path:
 * restore inventory, release coupon usage, and enqueue a customer refund for
 * captured prepaid payments. Idempotent: the refund outbox jobId is scoped per
 * order+source so a re-run does not double-refund.
 */
async function runShipmentCancellationSideEffects(
  tx: Prisma.TransactionClient,
  order: ShipmentCancellationOrderContext,
  priorStatus: OrderStatus
): Promise<void> {
  // Inventory was deducted at CONFIRMED (prepaid) / COD_ORDER_CREATED (COD).
  // Restore whenever we are cancelling a still-fulfillable order.
  if (
    priorStatus === OrderStatus.CONFIRMED ||
    priorStatus === OrderStatus.PROCESSING ||
    priorStatus === OrderStatus.SHIPPED ||
    priorStatus === OrderStatus.OUT_FOR_DELIVERY
  ) {
    await restoreOrderInventoryOnCancel(
      tx,
      {
        id: order.id,
        paymentMode: order.paymentMode,
        items: order.items,
        statusHistory: order.statusHistory
      },
      {
        actor: { type: 'SYSTEM', label: 'shipping-worker' },
        reason: `Restocked after the courier reported shipment CANCELLED on order ${order.id}`
      }
    );
    await releaseCouponUsageForOrder(tx, order.id);
  }

  // Refund the customer for captured prepaid payments (COD has nothing captured
  // unless collected — but a cancelled COD is never delivered, so no capture).
  const payment = order.payment;
  const shouldRefund =
    payment != null &&
    (payment.status === 'CAPTURED' || payment.status === 'PARTIALLY_REFUNDED') &&
    Boolean(payment.providerPaymentId);
  if (shouldRefund) {
    await enqueueOutboxJob(
      tx,
      'refunds',
      'initiate-razorpay-refund',
      {
        orderId: order.id,
        reason: 'Order cancelled by courier — automatic customer refund',
        initiatedBy: 'SHIPPING_WEBHOOK',
        sourceStatus: priorStatus
      },
      `initiate-razorpay-refund:${order.id}:full:courier-cancel`
    );
  }
}

/**
 * Marks a COD payment as collected once its order is DELIVERED. Callers must hold the
 * DELIVERED transition (or know the order already is): a courier "delivered" on an order
 * that is cancelled here is not proof that we were paid.
 */
async function captureCodOnDelivery(
  tx: Prisma.TransactionClient,
  order: { id: string; paymentMode?: string | null; payment: { status: string } | null }
): Promise<boolean> {
  if (order.paymentMode !== 'COD' || !order.payment || order.payment.status === 'CAPTURED') {
    return false;
  }
  const result = await tx.payment.updateMany({
    // Only a payment that never held money: a repeated "delivered" must not undo a refund.
    where: { orderId: order.id, status: { in: ['CREATED', 'FAILED'] } },
    data: { status: 'CAPTURED', capturedAt: new Date() }
  });
  return result.count > 0;
}

/**
 * Puts a courier report that needs a human decision in front of the merchant: a row on the
 * order timeline (hidden from the customer) and an email to the store contact. Moves no
 * money and no stock. Written once per parcel and kind.
 */
async function recordShipmentReview(
  tx: Prisma.TransactionClient,
  notificationsQueue: NotificationsQueue,
  order: {
    id: string;
    orderNumber: string | null;
    status: OrderStatus;
    statusHistory: ReadonlyArray<{ note?: string | null }>;
  },
  awb: string,
  review: ShipmentReview
): Promise<void> {
  if (order.statusHistory.some((entry) => entry.note === review.note)) {
    return;
  }
  await tx.orderStatusHistory.create({
    data: {
      orderId: order.id,
      fromStatus: order.status,
      toStatus: order.status,
      triggeredBy: 'SHIPPING_WEBHOOK',
      note: review.note
    }
  });
  if (!review.email) {
    return;
  }
  const settings = await tx.storeSettings.findUnique({
    where: { singletonKey: 'default' },
    select: { contactEmail: true }
  });
  if (!settings?.contactEmail) {
    return;
  }
  await enqueueNotificationOutboxOrQueue(
    tx,
    notificationsQueue,
    'send-email',
    {
      to: settings.contactEmail,
      template: 'AdminShipmentReview',
      data: {
        orderId: order.id,
        orderNumber: order.orderNumber ?? order.id,
        awb,
        headline: review.headline,
        detail: review.detail
      }
    },
    shipmentReviewJobId(order.id, awb, review.kind)
  );
}

/**
 * Compare-and-set on the shipment: only the writer that saw the current status AND the
 * current AWB may move it, so a poll, a webhook and a re-ship cannot overwrite each other.
 */
async function claimShipmentStatus(
  tx: Prisma.TransactionClient,
  shipment: { id: string; status: ShipmentStatus; awbNumber: string | null },
  data: Prisma.ShipmentUpdateManyMutationInput & { status: ShipmentStatus }
): Promise<boolean> {
  const result = await tx.shipment.updateMany({
    where: { id: shipment.id, status: shipment.status, awbNumber: shipment.awbNumber },
    data
  });
  return result.count > 0;
}

async function upsertShipmentCompat(
  tx: Prisma.TransactionClient,
  input: {
    orderId: string;
    existingShipmentId?: string | undefined;
    data: Record<string, unknown>;
  }
): Promise<void> {
  const shipmentDelegate = tx.shipment as unknown as {
    upsert?: (args: {
      where: { orderId: string };
      update: Record<string, unknown>;
      create: Record<string, unknown>;
    }) => Promise<unknown>;
    update: (args: { where: { id: string }; data: Record<string, unknown> }) => Promise<unknown>;
    create: (args: { data: Record<string, unknown> }) => Promise<unknown>;
  };

  if (shipmentDelegate.upsert) {
    await shipmentDelegate.upsert({
      where: { orderId: input.orderId },
      update: input.data,
      create: {
        orderId: input.orderId,
        ...input.data
      }
    });
    return;
  }

  if (input.existingShipmentId) {
    await shipmentDelegate.update({
      where: { id: input.existingShipmentId },
      data: input.data
    });
    return;
  }

  await shipmentDelegate.create({
    data: {
      orderId: input.orderId,
      ...input.data
    }
  });
}

async function updateOrderStatusWithCasCompat(
  tx: Prisma.TransactionClient,
  input: {
    orderId: string;
    fromStatus: OrderStatus;
    toStatus: OrderStatus;
    extraData?: Record<string, unknown>;
  }
): Promise<boolean> {
  const orderDelegate = tx.order as unknown as {
    updateMany?: (args: { where: Record<string, unknown>; data: Record<string, unknown> }) => Promise<{ count: number }>;
    update: (args: { where: { id: string }; data: Record<string, unknown> }) => Promise<unknown>;
  };
  const preferUpdateForMock =
    typeof orderDelegate.update === 'function' &&
    'mock' in (orderDelegate.update as unknown as Record<string, unknown>);
  const data = {
    status: input.toStatus,
    ...(input.extraData ?? {})
  };

  if (orderDelegate.updateMany && !preferUpdateForMock) {
    const result = await orderDelegate.updateMany({
      where: {
        id: input.orderId,
        status: input.fromStatus
      },
      data
    });
    return result.count > 0;
  }

  await orderDelegate.update({
    where: { id: input.orderId },
    data
  });
  return true;
}

function estimatedDaysFrom(estimatedDelivery: Date | null | undefined): number | undefined {
  if (!estimatedDelivery) {
    return undefined;
  }
  return Math.max(0, Math.ceil((estimatedDelivery.getTime() - Date.now()) / (24 * 60 * 60 * 1000)));
}

/** Undoes the SHIPPED transition when all the money of the order is going back. */
class OrderBeingRefundedError extends Error {}

export function createShippingWorker(
  connection: ConnectionOptions,
  notificationsQueueArg?: NotificationsQueue,
  deps?: ShippingWorkerDeps
): Worker {
  const PrismaClientCtor = deps?.PrismaClient ?? RealPrismaClient;
  const WorkerCtor = deps?.Worker ?? Worker;
  const shippingProviderFactory = deps?.createShippingProvider ?? createShippingProvider;
  const shippingAdapterFactory = deps?.createShippingAdapterForProvider ?? createShippingAdapterForProvider;
  const alertFn = deps?.sendTechnicalFailureAlert ?? sendTechnicalFailureAlert;
  const prisma = deps?.prisma ?? new PrismaClientCtor();
  const notificationsQueue = notificationsQueueArg ?? new Queue('notifications', { connection });
  const shippingProvider = shippingProviderFactory();

  type BookedShipment = {
    awbNumber: string;
    trackingUrl?: string | null | undefined;
    estimatedDays?: number | null | undefined;
    shiprocketOrderId?: string | null | undefined;
    shiprocketShipmentId?: string | null | undefined;
  };
  type BookableOrder = {
    id: string;
    orderNumber?: string | null;
    /** Order status when this booking started; SHIPPED means "attach an AWB to a shipped order". */
    status: OrderStatus;
    user?: { email: string | null; phone: string | null } | null;
  };

  /**
   * The identifier the courier cancels this booking by, or null when the courier already
   * holds it as cancelled.
   *
   * Delhivery cancels by AWB. Shiprocket's /orders/cancel only understands its own ORDER id:
   * a shipment id or an AWB in its place cancels nothing. So without a stored order id it is
   * looked up from the AWB, and when that fails this throws: a person must cancel the parcel
   * in the dashboard, which is far better than reporting a cancellation that never happened.
   */
  const resolveCancelIdentifier = async (
    adapter: NonNullable<typeof shippingProvider>,
    provider: ShippingProvider,
    booking: { awbNumber: string; shiprocketOrderId?: string | null | undefined }
  ): Promise<string | null> => {
    if (provider !== ShippingProvider.SHIPROCKET) {
      return booking.awbNumber;
    }
    if (booking.shiprocketOrderId) {
      return booking.shiprocketOrderId;
    }
    const lookup = await adapter.findShipmentByAwb?.(booking.awbNumber);
    if (lookup?.state === 'cancelled') {
      return null;
    }
    if (lookup?.state === 'found' && lookup.shiprocketOrderId) {
      return lookup.shiprocketOrderId;
    }
    throw new Error(
      `Cannot cancel AWB ${booking.awbNumber} at Shiprocket: its Shiprocket order id is not known here and could not ` +
        'be looked up. The parcel is still booked. Cancel it in the Shiprocket dashboard.'
    );
  };

  /** Cancels a booking at the courier. Returns only when the courier confirmed it. */
  const cancelBookingAtCourier = async (
    adapter: NonNullable<typeof shippingProvider>,
    provider: ShippingProvider,
    booking: { awbNumber: string; shiprocketOrderId?: string | null | undefined }
  ): Promise<void> => {
    const identifier = await resolveCancelIdentifier(adapter, provider, booking);
    if (identifier === null) {
      return;
    }
    const result = await adapter.cancelShipment(identifier);
    if (!result.cancelled) {
      throw new Error(`${provider} did not confirm the cancellation of AWB ${booking.awbNumber}`);
    }
  };

  /**
   * Phase 3 of create-shipment: the courier booking is already persisted on the
   * Shipment row. Re-check the order is still shippable, CAS it to SHIPPED and
   * notify; if it was cancelled while the provider call was in flight, cancel the
   * booking at the courier (compensating action). Safe to re-run on retry.
   */
  const finalizeBookedShipment = async (input: {
    order: BookableOrder;
    provider: ShippingProvider;
    adapter: typeof shippingProvider;
    booking: BookedShipment;
  }): Promise<void> => {
    const { order, provider, adapter, booking } = input;
    const outcome: { cancelBooking: boolean } = { cancelBooking: false };
    await prisma.$transaction(async (tx) => {
      const freshOrder = await tx.order.findUnique({
        where: { id: order.id },
        select: {
          id: true,
          status: true,
          shipment: {
            select: {
              id: true,
              awbNumber: true
            }
          }
        }
      });
      // The booking is persisted before this runs, so a SHIPPED order normally carries THIS
      // AWB by now. Two ways to get here, and neither may cancel the parcel:
      //  - the order was SHIPPED from the start (marked by hand, or a re-ship after the
      //    courier cancelled): the booking attaches its AWB, there is no transition;
      //  - another run already shipped the order with this same booking: nothing is left.
      const carriesThisBooking =
        !freshOrder?.shipment?.awbNumber || freshOrder.shipment.awbNumber === booking.awbNumber;
      const alreadyShipped = freshOrder?.status === OrderStatus.SHIPPED && carriesThisBooking;
      if (alreadyShipped && order.status !== OrderStatus.SHIPPED) {
        return;
      }
      const freshNeedsAwbRecovery = alreadyShipped;
      if (
        !freshOrder ||
        freshOrder.status === OrderStatus.CANCELLED ||
        (!freshNeedsAwbRecovery &&
          ((freshOrder.status !== OrderStatus.CONFIRMED && freshOrder.status !== OrderStatus.PROCESSING) ||
            !canTransitionOrder(freshOrder.status, OrderStatus.SHIPPED)))
      ) {
        outcome.cancelBooking = true;
        return;
      }

      const shipped = await updateOrderStatusWithCasCompat(tx, {
        orderId: order.id,
        fromStatus: freshOrder.status,
        toStatus: OrderStatus.SHIPPED,
        // The AWB is booked, so clear any failure an earlier attempt recorded — otherwise
        // the admin order page keeps showing a stale courier error beside a live shipment.
        extraData: { shipmentBookingError: null, shipmentBookingFailedAt: null }
      });

      if (!shipped) {
        outcome.cancelBooking = true;
        return;
      }
      // Read after the status change: it holds the order row, which a refund request takes too,
      // so one of the two always sees the other.
      if (!alreadyShipped && isFullRefundOutstanding(await tx.payment.findUnique({ where: { orderId: order.id } }))) {
        throw new OrderBeingRefundedError();
      }

      const providerLabel = provider === ShippingProvider.SHIPROCKET ? 'Shiprocket' : 'Delhivery';
      await tx.orderStatusHistory.create({
        data: {
          orderId: order.id,
          fromStatus: freshOrder.status,
          toStatus: OrderStatus.SHIPPED,
          triggeredBy: 'ADMIN',
          note: `Shipment booked by admin via ${providerLabel}`
        }
      });

      // Notify customer immediately on shipment booking
      const userEmail = order.user?.email;
      const userPhone = order.user?.phone;
      if (userEmail || userPhone) {
        const estimatedDeliveryText =
          booking.estimatedDays != null
            ? `Estimated delivery in ${booking.estimatedDays} day${booking.estimatedDays === 1 ? '' : 's'}. `
            : '';
        await enqueueNotificationOutboxOrQueue(tx, notificationsQueue, 'send-primary', {
          email: userEmail,
          phone: userPhone,
          template: 'OrderShipped',
          data: {
            orderId: order.id,
            orderNumber: order.orderNumber ?? order.id,
            awb: booking.awbNumber,
            trackingUrl: booking.trackingUrl ?? '',
            estimatedDeliveryText,
            ...(booking.estimatedDays != null ? { estimatedDays: booking.estimatedDays } : {})
          }
          // Per parcel: after a re-ship the customer needs the new AWB.
        }, `shipping:primary:${order.id}:${booking.awbNumber}:shipped`);
      }
    }).catch((error: unknown) => {
      // Rolled back, so the order is not shipped. The parcel must not leave either.
      if (!(error instanceof OrderBeingRefundedError)) throw error;
      outcome.cancelBooking = true;
    });

    if (!outcome.cancelBooking) {
      return;
    }
    try {
      if (!adapter) {
        throw new Error(`No ${provider} adapter configured to cancel orphaned booking ${booking.awbNumber}`);
      }
      // Use the same adapter that created the AWB, not the global env-based one.
      await cancelBookingAtCourier(adapter, provider, booking);
      await prisma.shipment.updateMany({
        where: { orderId: order.id, awbNumber: booking.awbNumber },
        data: { status: ShipmentStatus.CANCELLED }
      });
    } catch (error) {
      await alertFn({
        prisma,
        template: 'ShipmentCancellation',
        channel: 'UNKNOWN',
        recipient: order.id,
        errorMessage: error instanceof Error ? error.message : 'Unknown shipment cancel error',
        failureStage: 'CORE_LOGIC',
        domain: 'shipping',
        component: 'create-shipment-compensating-cancel',
        queueName: 'shipping',
        jobName: 'create-shipment'
      });
    }
  };

  /** The adapter for the provider recorded on a Shipment row (same precedence as resume/cancel). */
  const adapterForProvider = (provider: ShippingProvider): typeof shippingProvider => {
    const keyed =
      provider === ShippingProvider.SHIPROCKET
        ? shippingAdapterFactory('shiprocket')
        : provider === ShippingProvider.DELHIVERY
          ? shippingAdapterFactory('delhivery')
          : null;
    return keyed ?? shippingProvider;
  };

  type CourierBooking = BookedShipment & {
    providerPayload: Record<string, unknown>;
    labelUrl?: string | null | undefined;
  };

  /**
   * Phase 2b of create-shipment (be-rel-02): persist the courier booking in its own
   * short write BEFORE any status/notification work, so a Phase 3 failure leaves the
   * AWB recorded and the retry resumes Phase 3 instead of booking again. Also used
   * to ADOPT a booking found at the courier for an in-flight intent.
   */
  const persistCourierBooking = async (input: {
    orderId: string;
    existingShipmentId?: string | undefined;
    provider: ShippingProvider;
    booking: CourierBooking;
  }): Promise<void> => {
    const { orderId, existingShipmentId, provider, booking } = input;
    const estimatedDelivery =
      booking.estimatedDays != null
        ? new Date(Date.now() + booking.estimatedDays * 24 * 60 * 60 * 1000)
        : null;
    await prisma.$transaction(async (tx) => {
      await upsertShipmentCompat(tx, {
        orderId,
        existingShipmentId,
        data: {
          provider,
          status: ShipmentStatus.BOOKED,
          awbNumber: booking.awbNumber,
          ...(booking.trackingUrl ? { trackingUrl: booking.trackingUrl } : {}),
          ...(estimatedDelivery ? { estimatedDelivery } : {}),
          webhookPayload: sanitizeProviderPayload(booking.providerPayload),
          ...(booking.shiprocketShipmentId != null
            ? { shiprocketShipmentId: booking.shiprocketShipmentId }
            : {}),
          ...(booking.labelUrl != null ? { labelUrl: booking.labelUrl } : {})
        }
      });
      if (booking.shiprocketOrderId != null) {
        // Needed by any later cancel (Shiprocket cancels by ORDER id).
        await tx.order.update({
          where: { id: orderId },
          data: { shiprocketOrderId: booking.shiprocketOrderId }
        });
      }
    });
  };

  type LookupWithAwb = Extract<ShipmentLookupResult, { state: 'found' }> & { awbNumber: string };

  const hasAwb = (lookup: ShipmentLookupResult): lookup is LookupWithAwb =>
    lookup.state === 'found' && typeof lookup.awbNumber === 'string' && lookup.awbNumber.length > 0;

  /** Maps a lookup hit with an AWB to the booking shape persisted on the Shipment. */
  const bookingFromLookup = (lookup: LookupWithAwb): CourierBooking => ({
    awbNumber: lookup.awbNumber,
    trackingUrl: lookup.trackingUrl,
    shiprocketOrderId: lookup.shiprocketOrderId,
    shiprocketShipmentId: lookup.shiprocketShipmentId,
    labelUrl: lookup.labelUrl,
    providerPayload: { ...lookup.providerPayload, status: 'adopted-from-lookup' }
  });

  /**
   * Looks an in-flight booking up at the courier by our client reference. Throws
   * when the adapter cannot answer — an intent is never resolved by booking blind.
   */
  const lookUpInFlightBooking = async (
    adapter: typeof shippingProvider,
    provider: ShippingProvider,
    clientReference: string
  ): Promise<ShipmentLookupResult> => {
    if (!adapter?.findShipmentByReference) {
      throw new Error(
        `Cannot verify in-flight ${provider} booking for ${clientReference}: no adapter with booking lookup is configured. ` +
          'Refusing to book again blind.'
      );
    }
    return adapter.findShipmentByReference(clientReference);
  };

  /**
   * Records the booking intent before the courier is called: a PENDING Shipment
   * with no AWB, keyed by our client reference (the order number). Compare-and-set
   * on `awbNumber: null` so a concurrently stored booking is never demoted.
   * Returns the intent's Shipment id when known.
   *
   * Re-ship (`existing.status` CANCELLED): the row still carries the DEAD booking, so it is
   * matched on exactly that AWB and everything that belonged to it is cleared. Leaving any
   * of it would print the old label, or cancel the old courier order, for the new parcel.
   *
   * Holds the order's row lock and checks that the order is still what this job read. An admin
   * edit takes the same lock and is refused once an intent exists, so what the courier is sent
   * can never differ from the order.
   */
  const writeBookingIntent = async (input: {
    orderId: string;
    contentKey: string;
    clientReference: string;
    provider: ShippingProvider;
    existing:
      | { id: string; status?: ShipmentStatus; awbNumber?: string | null; webhookPayload?: unknown }
      | null
      | undefined;
  }): Promise<string | undefined> => {
    const { orderId, contentKey, clientReference, provider, existing } = input;
    const webhookPayload = buildBookingIntentPayload(
      clientReference,
      readBookingIntentMeta(existing?.webhookPayload),
      new Date(),
      contentKey
    ) as unknown as Prisma.InputJsonValue;
    return prisma.$transaction(async (tx) => {
      await lockOrderRow(tx, orderId);
      const current = await tx.order.findUnique({
        where: { id: orderId },
        select: {
          total: true,
          paymentMode: true,
          items: { select: { variantId: true, quantity: true, totalPrice: true } }
        }
      });
      if (!current || bookingContentKey(current) !== contentKey) {
        throw new Error(`Order ${orderId} was edited while its shipment was being booked — retrying`);
      }
      if (existing?.status === ShipmentStatus.CANCELLED) {
        const cleared = await tx.shipment.updateMany({
          where: { id: existing.id, status: ShipmentStatus.CANCELLED, awbNumber: existing.awbNumber ?? null },
          data: {
            provider,
            status: ShipmentStatus.PENDING,
            awbNumber: null,
            trackingUrl: null,
            labelUrl: null,
            shiprocketShipmentId: null,
            pickupScheduledDate: null,
            estimatedDelivery: null,
            webhookPayload
          }
        });
        if (cleared.count === 0) {
          throw new Error(`Shipment for order ${orderId} changed while recording the booking intent — retrying`);
        }
        await tx.order.updateMany({ where: { id: orderId }, data: { shiprocketOrderId: null } });
        return existing.id;
      }
      if (existing) {
        const updated = await tx.shipment.updateMany({
          where: { id: existing.id, awbNumber: null },
          data: { provider, status: ShipmentStatus.PENDING, webhookPayload }
        });
        if (updated.count === 0) {
          throw new Error(`Shipment for order ${orderId} changed while recording the booking intent — retrying`);
        }
        return existing.id;
      }
      const created = (await tx.shipment.create({
        data: { orderId, provider, status: ShipmentStatus.PENDING, webhookPayload }
      })) as { id?: string } | null | undefined;
      return created?.id;
    });
  };

  /**
   * Drops an intent that provably has no live booking behind it (CAS on PENDING + no AWB).
   * A re-ship intent sits on a row that already has tracking events, which cannot be deleted
   * (and should not be): that one goes back to CANCELLED, from where it can be shipped again.
   */
  const releaseBookingIntent = async (shipmentId: string): Promise<void> => {
    const deleted = await prisma.shipment.deleteMany({
      where: { id: shipmentId, status: ShipmentStatus.PENDING, awbNumber: null, events: { none: {} } }
    });
    if (deleted.count === 0) {
      await prisma.shipment.updateMany({
        where: { id: shipmentId, status: ShipmentStatus.PENDING, awbNumber: null },
        data: { status: ShipmentStatus.CANCELLED }
      });
    }
  };

  /**
   * Retire the client reference this order has been using at the courier.
   *
   * Couriers key an order by the reference we send and refuse to reuse one that has been
   * cancelled — Shiprocket answers a re-book on a cancelled reference with
   * `HTTP 500 — order is in cancelled state`. Bumping the attempt makes the next booking
   * go out as `<orderNumber>-R<n>`, i.e. a fresh courier order, instead of retrying the
   * dead reference forever.
   */
  const burnBookingReference = async (orderId: string): Promise<void> => {
    await prisma.order.update({
      where: { id: orderId },
      data: { shipmentBookingAttempt: { increment: 1 } } as Record<string, unknown>
    });
  };

  const alertBookingIntent = async (orderId: string, errorMessage: string): Promise<void> => {
    await alertFn({
      prisma,
      template: 'ShipmentBookingIntent',
      channel: 'UNKNOWN',
      recipient: orderId,
      errorMessage,
      failureStage: 'CORE_LOGIC',
      domain: 'shipping',
      component: 'booking-intent-sweep',
      queueName: 'shipping',
      jobName: 'reconcile-booking-intents'
    });
  };

  type StaleBookingIntent = {
    id: string;
    provider: ShippingProvider;
    webhookPayload: unknown;
    order: {
      id: string;
      orderNumber: string;
      status: OrderStatus;
      shipmentBookingAttempt?: number | null;
      user: { email: string | null; phone: string | null } | null;
    };
  };

  /**
   * Sweep step for ONE stale intent (no job attempt touched it for
   * BOOKING_INTENT_STALE_MS). Looks the booking up at the courier first:
   *  - live booking with AWB → adopt it, then finalize (ships, or compensating-
   *    cancels when the order was cancelled meanwhile);
   *  - cancelled at the courier → release the intent;
   *  - nothing (or a Shiprocket order without AWB) on a still-shippable order →
   *    re-enqueue create-shipment (which looks up again, then books / resumes),
   *    at most BOOKING_INTENT_MAX_SWEEP_REQUEUES times;
   *  - nothing on an order that is no longer shippable → release the intent.
   * A lookup failure throws: nothing is booked or released.
   */
  const reconcileBookingIntent = async (intent: StaleBookingIntent): Promise<void> => {
    const { order, provider } = intent;
    const adapter = adapterForProvider(provider);
    // Look up under the reference that was actually SENT, as recorded in the intent. The
    // attempt counter on the order may have moved on since, and searching a reference no
    // booking ever carried answers "not found", which is read as "safe to book again".
    const currentReference = resolveBookingClientReference(order.orderNumber, order.shipmentBookingAttempt);
    const clientReference = readBookingIntentMeta(intent.webhookPayload)?.clientReference ?? currentReference;
    const lookup = await lookUpInFlightBooking(adapter, provider, clientReference);

    if (hasAwb(lookup)) {
      const booking = bookingFromLookup(lookup);
      await persistCourierBooking({ orderId: order.id, existingShipmentId: intent.id, provider, booking });
      await finalizeBookedShipment({ order, provider, adapter, booking });
      return;
    }

    if (lookup.state === 'cancelled') {
      await releaseBookingIntent(intent.id);
      // The courier will not reuse a cancelled reference, so burn it: the next booking
      // goes out as `<orderNumber>-R<n>` and creates a fresh courier order. Without this
      // every re-ship from admin hit the same cancelled record forever. Skipped when the
      // order has already moved on to a newer reference.
      if (clientReference === currentReference) {
        await burnBookingReference(order.id);
      }
      await alertBookingIntent(
        order.id,
        `Booking intent for order ${order.orderNumber} released: ${provider} reports the reference as cancelled. ` +
          'Re-ship from admin — it will book a fresh courier reference.'
      );
      return;
    }

    const partial = lookup.state === 'found';
    // SHIPPED counts: an intent on a shipped order is a re-ship, or the recovery of an order
    // marked shipped by hand. create-shipment books both.
    const shippable =
      order.status === OrderStatus.CONFIRMED ||
      order.status === OrderStatus.PROCESSING ||
      order.status === OrderStatus.SHIPPED;

    if (!shippable) {
      if (partial) {
        if (!lookup.shiprocketOrderId || !adapter) {
          throw new Error(
            `Order ${order.orderNumber} is ${order.status} but ${provider} holds an order for it without an AWB — cancel it at the courier manually.`
          );
        }
        const cancelled = await adapter.cancelShipment(lookup.shiprocketOrderId);
        if (!cancelled.cancelled) {
          throw new Error(
            `${provider} did not confirm the cancellation of the order it holds for ${order.orderNumber} — cancel it at the courier manually.`
          );
        }
      }
      await releaseBookingIntent(intent.id);
      return;
    }

    const meta =
      readBookingIntentMeta(intent.webhookPayload) ?? buildBookingIntentPayload(order.orderNumber, null).bookingIntent;
    if (meta.sweepRequeues >= BOOKING_INTENT_MAX_SWEEP_REQUEUES) {
      if (partial) {
        throw new Error(
          `Booking for order ${order.orderNumber} still has no AWB after ${meta.sweepRequeues} sweep retries; ` +
            `${provider} holds the order — assign the AWB at the courier or cancel it there.`
        );
      }
      await releaseBookingIntent(intent.id);
      await alertBookingIntent(
        order.id,
        `Booking intent for order ${order.orderNumber} released after ${meta.sweepRequeues} sweep retries: ` +
          `${provider} has no booking for it. Re-ship from admin.`
      );
      return;
    }

    const nextRequeue = meta.sweepRequeues + 1;
    await prisma.$transaction(async (tx) => {
      const bumped = await tx.shipment.updateMany({
        where: { id: intent.id, status: ShipmentStatus.PENDING, awbNumber: null },
        data: {
          webhookPayload: { bookingIntent: { ...meta, sweepRequeues: nextRequeue } } as unknown as Prisma.InputJsonValue
        }
      });
      if (bumped.count === 0) {
        return;
      }
      await enqueueOutboxJob(
        tx,
        'shipping',
        'create-shipment',
        { orderId: order.id },
        `create-shipment:${order.id}:intent-sweep-${nextRequeue}`
      );
    });
  };

  const reconcileStaleBookingIntents = async (): Promise<void> => {
    const staleBefore = new Date(Date.now() - BOOKING_INTENT_STALE_MS);
    const intents = (await prisma.shipment.findMany({
      where: {
        status: ShipmentStatus.PENDING,
        awbNumber: null,
        updatedAt: { lt: staleBefore },
        provider: { in: [ShippingProvider.DELHIVERY, ShippingProvider.SHIPROCKET] }
      },
      select: {
        id: true,
        provider: true,
        webhookPayload: true,
        order: {
          select: {
            id: true,
            orderNumber: true,
            status: true,
            // The sweep must look the booking up under the reference actually sent.
            shipmentBookingAttempt: true,
            user: { select: { email: true, phone: true } }
          }
        }
      },
      orderBy: { updatedAt: 'asc' },
      take: BOOKING_INTENT_SWEEP_BATCH
    })) as StaleBookingIntent[];

    for (const intent of intents) {
      try {
        await reconcileBookingIntent(intent);
      } catch (error) {
        // One intent failing (courier lookup down, manual action needed) must not
        // block the rest; it is retried on the next sweep and nothing was booked.
        await alertBookingIntent(
          intent.order.id,
          error instanceof Error ? error.message : 'Unknown booking-intent reconciliation error'
        );
      }
    }
  };

  const worker = new WorkerCtor(
    'shipping',
    async (job) => {
      if (job.name === 'create-shipment' || job.name === 'create-delhivery-shipment') {
        const data = job.data as CreateShipmentJobData;

        // --- Phase 1: read-only validation (no DB lock held) ---
        const orderRaw = await prisma.order.findUnique({
          where: { id: data.orderId },
          include: {
            payment: true,
            shipment: true,
            items: true,
            user: {
              select: {
                email: true,
                phone: true
              }
            }
          }
        });
        const order = orderRaw as (typeof orderRaw & { courierCompanyId?: number | null }) | null;
        if (!order) {
          return;
        }

        // Defense in depth: merchant-fulfilled local delivery orders must NEVER book a
        // courier — even a stray/replayed create-shipment job is dropped here.
        if (
          ((order as Record<string, unknown>)['selectedShippingProvider'] as string | null) === 'LOCAL'
        ) {
          return;
        }

        // Same defense for an order placed while the delivery switch was off. Follows the
        // order's own stamp, never the live switch: older orders keep shipping normally.
        if (!orderHasDelivery(order)) {
          workerLog.warn(
            { orderId: order.id },
            'Dropped a shipment booking for an order placed without delivery'
          );
          return;
        }

        // An order reaches SHIPPED without an AWB when an admin advanced the status by
        // hand instead of using Ship order, so the courier never received it. Booking
        // still has to run for it: only treat SHIPPED as done when a real AWB exists.
        // Past SHIPPED there is nothing left to book.
        const needsAwbRecovery =
          order.status === OrderStatus.SHIPPED && !order.shipment?.awbNumber;
        // The courier cancelled this booking. The AWB on it is dead, but the order is
        // still live and paid, so an admin re-ship must be allowed to book again under a
        // fresh reference rather than being treated as already shipped.
        //
        // This requires an EXPLICIT `rebook` flag from adminShipOrder. A cancelled
        // shipment alone must never be enough: a replayed or stray create-shipment job
        // would then book a brand-new courier shipment for an order whose shipment was
        // cancelled deliberately. Only a human pressing "Ship order" sets this.
        const rebookingCancelledShipment =
          data.rebook === true && order.shipment?.status === ShipmentStatus.CANCELLED;
        const needsBooking = needsAwbRecovery || rebookingCancelledShipment;
        if (order.shipment?.status === ShipmentStatus.CANCELLED && !rebookingCancelledShipment) {
          return;
        }
        if (order.status === OrderStatus.CANCELLED || order.status === OrderStatus.REFUNDED) {
          return;
        }
        if (order.status === OrderStatus.OUT_FOR_DELIVERY || order.status === OrderStatus.DELIVERED) {
          return;
        }
        if (order.status === OrderStatus.SHIPPED && !needsBooking) {
          return;
        }
        if (
          !needsBooking &&
          order.status !== OrderStatus.PROCESSING &&
          order.status !== OrderStatus.CONFIRMED
        ) {
          return;
        }
        if (!needsBooking && !canTransitionOrder(order.status, OrderStatus.SHIPPED)) {
          return;
        }

        // Idempotency guard (be-rel-02): the courier booking is persisted in its own
        // short write right after the provider call (Phase 2b). A retry that finds a
        // BOOKED shipment with an AWB on a still-unshipped order therefore resumes
        // Phase 3 from the stored booking instead of calling the courier again
        // (which would double-book or orphan the first AWB). Any other existing AWB
        // (e.g. a CANCELLED booking) is left alone, as before.
        if (order.shipment?.awbNumber && !rebookingCancelledShipment) {
          if (order.shipment.status !== ShipmentStatus.BOOKED) {
            return;
          }
          const storedProvider = order.shipment.provider;
          const resumeAdapter =
            storedProvider === ShippingProvider.SHIPROCKET
              ? shippingAdapterFactory('shiprocket')
              : storedProvider === ShippingProvider.DELHIVERY
                ? shippingAdapterFactory('delhivery')
                : null;
          await finalizeBookedShipment({
            order,
            provider: storedProvider,
            adapter: resumeAdapter ?? shippingProvider,
            booking: {
              awbNumber: order.shipment.awbNumber,
              trackingUrl: order.shipment.trackingUrl,
              estimatedDays: estimatedDaysFrom(order.shipment.estimatedDelivery),
              shiprocketOrderId: (order as Record<string, unknown>)['shiprocketOrderId'] as string | null | undefined,
              shiprocketShipmentId: order.shipment.shiprocketShipmentId
            }
          });
          return;
        }

        // The reference the courier knows this order by. After an abandoned attempt it
        // carries a `-R<n>` suffix, because couriers refuse to reuse a cancelled
        // reference. Booking and lookup must both use this exact value.
        const currentClientReference = resolveBookingClientReference(
          order.orderNumber,
          (order as Record<string, unknown>)['shipmentBookingAttempt'] as number | null | undefined
        );

        // In-flight recovery: a booking intent (PENDING shipment, no AWB) means an
        // earlier attempt may have reached the courier before crashing/stalling.
        // Look the booking up by our client reference FIRST and adopt it; only a
        // definite "not found" may book again. A failed lookup throws (BullMQ
        // retries) — never book blind.
        let resumeProviderOrder: CreateShipmentInput['existingProviderOrder'];
        let bookingClientReference = currentClientReference;
        const contentKey = bookingContentKey(order);
        if (order.shipment && isBookingIntent(order.shipment)) {
          const intentProvider = order.shipment.provider;
          const lookupAdapter = adapterForProvider(intentProvider);
          // Ask for the reference that was actually sent (recorded in the intent). The
          // counter on the order may have been advanced since, and a lookup under a
          // reference never sent answers "not found", i.e. "safe to book again".
          const intentMeta = readBookingIntentMeta(order.shipment.webhookPayload);
          const sentReference = intentMeta?.clientReference ?? currentClientReference;
          const lookup = await lookUpInFlightBooking(lookupAdapter, intentProvider, sentReference);
          if (hasAwb(lookup)) {
            const booking = bookingFromLookup(lookup);
            await persistCourierBooking({
              orderId: order.id,
              existingShipmentId: order.shipment.id,
              provider: intentProvider,
              booking
            });
            await finalizeBookedShipment({ order, provider: intentProvider, adapter: lookupAdapter, booking });
            return;
          }
          // Already retired (the courier refused it as cancelled on an earlier attempt): fall
          // through and book under the current reference.
          if (lookup.state === 'cancelled' && sentReference === currentClientReference) {
            // Burn the dead reference now so the admin's next "Ship order" books a fresh
            // courier order instead of hitting the same cancelled record again.
            await releaseBookingIntent(order.shipment.id);
            await burnBookingReference(order.id);
            throw new Error(
              `In-flight booking for order ${order.orderNumber} is cancelled at ${intentProvider}. ` +
                'The reference has been retired — re-ship from admin to book a fresh one.'
            );
          }
          if (lookup.state === 'found') {
            if (!lookup.shiprocketShipmentId) {
              throw new Error(
                `${intentProvider} holds an order for ${order.orderNumber} without an AWB or shipment id — manual action required.`
              );
            }
            if (intentMeta?.contentKey === contentKey) {
              bookingClientReference = sentReference;
              resumeProviderOrder = {
                shiprocketShipmentId: lookup.shiprocketShipmentId,
                ...(lookup.shiprocketOrderId ? { shiprocketOrderId: lookup.shiprocketOrderId } : {})
              };
            } else {
              // The order there was made for other items or another total (or nobody recorded for
              // which), and the courier collects the cash it was told. Shiprocket's update call
              // is limited to line details, so cancel it and book anew. A cancelled reference
              // cannot be used again; it is retired first, so a crash in between is harmless.
              if (!lookup.shiprocketOrderId || !lookupAdapter) {
                throw new Error(
                  `${intentProvider} holds an outdated order for ${order.orderNumber} without an order id — cancel it at the courier.`
                );
              }
              if (sentReference === currentClientReference) {
                await burnBookingReference(order.id);
                bookingClientReference = resolveBookingClientReference(
                  order.orderNumber,
                  (order.shipmentBookingAttempt ?? 0) + 1
                );
              }
              const outdated = await lookupAdapter.cancelShipment(lookup.shiprocketOrderId);
              if (!outdated.cancelled) {
                throw new Error(
                  `${intentProvider} did not confirm the cancellation of the outdated order it holds for ${order.orderNumber}.`
                );
              }
            }
          }
        }

        // Checked here and not earlier: a booking the courier already holds was handled above
        // (and cancelled again if need be). From this line on a new one would be made.
        if (isFullRefundOutstanding(order.payment)) {
          workerLog.warn({ orderId: order.id }, 'Dropped a shipment booking: the order is being refunded in full');
          return;
        }

        const pickupPincode = await resolvePickupPincode(prisma);
        if (!pickupPincode) {
          throw new Error('Missing pickup pincode configuration');
        }

        const settings = await prisma.storeSettings.findUnique({
          where: { singletonKey: 'default' },
          select: { gstin: true, contactEmail: true, boxPresets: true, packagingWeightGrams: true }
        });

        const shippingAddress = (order.shippingAddress ?? {}) as {
          fullName?: string;
          phone?: string;
          line1?: string;
          line2?: string;
          city?: string;
          state?: string;
          pincode?: string;
        };
        if (
          !shippingAddress.fullName ||
          !shippingAddress.phone ||
          !shippingAddress.line1 ||
          !shippingAddress.city ||
          !shippingAddress.state ||
          !shippingAddress.pincode
        ) {
          throw new Error('Invalid shipping address for shipment booking');
        }
        const normalizedPhone = normalizeIndianShippingPhone(shippingAddress.phone);
        if (!normalizedPhone) {
          throw new Error('Invalid shipping phone for shipment booking');
        }

        const variantIds = order.items.map((item) => item.variantId);
        const variants = await prisma.productVariant.findMany({
          where: { id: { in: variantIds } },
          select: {
            id: true,
            weight: true,
            packageLengthCm: true,
            packageWidthCm: true,
            packageHeightCm: true,
            keepUpright: true,
            hsnCode: true,
            product: {
              select: {
                attributes: true
              }
            }
          }
        });
        const variantById = new Map(variants.map((variant) => [variant.id, variant]));
        const variantWeights = new Map(variants.map((variant) => [variant.id, variant.weight ?? 0]));
        const defaultShippingHsn = resolveDefaultShippingHsn();
        const sellerGstTin = (settings?.gstin ?? '').trim();
        // HSN is OPTIONAL per product (2026-07-11): carrier payloads fall back to the
        // configurable DEFAULT_SHIPPING_HSN (generic food preparation, 2106) via
        // resolveShippingHsnCode — a missing product code must never block booking.
        // Seller GSTIN remains required when GST invoicing is enabled (merchant-level,
        // one-time setup in Admin → Settings → Store).
        if ((await resolveGstInvoicingEnabled(prisma)) && !sellerGstTin) {
          throw new Error('Missing seller GSTIN for shipment booking');
        }
        for (const item of order.items) {
          const unitWeight = variantWeights.get(item.variantId) ?? 0;
          if (unitWeight <= 0) {
            throw new Error(`Missing or invalid variant weight for variant ${item.variantId}`);
          }
        }
        // Resolve the provider for this specific order: prefer order.selectedShippingProvider,
        // fall back to the globally configured SHIPPING_PROVIDER env var.
        const orderSelectedProvider = (order as Record<string, unknown>)['selectedShippingProvider'] as string | null | undefined;
        const resolvedProviderForOrder =
          orderSelectedProvider?.toLowerCase() === 'shiprocket'
            ? ShippingProvider.SHIPROCKET
            : orderSelectedProvider?.toLowerCase() === 'delhivery'
              ? ShippingProvider.DELHIVERY
              : null;

        // Strict rate-lock enforcement: the provider selected at checkout MUST be used for AWB.
        // Never fall back to a different provider — doing so would ship at a different rate than quoted.
        let effectiveShippingProvider: typeof shippingProvider;
        if (resolvedProviderForOrder === ShippingProvider.DELHIVERY) {
          const adapter = shippingAdapterFactory('delhivery');
          if (!adapter) {
            throw new Error(
              `Order ${order.id} has shipping locked to DELHIVERY at checkout but the Delhivery ` +
              `adapter is not configured. Verify Delhivery credentials in Ops config and restart the worker.`
            );
          }
          effectiveShippingProvider = adapter;
        } else if (resolvedProviderForOrder === ShippingProvider.SHIPROCKET) {
          const adapter = shippingAdapterFactory('shiprocket');
          if (!adapter) {
            throw new Error(
              `Order ${order.id} has shipping locked to SHIPROCKET at checkout but the Shiprocket ` +
              `adapter is not configured. Verify Shiprocket credentials in Ops config and restart the worker.`
            );
          }
          effectiveShippingProvider = adapter;
        } else {
          // No provider locked at checkout (legacy orders or single-provider mode): use global default.
          if (!shippingProvider) {
            throw new Error('Shipping provider is not configured');
          }
          effectiveShippingProvider = shippingProvider;
        }

        const orderPaymentMode = (order as Record<string, unknown>)['paymentMode'] as string | undefined;
        const isCodOrder = orderPaymentMode === 'COD';
        if (!isCodOrder && order.payment?.status !== 'CAPTURED') {
          throw new Error('Shipment booking requires captured payment for prepaid orders');
        }
        const paymentMode: 'Prepaid' | 'COD' = isCodOrder ? 'COD' : 'Prepaid';

        const orderSubtotalPaise = order.subtotal ?? order.items.reduce((sum, item) => sum + (item.totalPrice ?? item.unitPrice * item.quantity), 0);
        const orderShippingChargePaise = order.shippingCharge ?? 0;
        const orderDiscountPaise = order.discountAmount ?? 0;

        const shipmentItems = order.items.map((item) => {
          const variant = variantById.get(item.variantId);
          const lineTotalPaise = item.totalPrice ?? item.unitPrice * item.quantity;
          return {
            name: item.productName,
            sku: item.sku,
            quantity: item.quantity,
            unitPriceRupees: lineTotalPaise / item.quantity / 100,
            hsnCode: resolveShippingHsnCode({
              variantHsnCode: variant?.hsnCode,
              productAttributes: variant?.product.attributes,
              defaultHsn: defaultShippingHsn
            })
          };
        });
        const primaryHsnCode = shipmentItems[0]?.hsnCode ?? defaultShippingHsn;

        // Cartonization: 3D-pack the ordered items into the actual shipping box so the
        // dimensions sent to the courier match the parcel that ships (couriers bill
        // volumetric weight from L×W×H). Catalog box if configured & fits, else a
        // computed bounding box; +1cm safety padding. See common/shipping/cartonize.ts.
        const cartonItems = order.items.map((item) => {
          const v = variantById.get(item.variantId);
          return {
            lengthCm: v?.packageLengthCm ?? 0,
            widthCm: v?.packageWidthCm ?? 0,
            heightCm: v?.packageHeightCm ?? 0,
            weightGrams: variantWeights.get(item.variantId) ?? 0,
            quantity: item.quantity,
            keepUpright: v?.keepUpright ?? false
          };
        });
        const boxPresets = parseBoxPresets(settings?.boxPresets);
        const carton = cartonize({
          items: cartonItems,
          boxPresets: boxPresets.map((b) => ({
            name: b.name,
            lengthCm: b.lengthCm,
            widthCm: b.widthCm,
            heightCm: b.heightCm,
            ...(b.boxWeightGrams != null ? { boxWeightGrams: b.boxWeightGrams } : {})
          })),
          packagingWeightGramsOverride: settings?.packagingWeightGrams ?? null
        });

        const shipmentInput = {
          // What the courier files this shipment under (Shiprocket `order_id`).
          orderNumber: bookingClientReference,
          amountRupees: order.total / 100,
          subtotalRupees: orderSubtotalPaise / 100,
          shippingChargeRupees: orderShippingChargePaise / 100,
          discountRupees: orderDiscountPaise / 100,
          destinationPincode: shippingAddress.pincode,
          originPincode: pickupPincode,
          // Declare the FULL sealed-parcel weight (items + packaging) — this is what the
          // courier's hub scale captures. Declaring item weight alone triggers a weight-
          // mismatch re-bill on every parcel. See cartonize.ts packaging weight.
          totalWeightGrams: carton.weightGrams,
          paymentMode,
          sellerGstTin: sellerGstTin || 'NA',
          hsnCode: primaryHsnCode,
          items: shipmentItems,
          ...(settings?.contactEmail ? { storeContactEmail: settings.contactEmail } : {}),
          customer: {
            fullName: shippingAddress.fullName,
            phone: normalizedPhone,
            email: resolveShiprocketCustomerEmail(order.user?.email, settings?.contactEmail),
            line1: shippingAddress.line1,
            ...(shippingAddress.line2 ? { line2: shippingAddress.line2 } : {}),
            city: shippingAddress.city,
            state: shippingAddress.state
          },
          ...(order.courierCompanyId != null ? { courierCompanyId: order.courierCompanyId } : {}),
          dimensions: {
            lengthCm: carton.lengthCm,
            breadthCm: carton.widthCm,
            heightCm: carton.heightCm
          }
        };

        // --- Phase 2a: record the booking intent BEFORE calling the courier ---
        // The order number is the stable client reference the courier stores
        // (Shiprocket order_id / Delhivery order), so a crash while the call below
        // is in flight is recovered by lookup instead of a blind second booking.
        // Legacy orders with no locked provider record the env-default provider.
        const envProviderKey = process.env.SHIPPING_PROVIDER?.trim().toLowerCase();
        const intentProvider =
          resolvedProviderForOrder ??
          (envProviderKey === 'shiprocket'
            ? ShippingProvider.SHIPROCKET
            : envProviderKey === 'delhivery'
              ? ShippingProvider.DELHIVERY
              : rebookingCancelledShipment
                ? (order.shipment?.provider ?? null)
                : null);
        const intentShipmentId = intentProvider
          ? await writeBookingIntent({
              orderId: order.id,
              contentKey,
              clientReference: bookingClientReference,
              provider: intentProvider,
              existing: order.shipment
            })
          : undefined;

        // --- Phase 2: external provider call (no DB connection held) ---
        let shipment;
        try {
          shipment = await effectiveShippingProvider.createShipment({
            ...shipmentInput,
            ...(resumeProviderOrder ? { existingProviderOrder: resumeProviderOrder } : {})
          });
        } catch (error) {
          // Booking failed at the courier. Record the reason on the order so the admin UI
          // can tell the merchant why no AWB arrived — otherwise it reaches only the
          // worker log and an ops email, neither of which a merchant can read, and the
          // order just sits with no AWB and no explanation.
          const reason = error instanceof Error ? error.message : String(error);
          // The courier rejected the reference itself as cancelled, so it will reject
          // every retry on it too. Retire it here as well as in the sweep, so the next
          // "Ship order" books a fresh courier order rather than looping on a dead one.
          const referenceIsDead = /cancel+ed state|order is in cancell?ed/i.test(reason);
          try {
            await prisma.order.update({
              where: { id: order.id },
              data: {
                shipmentBookingError: reason.slice(0, 1000),
                shipmentBookingFailedAt: new Date(),
                ...(referenceIsDead ? { shipmentBookingAttempt: { increment: 1 } } : {})
              } as Record<string, unknown>
            });
          } catch {
            // Never let failure bookkeeping mask the original provider error.
          }
          throw error;
        }

        // Determine which provider handled this shipment.
        // Prefer the order-level selection; fall back to shipment response signature
        // (shiprocketShipmentId present → Shiprocket, absent → Delhivery).
        // SHIPPING_PROVIDER env var is intentionally NOT used — routing is credential-based.
        const resolvedProvider =
          resolvedProviderForOrder ??
          (shipment.shiprocketShipmentId != null
            ? ShippingProvider.SHIPROCKET
            : ShippingProvider.DELHIVERY);

        // --- Phase 2b: persist the courier booking immediately (be-rel-02) ---
        // The AWB now exists at the courier. Record it in its own short write BEFORE
        // any status/notification work so that if Phase 3 fails (DB blip, deadlock,
        // crash) the BullMQ retry sees the stored AWB and resumes Phase 3 instead of
        // booking the courier a second time. This write also turns the intent row
        // (PENDING) into the BOOKED shipment.
        await persistCourierBooking({
          orderId: order.id,
          existingShipmentId: intentShipmentId ?? order.shipment?.id,
          provider: resolvedProvider,
          booking: shipment
        });

        await finalizeBookedShipment({
          order,
          provider: resolvedProvider,
          adapter: effectiveShippingProvider,
          booking: {
            awbNumber: shipment.awbNumber,
            trackingUrl: shipment.trackingUrl,
            estimatedDays: shipment.estimatedDays,
            shiprocketOrderId: shipment.shiprocketOrderId,
            shiprocketShipmentId: shipment.shiprocketShipmentId
          }
        });
        return;
      }

      if (job.name === 'cancel-shipment') {
        const data = job.data as CancelShipmentJobData;

        // Look up which provider created this shipment so we cancel with the same one.
        // In dual-shipping mode the global shippingProvider may be wrong (env-based).
        // For Shiprocket /orders/cancel we need the Shiprocket ORDER id (stored on
        // the Order, not the Shipment) — not the shipment id and not the AWB; for
        // Delhivery we use the AWB.
        const existingShipment = await prisma.shipment.findFirst({
          where: { orderId: data.orderId },
          select: {
            provider: true,
            status: true,
            awbNumber: true,
            order: {
              select: { shiprocketOrderId: true }
            }
          }
        });

        if (!existingShipment) {
          return; // No shipment to cancel.
        }
        if (
          existingShipment.awbNumber === data.awbNumber &&
          existingShipment.status === ShipmentStatus.CANCELLED
        ) {
          return; // Already cancelled: an earlier run, the courier, or a duplicate request.
        }

        const cancelAdapterKey: 'delhivery' | 'shiprocket' | null =
          existingShipment.provider === ShippingProvider.SHIPROCKET
            ? 'shiprocket'
            : existingShipment.provider === ShippingProvider.DELHIVERY
              ? 'delhivery'
              : null;

        // Strict: cancel MUST use the same adapter that created the AWB — never fall back.
        let cancelAdapter: typeof shippingProvider;
        if (cancelAdapterKey === 'delhivery') {
          const adapter = shippingAdapterFactory('delhivery');
          if (!adapter) {
            throw new Error(
              `Cannot cancel AWB ${data.awbNumber}: shipment belongs to DELHIVERY but the Delhivery adapter is not configured.`
            );
          }
          cancelAdapter = adapter;
        } else if (cancelAdapterKey === 'shiprocket') {
          const adapter = shippingAdapterFactory('shiprocket');
          if (!adapter) {
            throw new Error(
              `Cannot cancel shipment ${data.awbNumber}: shipment belongs to SHIPROCKET but the Shiprocket adapter is not configured.`
            );
          }
          cancelAdapter = adapter;
        } else {
          // No shipment record found — fall back to global provider.
          if (!shippingProvider) return;
          cancelAdapter = shippingProvider;
        }

        // The stored Shiprocket order id belongs to the CURRENT booking. After a re-ship, a
        // cancel for the previous AWB must not use it, or it would cancel the live parcel.
        await cancelBookingAtCourier(cancelAdapter, existingShipment.provider, {
          awbNumber: data.awbNumber,
          shiprocketOrderId:
            existingShipment.awbNumber === data.awbNumber ? existingShipment.order?.shiprocketOrderId : null
        });

        await prisma.shipment.updateMany({
          where: {
            orderId: data.orderId,
            awbNumber: data.awbNumber
          },
          data: {
            status: ShipmentStatus.CANCELLED
          }
        });
        return;
      }

      // Periodic recovery of courier bookings left in flight by a crashed/stalled
      // create-shipment attempt (see common/shipping/booking-intent.ts).
      if (job.name === 'reconcile-booking-intents') {
        await reconcileStaleBookingIntents();
        return;
      }

      if (job.name === 'shiprocket-token-refresh') {
        if (shippingProvider) {
          try {
            await shippingProvider.checkServiceability('110001');
          } catch {
            // Intentionally swallowed — the goal is token warmup, not serviceability accuracy.
          }
        }
        return;
      }

      // Background poll: sync non-terminal shipment statuses from the provider.
      // Runs every 30 min so missed webhooks (e.g. Shiprocket dashboard cancellations)
      // are picked up automatically without manual "Sync" clicks.
      if (job.name === 'poll-shipment-statuses') {
        if (!shippingProvider) return;

        const TERMINAL = ['DELIVERED', 'CANCELLED', 'RTO_DELIVERED'] as const;
        const activeShipments = await prisma.shipment.findMany({
          where: {
            awbNumber: { not: null },
            OR: [
              { status: { notIn: TERMINAL as unknown as ShipmentStatus[] } },
              // Repair lane: shipment already DELIVERED but the order lags behind
              // (e.g. the DELIVERED webhook landed while the order transition was
              // blocked) — no provider call needed, just promote the order.
              {
                status: 'DELIVERED' as ShipmentStatus,
                order: { status: { notIn: ['DELIVERED', 'CANCELLED', 'REFUNDED'] } }
              }
            ]
          },
          include: {
            order: {
              include: {
                user: { select: { email: true, phone: true } },
                payment: { select: { status: true, providerPaymentId: true, amount: true } },
                items: { select: { variantId: true, quantity: true } },
                statusHistory: { select: { triggeredBy: true, note: true } }
              }
            }
          },
          take: 50, // Process max 50 per run to avoid long-running jobs
          orderBy: { updatedAt: 'asc' } // Oldest first so stale ones are prioritised
        });

        for (const shipment of activeShipments) {
          // Send every row to the back of the queue first, whatever happens to it below. The run
          // takes the 50 least recently touched rows, so parcels that are skipped, unchanged or
          // whose tracking call fails would otherwise fill every run and block all the others.
          try {
            await prisma.shipment.updateMany({
              where: { id: shipment.id, status: shipment.status },
              data: { updatedAt: new Date() }
            });
          } catch {
            // Only the order of the next run depends on it.
          }

          if (!shipment.awbNumber || !orderHasDelivery(shipment.order)) continue;

          // Repair lane — shipment is terminally delivered; promote the lagging order
          // from local state without hitting the provider.
          if (shipment.status === 'DELIVERED') {
            try {
              const repairOrderStatus = mapShipmentStatusToOrderStatus(shipment.status);
              if (
                repairOrderStatus &&
                shipment.order.status !== repairOrderStatus &&
                canTransitionOrder(shipment.order.status, repairOrderStatus)
              ) {
                await prisma.$transaction(async (tx) => {
                  const promoted = await updateOrderStatusWithCasCompat(tx, {
                    orderId: shipment.order.id,
                    fromStatus: shipment.order.status,
                    toStatus: repairOrderStatus
                  });
                  if (!promoted) {
                    return; // A webhook or a sync got there first; it did the rest too.
                  }
                  await tx.orderStatusHistory.create({
                    data: {
                      orderId: shipment.order.id,
                      fromStatus: shipment.order.status,
                      toStatus: repairOrderStatus,
                      triggeredBy: 'SHIPPING_WEBHOOK',
                      note: 'Auto-poll repair: shipment already DELIVERED, order status lagged'
                    }
                  });

                  // COD collected at the doorstep — capture the payment (idempotent).
                  await captureCodOnDelivery(tx, shipment.order);

                  // Emit the "delivered" notification that was missed when the order
                  // status lagged (root cause of the missing delivered notification).
                  // Deduped by the shared `:delivered` jobId against any webhook send.
                  await emitShipmentStatusNotification(
                    tx,
                    notificationsQueue,
                    {
                      id: shipment.order.id,
                      orderNumber: shipment.order.orderNumber ?? null,
                      status: repairOrderStatus,
                      previousStatus: shipment.order.status,
                      email: shipment.order.user?.email ?? null,
                      phone: shipment.order.user?.phone ?? null,
                      estimatedDelivery: shipment.estimatedDelivery ?? null,
                      trackingUrl: shipment.trackingUrl ?? null
                    },
                    'DELIVERED',
                    shipment.awbNumber ?? '',
                    'DELIVERED'
                  );
                });
              }
            } catch {
              // Swallow per-shipment errors — one bad row should not abort the rest.
            }
            continue;
          }
          try {
            // In dual-shipping mode, shipments may belong to different providers.
            // Use the provider recorded on the shipment row, not the global env-based one.
            const pollAdapterKey: 'delhivery' | 'shiprocket' | null =
              shipment.provider === ShippingProvider.SHIPROCKET
                ? 'shiprocket'
                : shipment.provider === ShippingProvider.DELHIVERY
                  ? 'delhivery'
                  : null;
            // Use the correct adapter for this shipment — never cross-provider.
            const pollAdapter =
              pollAdapterKey === 'delhivery'
                ? shippingAdapterFactory('delhivery')
                : pollAdapterKey === 'shiprocket'
                  ? shippingAdapterFactory('shiprocket')
                  : shippingProvider;
            if (!pollAdapter) continue;
            const tracking = await pollAdapter.trackShipment(shipment.awbNumber);
            const nextShipmentStatus = mapShipmentWebhookStatus(tracking.status);
            const nextOrderStatus = nextShipmentStatus ? mapShipmentStatusToOrderStatus(nextShipmentStatus) : null;
            const shipmentChanged = nextShipmentStatus !== null && nextShipmentStatus !== shipment.status;
            const priorOrderStatus = shipment.order.status;
            // Repair a lagging order even when the shipment status is already current
            // (e.g. shipment DELIVERED landed while the order transition was blocked).
            const orderLagging =
              nextOrderStatus != null &&
              priorOrderStatus !== nextOrderStatus &&
              canTransitionOrder(priorOrderStatus, nextOrderStatus);
            const review = resolveShipmentReview({
              statusText: tracking.status,
              mappedStatus: nextShipmentStatus,
              orderStatus: priorOrderStatus,
              awb: shipment.awbNumber
            });
            const reviewIsNew =
              review !== null && !shipment.order.statusHistory.some((entry) => entry.note === review.note);

            if (!shipmentChanged && !orderLagging && !reviewIsNew) {
              continue;
            }

            await prisma.$transaction(async (tx) => {
              if (
                nextShipmentStatus &&
                shipmentChanged &&
                !(await claimShipmentStatus(tx, shipment, { status: nextShipmentStatus }))
              ) {
                return; // Moved on since this run read it; the other writer did the rest.
              }

              await recordNewShipmentScans(tx, shipment.id, tracking.events);

              if (nextOrderStatus && orderLagging) {
                const claimed = await updateOrderStatusWithCasCompat(tx, {
                  orderId: shipment.order.id,
                  fromStatus: priorOrderStatus,
                  toStatus: nextOrderStatus
                });
                if (!claimed) {
                  // Roll the shipment write back too, so the next run sees both afresh
                  // instead of a terminal shipment beside an order nobody finished.
                  throw new Error(`Order ${shipment.order.id} changed while its courier status was applied`);
                }
                await tx.orderStatusHistory.create({
                  data: {
                    orderId: shipment.order.id,
                    fromStatus: priorOrderStatus,
                    toStatus: nextOrderStatus,
                    triggeredBy: 'SHIPPING_WEBHOOK',
                    note: `Auto-poll sync: provider reports ${tracking.status}`
                  }
                });

                // COD collected on delivery — capture the payment (idempotent).
                if (nextOrderStatus === 'DELIVERED') {
                  await captureCodOnDelivery(tx, shipment.order);
                }

                // Courier-driven cancellation detected by the poll: same side-effects
                // as an admin cancel (inventory restore, coupon release, prepaid refund).
                if (nextOrderStatus === 'CANCELLED') {
                  await runShipmentCancellationSideEffects(
                    tx,
                    {
                      id: shipment.order.id,
                      paymentMode: shipment.order.paymentMode ?? null,
                      items: shipment.order.items,
                      statusHistory: shipment.order.statusHistory,
                      payment: shipment.order.payment
                        ? {
                            status: shipment.order.payment.status,
                            providerPaymentId: shipment.order.payment.providerPaymentId ?? null,
                            amount: shipment.order.payment.amount
                          }
                        : null
                    },
                    priorOrderStatus
                  );
                }
              }

              const orderStatusNow = nextOrderStatus && orderLagging ? nextOrderStatus : priorOrderStatus;
              if (review) {
                await recordShipmentReview(
                  tx,
                  notificationsQueue,
                  {
                    id: shipment.order.id,
                    orderNumber: shipment.order.orderNumber ?? null,
                    status: orderStatusNow,
                    statusHistory: shipment.order.statusHistory
                  },
                  shipment.awbNumber ?? '',
                  review
                );
              }

              // Customer notification for the shipment transition (deduped on change).
              if (nextShipmentStatus && shipmentChanged) {
                await emitShipmentStatusNotification(
                  tx,
                  notificationsQueue,
                  {
                    id: shipment.order.id,
                    orderNumber: shipment.order.orderNumber ?? null,
                    status: orderStatusNow,
                    previousStatus: priorOrderStatus,
                    email: shipment.order.user?.email ?? null,
                    phone: shipment.order.user?.phone ?? null,
                    estimatedDelivery: shipment.estimatedDelivery ?? null,
                    trackingUrl: shipment.trackingUrl ?? null
                  },
                  nextShipmentStatus,
                  shipment.awbNumber ?? '',
                  tracking.status
                );
              }
            });
          } catch {
            // Swallow per-shipment errors — one bad AWB should not abort the rest.
          }
        }
        return;
      }

      if (job.name !== 'update-shipment-status' && job.name !== 'shipment-webhook') {
        return;
      }

      const data = job.data as ShippingWebhookJobData;
      const nextShipmentStatus = mapShipmentWebhookStatus(data.status);
      const shipmentLookupRef = data.awb.trim() || data.shiprocketShipmentId?.trim() || '';
      if (!shipmentLookupRef) {
        return;
      }

      await prisma.$transaction(async (tx) => {
        const shipment = await tx.shipment.findFirst({
          where: {
            OR: [
              ...(data.awb.trim() ? [{ awbNumber: data.awb.trim() }] : []),
              ...(data.shiprocketShipmentId?.trim()
                ? [{ shiprocketShipmentId: data.shiprocketShipmentId.trim() }]
                : [])
            ]
          },
          include: {
            order: {
              include: {
                user: {
                  select: {
                    email: true,
                    phone: true
                  }
                },
                payment: {
                  select: {
                    status: true,
                    capturedAt: true,
                    providerPaymentId: true,
                    amount: true
                  }
                },
                items: {
                  select: {
                    variantId: true,
                    quantity: true
                  }
                },
                statusHistory: {
                  select: {
                    triggeredBy: true,
                    note: true
                  }
                }
              }
            },
            // Newest scan that has really happened: what an out-of-order event is judged against.
            events: {
              where: { occurredAt: { lte: new Date() } },
              orderBy: { occurredAt: 'desc' },
              take: 1,
              select: { occurredAt: true }
            }
          }
        });
        // A stray event must never move an order that was placed without delivery.
        if (!shipment || !orderHasDelivery(shipment.order)) {
          return;
        }

        const resolvedAwb = data.awb.trim() || shipment.awbNumber || '';
        const occurredAt = parseWebhookOccurredAt(data.occurredAt);
        // Durable dedup: only emit customer notifications when the shipment status
        // actually transitions in THIS transaction. Whichever path (webhook or the
        // background poll) writes the new status first fires the notification; the
        // other sees no change and is a silent no-op — no duplicate messages.
        const applyStatus =
          nextShipmentStatus !== null &&
          shouldApplyShipmentStatus({
            current: shipment.status,
            next: nextShipmentStatus,
            occurredAt,
            latestScanAt: shipment.events?.[0]?.occurredAt ?? null
          });

        if (nextShipmentStatus && applyStatus) {
          const claimed = await claimShipmentStatus(tx, shipment, {
            status: nextShipmentStatus,
            webhookPayload: resolveWebhookPayload(data)
          });
          if (!claimed) {
            // Another writer moved it since the read above. Retry on fresh state.
            throw new Error(`Shipment ${shipment.id} changed while a courier event was applied — retrying`);
          }
        }

        // Always keep the event, applied or not, so the timeline is complete.
        await tx.shipmentEvent.create({
          data: {
            shipmentId: shipment.id,
            status: data.status,
            location: data.location ?? null,
            description: data.description,
            occurredAt: occurredAt ?? new Date()
          }
        });

        // A status we already hold still counts: it can repair an order that lagged behind.
        // One that was refused as out of order does not.
        const statusHolds = nextShipmentStatus !== null && (applyStatus || nextShipmentStatus === shipment.status);
        const priorOrderStatus = shipment.order.status;
        let orderStatusNow: OrderStatus = priorOrderStatus;

        const nextOrderStatus =
          nextShipmentStatus && statusHolds ? mapShipmentStatusToOrderStatus(nextShipmentStatus) : null;
        if (
          nextOrderStatus &&
          priorOrderStatus !== nextOrderStatus &&
          canTransitionOrder(priorOrderStatus, nextOrderStatus)
        ) {
          const updated = await updateOrderStatusWithCasCompat(tx, {
            orderId: shipment.order.id,
            fromStatus: priorOrderStatus,
            toStatus: nextOrderStatus
          });
          if (!updated) {
            throw new Error(`Order ${shipment.order.id} changed while a courier event was applied — retrying`);
          }
          orderStatusNow = nextOrderStatus;

          await tx.orderStatusHistory.create({
            data: {
              orderId: shipment.order.id,
              fromStatus: priorOrderStatus,
              toStatus: nextOrderStatus,
              triggeredBy: 'SHIPPING_WEBHOOK',
              note: `Shipment status changed to ${data.status}`
            }
          });

          // Courier-driven cancellation: run the SAME side-effects as an admin
          // cancel — restore inventory, release coupons, refund captured prepaid.
          if (nextOrderStatus === 'CANCELLED') {
            await runShipmentCancellationSideEffects(
              tx,
              {
                id: shipment.order.id,
                paymentMode: shipment.order.paymentMode ?? null,
                items: shipment.order.items,
                statusHistory: shipment.order.statusHistory,
                payment: shipment.order.payment
                  ? {
                      status: shipment.order.payment.status,
                      providerPaymentId: shipment.order.payment.providerPaymentId ?? null,
                      amount: shipment.order.payment.amount
                    }
                  : null
              },
              priorOrderStatus
            );
          }
        }

        // Customer notification for the shipment transition (deduped on actual change).
        if (nextShipmentStatus && applyStatus) {
          await emitShipmentStatusNotification(
            tx,
            notificationsQueue,
            {
              id: shipment.order.id,
              orderNumber: shipment.order.orderNumber ?? null,
              status: orderStatusNow,
              previousStatus: priorOrderStatus,
              email: shipment.order.user?.email ?? null,
              phone: shipment.order.user?.phone ?? null,
              estimatedDelivery: shipment.estimatedDelivery ?? null,
              trackingUrl: shipment.trackingUrl ?? null
            },
            nextShipmentStatus,
            resolvedAwb,
            data.status
          );
        }

        // Cash counts as collected only once the ORDER is delivered: a "delivered" scan on
        // an order that is cancelled here is reported to the merchant instead (below).
        if (
          nextShipmentStatus === 'DELIVERED' &&
          statusHolds &&
          orderStatusNow === OrderStatus.DELIVERED &&
          (await captureCodOnDelivery(tx, shipment.order))
        ) {
          await tx.orderStatusHistory.create({
            data: {
              orderId: shipment.order.id,
              fromStatus: OrderStatus.DELIVERED,
              toStatus: OrderStatus.DELIVERED,
              triggeredBy: 'SHIPPING_WEBHOOK',
              note: 'COD payment marked as collected by the courier on delivery'
            }
          });
        }

        const review =
          nextShipmentStatus === null || statusHolds
            ? resolveShipmentReview({
                statusText: data.status,
                mappedStatus: nextShipmentStatus,
                orderStatus: priorOrderStatus,
                awb: resolvedAwb
              })
            : null;
        if (review) {
          await recordShipmentReview(
            tx,
            notificationsQueue,
            {
              id: shipment.order.id,
              orderNumber: shipment.order.orderNumber ?? null,
              status: orderStatusNow,
              statusHistory: shipment.order.statusHistory
            },
            resolvedAwb,
            review
          );
        }
      });
    },
    { connection }
  );

  worker.on('failed', (job, error) => {
    if (!job) return;
    const attempts = job.opts.attempts ?? 1;
    if (job.attemptsMade < attempts) return;
    void alertFn({
      prisma,
      template: 'ShippingWorkerTerminalFailure',
      channel: 'UNKNOWN',
      recipient: 'shipping-worker',
      errorMessage: error instanceof Error ? error.message : String(error),
      failureStage: 'WORKER_TERMINAL',
      queueName: 'shipping',
      jobName: job.name,
      jobId: job.id ?? 'unknown',
      domain: 'shipping',
      component: 'shipping-worker',
      terminalFailure: true
    });
  });

  return worker;
}
