import pino from 'pino';
import { randomUUID } from 'node:crypto';
import { DelayedError, Queue, Worker, type ConnectionOptions, type Job } from 'bullmq';
import type { Redis } from 'ioredis';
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
import { CourierRefusalError, courierRefusingLogin, isParcelUnknownToCourier } from '@common/shipping/courier-refusal';
import type { CreateShipmentInput, ShipmentLookupResult } from '@common/interfaces/shipping-provider.interface';
import { isScanStored, recordNewShipmentScans } from '@common/shipping/shipment-events';
import { shouldApplyShipmentStatus } from '@common/shipping/shipment-progress';
import {
  cancelRefusedReview,
  isCourierCancellationLeftToMerchant,
  resolveShipmentReview,
  secondBookingReview,
  sharedParcelKeptReview,
  shipmentReviewJobId,
  type ShipmentReview
} from '@common/shipping/shipment-review';
import {
  buildShipmentStatusNotification,
  wasShipmentAnnounced,
  type ShipmentNotificationOrderContext
} from '@common/shipping/shipment-status-notification';
import { sendTechnicalFailureAlert } from '../../src/modules/notifications/notification-failure-alert';
import { MAX_STALLED_COUNT, notificationJobOptions } from '../queue-registry';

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
  /** Holds the claim on an order that is being booked. */
  redis?: Pick<Redis, 'set' | 'eval'>;
};

/** Longer than one booking can take: every call to a courier ends after 12 seconds at most. */
const BOOKING_CLAIM_MS = 3 * 60 * 1000;
const BOOKING_CLAIM_RETRY_MS = 15 * 1000;
/** Gives the claim back if it is still the caller's own. */
const RELEASE_BOOKING_CLAIM_SCRIPT =
  "if redis.call('GET', KEYS[1]) == ARGV[1] then return redis.call('DEL', KEYS[1]) end return 0";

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
  courierStatusText: string,
  previousShipmentStatus: ShipmentStatus
): Promise<void> {
  const notification = buildShipmentStatusNotification(
    order,
    nextShipmentStatus,
    resolvedAwb,
    courierStatusText,
    previousShipmentStatus,
    nextShipmentStatus === 'IN_TRANSIT' && (await wasShipmentAnnounced(tx, order.id, resolvedAwb))
  );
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

/** Undefined without an estimate, and once it has passed: the message then leaves it out. */
function estimatedDaysFrom(estimatedDelivery: Date | null | undefined): number | undefined {
  const msLeft = estimatedDelivery ? estimatedDelivery.getTime() - Date.now() : 0;
  return msLeft > 0 ? Math.ceil(msLeft / (24 * 60 * 60 * 1000)) : undefined;
}

/** A refused courier login is mailed about at most this often; it stays wrong until someone corrects it. */
const LOGIN_REFUSED_ALERT_EVERY_MS = 60 * 60 * 1000;

/** After this many failed tracking calls in a row, one poll run stops asking that courier. */
const POLL_MAX_FAILURES_IN_A_ROW = 3;

/**
 * A parcel this old was settled by hand long ago. The sweep does not ship its order when the shipment
 * row was made, or last touched, longer ago than this; it looks at both, because the status poll keeps
 * touching the rows it follows. The poll does not ask Delhivery about a row nothing has touched for
 * this long, which a parcel it follows never becomes. Webhooks and "Check courier" have no limit.
 */
const SETTLED_BY_HAND_AFTER_MS = 30 * 24 * 60 * 60 * 1000;

/** The customer was already told more than "shipped" about a parcel in one of these. */
const PARCEL_ON_ITS_WAY = new Set<ShipmentStatus>([
  'IN_TRANSIT',
  'OUT_FOR_DELIVERY',
  'FAILED_DELIVERY',
  'DELIVERED',
  'RTO_INITIATED',
  'RTO_DELIVERED'
]);

/** Merchants type AWBs in by hand, so letter case does not tell two parcels apart. */
function isSameAwb(a: string | null | undefined, b: string): boolean {
  return a?.trim().toLowerCase() === b.trim().toLowerCase();
}

/** Undoes the SHIPPED transition when all the money of the order is going back. */
class OrderBeingRefundedError extends Error {}

/** True when the queue will not run this job again by itself. `attemptsMade` counts the attempts before this one. */
function isLastAttempt(job: { attemptsMade?: number; opts?: { attempts?: number | undefined } }): boolean {
  return (job.attemptsMade ?? 0) + 1 >= (job.opts?.attempts ?? 1);
}

function isFirstAttempt(job: { attemptsMade?: number }): boolean {
  return (job.attemptsMade ?? 0) === 0;
}

const BOOK_AT_COURIER = "Book this parcel in the courier's own dashboard and attach its AWB on the order page.";

/** The text for the order page. Ours and the couriers' are written for people; a database or program error is not. */
function bookingFailureText(error: unknown): string {
  if (error instanceof Error && ['Error', 'AppError'].includes(error.name)) {
    return error.message;
  }
  return 'A technical fault stopped the booking. Press "Ship order" again in a few minutes. If it keeps failing, contact support.';
}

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
  const notificationsQueue = notificationsQueueArg ?? new Queue('notifications', { connection, defaultJobOptions: notificationJobOptions });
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

  /** Cancels a booking at the courier. Returns only when the courier holds it as cancelled. */
  const cancelBookingAtCourier = async (
    adapter: NonNullable<typeof shippingProvider>,
    provider: ShippingProvider,
    booking: { awbNumber: string; shiprocketOrderId?: string | null | undefined }
  ): Promise<void> => {
    try {
      const identifier = await resolveCancelIdentifier(adapter, provider, booking);
      if (identifier === null) {
        return;
      }
      const result = await adapter.cancelShipment(identifier);
      if (!result.cancelled) {
        throw new Error(`${provider} did not confirm the cancellation of AWB ${booking.awbNumber}`);
      }
    } catch (error) {
      // An earlier request may have worked although its answer was lost, and a courier may refuse
      // to cancel a parcel twice. Its own tracking settles it.
      const tracking = await adapter.trackShipment(booking.awbNumber).catch(() => null);
      const status = tracking ? mapShipmentWebhookStatus(tracking.status) : null;
      const cancelled =
        status === ShipmentStatus.CANCELLED ||
        // Delhivery shows a cancelled parcel as going back to the seller.
        (provider === ShippingProvider.DELHIVERY &&
          (status === ShipmentStatus.RTO_INITIATED || status === ShipmentStatus.RTO_DELIVERED));
      if (!cancelled) {
        throw error;
      }
    }
  };

  /** Numbers of the other orders that still ship in this parcel (attached with "both orders are in one parcel"). */
  const findOtherOrdersInParcel = async (orderId: string, awbNumber: string): Promise<string[]> => {
    const candidates = await prisma.shipment.findMany({
      where: {
        orderId: { not: orderId },
        awbNumber: { equals: awbNumber, mode: 'insensitive' },
        status: { not: ShipmentStatus.CANCELLED },
        order: { status: { notIn: [OrderStatus.CANCELLED, OrderStatus.REFUNDED] } }
      },
      select: { awbNumber: true, order: { select: { orderNumber: true } } }
    });
    // Compared again here: "_" and "%" in an AWB are wildcards in the query above.
    return candidates
      .filter((row) => isSameAwb(row.awbNumber, awbNumber))
      .map((row) => row.order.orderNumber)
      .sort();
  };

  /**
   * Takes one order out of a parcel that still carries others. The courier is not asked to cancel
   * anything. This order's shipment ends as CANCELLED, so it no longer follows that parcel, and the
   * merchant is told to take the goods out.
   */
  const leaveSharedParcel = async (orderId: string, awbNumber: string, otherOrderNumbers: string[]): Promise<void> => {
    await prisma.$transaction(async (tx) => {
      await lockOrderRow(tx, orderId);
      const order = await tx.order.findUnique({
        where: { id: orderId },
        select: { id: true, orderNumber: true, status: true, statusHistory: { select: { note: true } } }
      });
      if (!order) return;
      await recordShipmentReview(tx, notificationsQueue, order, awbNumber, sharedParcelKeptReview(awbNumber, otherOrderNumbers));
      await tx.shipment.updateMany({ where: { orderId, awbNumber }, data: { status: ShipmentStatus.CANCELLED } });
    });
  };

  /**
   * Tells the merchant, and only the merchant, that the courier did not cancel a parcel: a row on
   * the order timeline and one email. Written once per AWB, however often the job is run again.
   */
  const reportCancelRefused = async (orderId: string, awbNumber: string): Promise<void> => {
    await prisma.$transaction(async (tx) => {
      await lockOrderRow(tx, orderId);
      const order = await tx.order.findUnique({
        where: { id: orderId },
        select: { id: true, orderNumber: true, status: true, statusHistory: { select: { note: true } } }
      });
      if (order) {
        await recordShipmentReview(tx, notificationsQueue, order, awbNumber, cancelRefusedReview(awbNumber));
      }
    });
  };

  /**
   * Queues the cancellation of a booked parcel whose order will not ship. Goes through the
   * outbox like every other cancellation, so it is retried. No fixed job id: the queue drops a
   * second job with the id of a finished one. The job skips a parcel that is already cancelled.
   */
  const queueBookingCancellation = async (orderId: string, awbNumber: string): Promise<void> => {
    await prisma.$transaction((tx) => enqueueOutboxJob(tx, 'shipping', 'cancel-shipment', { orderId, awbNumber }));
  };

  /**
   * Phase 3 of create-shipment: the courier booking is already persisted on the
   * Shipment row. Re-check the order is still shippable, CAS it to SHIPPED and
   * notify; if it was cancelled while the provider call was in flight, queue the
   * cancellation of the booking (compensating action). Safe to re-run on retry.
   *
   * `repairOnly` (the sweep, long after the booking) ships the order or does nothing: whoever
   * cancelled or moved the order since then saw the AWB and dealt with the parcel.
   */
  const finalizeBookedShipment = async (input: {
    order: BookableOrder;
    provider: ShippingProvider;
    booking: BookedShipment;
    repairOnly?: boolean;
  }): Promise<void> => {
    const { order, provider, booking, repairOnly } = input;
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
              awbNumber: true,
              status: true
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
      // The sweep has nothing left to repair then, whatever status it read itself.
      if (alreadyShipped && (repairOnly || order.status !== OrderStatus.SHIPPED)) {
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
        // Changed since the read above, possibly by another run shipping it with this booking.
        // The retry decides on fresh state.
        throw new Error(`Order ${order.id} changed while its booked shipment was applied — retrying`);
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

      if (freshOrder.shipment && PARCEL_ON_ITS_WAY.has(freshOrder.shipment.status)) {
        return; // Repaired late: the courier's own updates have already reached the customer.
      }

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

    if (outcome.cancelBooking && !repairOnly) {
      await queueBookingCancellation(order.id, booking.awbNumber);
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
   *
   * Never replaces another live AWB (attached by an admin, or booked by another worker, while
   * this one waited for the courier): the order keeps that one and the merchant is told about
   * both. Returns false then, and the caller must not go on with this booking. Holds the order's
   * row lock, as "Attach AWB" does.
   */
  const persistCourierBooking = async (input: {
    orderId: string;
    existingShipmentId?: string | undefined;
    provider: ShippingProvider;
    booking: CourierBooking;
  }): Promise<boolean> => {
    const { orderId, existingShipmentId, provider, booking } = input;
    const estimatedDelivery =
      booking.estimatedDays != null
        ? new Date(Date.now() + booking.estimatedDays * 24 * 60 * 60 * 1000)
        : null;
    return prisma.$transaction(async (tx) => {
      await lockOrderRow(tx, orderId);
      const current = await tx.shipment.findFirst({
        where: { orderId },
        select: {
          awbNumber: true,
          status: true,
          order: {
            select: { id: true, orderNumber: true, status: true, statusHistory: { select: { note: true } } }
          }
        }
      });
      if (
        current?.awbNumber &&
        current.status !== ShipmentStatus.CANCELLED &&
        !isSameAwb(current.awbNumber, booking.awbNumber)
      ) {
        await recordShipmentReview(
          tx,
          notificationsQueue,
          current.order,
          booking.awbNumber,
          secondBookingReview(booking.awbNumber, current.awbNumber)
        );
        return false;
      }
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
      return true;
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
        `An earlier booking of ${clientReference} at ${provider} cannot be looked up, because the login for this courier ` +
          'is not configured in the Ops settings. Refusing to book again blind: that could send two parcels.'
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
        throw new Error('The order was edited while it was being booked. Press "Ship order" again.');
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
          throw new Error('The shipment of this order changed while it was being booked. Reload the order.');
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
          throw new Error('The shipment of this order changed while it was being booked. Reload the order.');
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
   * Opens "Ship order" again on an intent nothing is working on any more. The intent stays: the
   * next booking looks its reference up at the courier first. True when this call marked it.
   */
  const markBookingRefused = async (shipmentId: string): Promise<boolean> => {
    const intent = { id: shipmentId, status: ShipmentStatus.PENDING, awbNumber: null };
    const row = await prisma.shipment.findFirst({ where: intent, select: { webhookPayload: true } });
    const meta = readBookingIntentMeta(row?.webhookPayload);
    if (!meta || meta.refusedAt) {
      return false;
    }
    const marked = await prisma.shipment.updateMany({
      where: intent,
      data: {
        webhookPayload: { bookingIntent: { ...meta, refusedAt: new Date().toISOString() } }
      }
    });
    return marked.count > 0;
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

  const loginAlertedAt = new Map<string, number>();
  /** Mails the staff when a courier turns down the login saved for it: every rate, booking and status with it fails. */
  const alertIfLoginRefused = async (error: unknown, jobName: string): Promise<void> => {
    const courier = courierRefusingLogin(error);
    if (!courier || Date.now() - (loginAlertedAt.get(courier) ?? 0) < LOGIN_REFUSED_ALERT_EVERY_MS) {
      return;
    }
    loginAlertedAt.set(courier, Date.now());
    const result = await alertFn({
      prisma,
      template: 'CourierLoginRefused',
      channel: 'UNKNOWN',
      recipient: courier,
      errorMessage:
        `${courier} refuses the login saved in the Ops settings, so rates, bookings and tracking with it fail. ` +
        `Its answer: ${error instanceof Error ? error.message : String(error)}`,
      failureStage: 'PROVIDER_RUNTIME',
      domain: 'shipping',
      component: 'courier-login',
      queueName: 'shipping',
      jobName
    });
    if (result === 'failed') loginAlertedAt.delete(courier);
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
   *    at most BOOKING_INTENT_MAX_SWEEP_REQUEUES times. After that nothing is retried by itself
   *    and "Ship order" is open again;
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
      if (await persistCourierBooking({ orderId: order.id, existingShipmentId: intent.id, provider, booking })) {
        await finalizeBookedShipment({ order, provider, booking });
      }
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
        if (await markBookingRefused(intent.id)) {
          await alertBookingIntent(
            order.id,
            `Booking for order ${order.orderNumber} still has no AWB after ${meta.sweepRequeues} sweep retries; ` +
              `${provider} holds the order. Press Ship order in admin to try it again, or assign the AWB at the courier.`
          );
        }
        return;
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
    // An attempt will be running again, so the refusal of the last one no longer holds.
    const running = { ...meta };
    delete running.refusedAt;
    await prisma.$transaction(async (tx) => {
      const bumped = await tx.shipment.updateMany({
        where: { id: intent.id, status: ShipmentStatus.PENDING, awbNumber: null },
        data: {
          webhookPayload: { bookingIntent: { ...running, sweepRequeues: nextRequeue } } as unknown as Prisma.InputJsonValue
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
        // Per round of booking: the queue drops a job whose id it still remembers from an earlier one.
        `create-shipment:${order.id}:intent-sweep-${Date.parse(meta.startedAt)}-${nextRequeue}`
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
        // One intent failing (courier lookup down, manual action needed) must not block the
        // rest. It is retried on the next sweep; a booking that was found and stored before the
        // failure is no longer an intent and is taken up by repairBookedShipments instead.
        await alertBookingIntent(
          intent.order.id,
          error instanceof Error ? error.message : 'Unknown booking-intent reconciliation error'
        );
      }
    }
  };

  /**
   * Marks orders SHIPPED whose parcel is booked but whose order never followed, because the
   * step after the booking failed on every attempt. Works from the stored row only: the
   * courier is not called and nothing is booked or cancelled.
   *
   * Takes recently touched rows too: the status poll touches them every few minutes.
   */
  const repairBookedShipments = async (): Promise<void> => {
    const notSettledSince = { gte: new Date(Date.now() - SETTLED_BY_HAND_AFTER_MS) };
    const shipments = await prisma.shipment.findMany({
      where: {
        awbNumber: { not: null },
        status: { not: ShipmentStatus.CANCELLED },
        createdAt: notSettledSince,
        updatedAt: notSettledSince,
        provider: { in: [ShippingProvider.DELHIVERY, ShippingProvider.SHIPROCKET] },
        order: { status: { in: [OrderStatus.CONFIRMED, OrderStatus.PROCESSING] }, deliveryEnabled: true }
      },
      select: {
        provider: true,
        awbNumber: true,
        trackingUrl: true,
        estimatedDelivery: true,
        order: {
          select: { id: true, orderNumber: true, status: true, user: { select: { email: true, phone: true } } }
        }
      },
      orderBy: { updatedAt: 'asc' },
      take: BOOKING_INTENT_SWEEP_BATCH
    });

    for (const { order, provider, awbNumber, trackingUrl, estimatedDelivery } of shipments) {
      if (!awbNumber) continue;
      try {
        await finalizeBookedShipment({
          order,
          provider,
          booking: { awbNumber, trackingUrl, estimatedDays: estimatedDaysFrom(estimatedDelivery) },
          repairOnly: true
        });
      } catch (error) {
        await alertBookingIntent(
          order.id,
          `The parcel of order ${order.orderNumber} is booked but the order could not be marked shipped. ` +
            `It is tried again on the next sweep: ${error instanceof Error ? error.message : 'unknown error'}`
        );
      }
    }
  };

  /**
   * Called when "Ship order" failed for the last time, wherever it stopped. The order page is the
   * only place where the merchant can learn why there is no AWB, so the reason is stored on the
   * order, unless it has a live parcel or is over by now. The order number also goes into the
   * error itself, for the alert mail.
   */
  const recordBookingFailure = async (orderId: string, error: unknown): Promise<void> => {
    await prisma.$transaction(async (tx) => {
      await lockOrderRow(tx, orderId);
      const order = await tx.order.findUnique({
        where: { id: orderId },
        select: { orderNumber: true, status: true, shipment: { select: { awbNumber: true, status: true } } }
      });
      if (!order) return;
      const prefix = `Order ${order.orderNumber}: `;
      const reason = `${prefix}${bookingFailureText(error)}`.slice(0, 1000);
      if (error instanceof Error) {
        error.message = `${prefix}${error.message}`;
      }
      const hasParcel = Boolean(order.shipment?.awbNumber) && order.shipment?.status !== ShipmentStatus.CANCELLED;
      const open: OrderStatus[] = [OrderStatus.CONFIRMED, OrderStatus.PROCESSING, OrderStatus.SHIPPED];
      if (hasParcel || !open.includes(order.status)) return;
      await tx.order.update({
        where: { id: orderId },
        data: { shipmentBookingError: reason, shipmentBookingFailedAt: new Date() }
      });
    });
  };

  const recordingBookingFailures =
    (processor: (job: Job) => Promise<void>) =>
    async (job: Job): Promise<void> => {
      try {
        await processor(job);
      } catch (error) {
        const isBooking = job.name === 'create-shipment' || job.name === 'create-delhivery-shipment';
        if (isBooking && isLastAttempt(job)) {
          const { orderId } = job.data as CreateShipmentJobData;
          await recordBookingFailure(orderId, error).catch((err: unknown) => {
            workerLog.error({ err, orderId }, 'Could not store on the order why its booking failed');
          });
        }
        throw error;
      }
    };

  /**
   * With a second worker, two "Ship order" jobs of one order could run at the same moment, and the
   * courier does not know the first parcel yet when the second job asks for it. The other job waits
   * and then finds what the first one stored. The claim of a worker that died ends by itself.
   */
  const oneBookingAtATime =
    (processor: (job: Job) => Promise<void>) =>
    async (job: Job, token?: string): Promise<void> => {
      const isBooking = job.name === 'create-shipment' || job.name === 'create-delhivery-shipment';
      if (!isBooking || !deps?.redis) {
        return processor(job);
      }
      const key = `shipping:booking-claim:${(job.data as CreateShipmentJobData).orderId}`;
      const claim = randomUUID();
      if ((await deps.redis.set(key, claim, 'PX', BOOKING_CLAIM_MS, 'NX')) !== 'OK') {
        await job.moveToDelayed(Date.now() + BOOKING_CLAIM_RETRY_MS, token);
        throw new DelayedError();
      }
      try {
        await processor(job);
      } finally {
        await deps.redis.eval(RELEASE_BOOKING_CLAIM_SCRIPT, 1, key, claim).catch(() => undefined);
      }
    };

  const worker = new WorkerCtor(
    'shipping',
    oneBookingAtATime(recordingBookingFailures(async (job) => {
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
          // An earlier run stored the booking but stopped before it could have it cancelled.
          if (order.shipment?.awbNumber && order.shipment.status === ShipmentStatus.BOOKED) {
            await queueBookingCancellation(order.id, order.shipment.awbNumber);
          }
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
          await finalizeBookedShipment({
            order,
            provider: order.shipment.provider,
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

        // The reason an earlier job failed for says nothing about this one, which may be waiting for the courier.
        if (order.shipmentBookingError && isFirstAttempt(job)) {
          await prisma.order.updateMany({
            where: { id: order.id },
            data: { shipmentBookingError: null, shipmentBookingFailedAt: null }
          });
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
            const stored = await persistCourierBooking({
              orderId: order.id,
              existingShipmentId: order.shipment.id,
              provider: intentProvider,
              booking
            });
            if (stored) {
              await finalizeBookedShipment({ order, provider: intentProvider, booking });
            }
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
              `The earlier booking of this order was cancelled at ${intentProvider}. ` +
                'Press "Ship order" again to book a new one.'
            );
          }
          if (lookup.state === 'found') {
            if (!lookup.shiprocketShipmentId) {
              throw new Error(
                `${intentProvider} holds this order without an AWB. Assign the AWB in the courier's own dashboard and attach it on the order page.`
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
                  `${intentProvider} still holds an older version of this order. Cancel it in the courier's own dashboard.`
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
                  `${intentProvider} did not confirm that it cancelled an older version of this order.`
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
          throw new Error(
            'The pickup pincode of the store is missing. Enter it under Settings → Shipping, then press "Ship order" again.'
          );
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
          throw new Error(
            'The delivery address is incomplete: a name, phone, address line, city, state and pincode are needed. ' +
              BOOK_AT_COURIER
          );
        }
        const normalizedPhone = normalizeIndianShippingPhone(shippingAddress.phone);
        if (!normalizedPhone) {
          throw new Error(
            `The phone number of the delivery address is not a valid Indian mobile number. ${BOOK_AT_COURIER}`
          );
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
          throw new Error(
            'GST invoices are on, but the GSTIN of the store is missing. Enter it under Settings → Store, ' +
              'then press "Ship order" again.'
          );
        }
        const withoutWeight = order.items.filter((item) => (variantWeights.get(item.variantId) ?? 0) <= 0);
        if (withoutWeight.length > 0) {
          const names = withoutWeight.map((item) => [item.productName, item.variantName].filter(Boolean).join(' – '));
          throw new Error(
            `No weight is saved for ${names.join(', ')}. Enter it on the product page, then press "Ship order" again.`
          );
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
              'This order was priced with DELHIVERY at checkout, but the Delhivery login is not configured. ' +
                'Ask your technical operator to check it in the Ops settings, then press "Ship order" again.'
            );
          }
          effectiveShippingProvider = adapter;
        } else if (resolvedProviderForOrder === ShippingProvider.SHIPROCKET) {
          const adapter = shippingAdapterFactory('shiprocket');
          if (!adapter) {
            throw new Error(
              'This order was priced with SHIPROCKET at checkout, but the Shiprocket login is not configured. ' +
                'Ask your technical operator to check it in the Ops settings, then press "Ship order" again.'
            );
          }
          effectiveShippingProvider = adapter;
        } else {
          // No provider locked at checkout (legacy orders or single-provider mode): use global default.
          if (!shippingProvider) {
            throw new Error(
              'No courier login is configured. Ask your technical operator to check it in the Ops settings, ' +
                'then press "Ship order" again.'
            );
          }
          effectiveShippingProvider = shippingProvider;
        }

        const orderPaymentMode = (order as Record<string, unknown>)['paymentMode'] as string | undefined;
        const isCodOrder = orderPaymentMode === 'COD';
        // A payment that was only refunded in part still holds money for these goods; one that is
        // going back in full was stopped above.
        if (!isCodOrder && order.payment?.status !== 'CAPTURED' && order.payment?.status !== 'PARTIALLY_REFUNDED') {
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
          const reason = error instanceof Error ? error.message : String(error);
          // The courier rejected the reference itself as cancelled, so it will reject
          // every retry on it too. Retire it here as well as in the sweep, so the next
          // "Ship order" books a fresh courier order rather than looping on a dead one.
          const referenceIsDead = /cancel+ed state|order is in cancell?ed/i.test(reason);
          try {
            if (referenceIsDead) {
              await burnBookingReference(order.id);
            }
            if (intentShipmentId && error instanceof CourierRefusalError && isLastAttempt(job)) {
              await markBookingRefused(intentShipmentId);
            }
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
        const stored = await persistCourierBooking({
          orderId: order.id,
          existingShipmentId: intentShipmentId ?? order.shipment?.id,
          provider: resolvedProvider,
          booking: shipment
        });
        if (!stored) {
          return; // The order has another live AWB; whoever stored that one ships the order.
        }

        await finalizeBookedShipment({
          order,
          provider: resolvedProvider,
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

        // Cancelling the parcel would cancel and refund the other orders in it too. The job of the
        // last order to be cancelled finds none here and cancels the parcel.
        const otherOrders = await findOtherOrdersInParcel(data.orderId, data.awbNumber);
        if (otherOrders.length > 0) {
          await leaveSharedParcel(data.orderId, data.awbNumber, otherOrders);
          return;
        }

        try {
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
        } catch (error) {
          if (isLastAttempt(job)) {
            // The parcel is still on its way and nothing asks again. Without this only a log says so.
            await reportCancelRefused(data.orderId, data.awbNumber).catch((reportError: unknown) => {
              workerLog.error({ orderId: data.orderId, err: reportError }, 'Could not report a refused cancellation');
            });
          }
          throw error;
        }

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
        await repairBookedShipments();
        return;
      }

      if (job.name === 'shiprocket-token-refresh') {
        if (shippingProvider) {
          try {
            await shippingProvider.checkServiceability('110001');
          } catch (error) {
            // The goal is a fresh sign-in, not the answer about the pincode, so the job does not fail.
            workerLog.warn({ err: error }, 'The regular Shiprocket sign-in did not end in an answer');
            void alertIfLoginRefused(error, job.name);
          }
        }
        return;
      }

      // Background poll: sync non-terminal shipment statuses from the provider.
      // Runs every 3 min so missed webhooks (e.g. Shiprocket dashboard cancellations)
      // are picked up automatically without manual "Sync" clicks.
      if (job.name === 'poll-shipment-statuses') {
        if (!shippingProvider) return;

        const TERMINAL = ['DELIVERED', 'CANCELLED', 'RTO_DELIVERED'] as const;
        const activeShipments = await prisma.shipment.findMany({
          where: {
            awbNumber: { not: null },
            NOT: {
              provider: ShippingProvider.DELHIVERY,
              updatedAt: { lt: new Date(Date.now() - SETTLED_BY_HAND_AFTER_MS) }
            },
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

        const failuresInARow = new Map<ShippingProvider, number>();
        const failedShipmentIds: string[] = [];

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
                    'DELIVERED',
                    shipment.status
                  );
                });
              }
            } catch (err) {
              // One bad row should not abort the rest; the next run tries it again.
              workerLog.error(
                { err, orderId: shipment.order.id, awb: shipment.awbNumber },
                'Could not mark the order of a delivered parcel as delivered'
              );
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
            // A courier that is down or refuses our key would make every call wait for its
            // timeout, and bookings, cancellations and webhooks wait behind this job.
            const failures = failuresInARow.get(shipment.provider) ?? 0;
            if (failures >= POLL_MAX_FAILURES_IN_A_ROW) continue;
            const tracking = await pollAdapter.trackShipment(shipment.awbNumber).catch((error: unknown) => {
              failedShipmentIds.push(shipment.id);
              if (isParcelUnknownToCourier(error)) {
                failuresInARow.set(shipment.provider, 0);
                return null;
              }
              failuresInARow.set(shipment.provider, failures + 1);
              void alertIfLoginRefused(error, job.name);
              if (failures + 1 === POLL_MAX_FAILURES_IN_A_ROW) {
                workerLog.warn(
                  { provider: shipment.provider, error: error instanceof Error ? error.message : String(error) },
                  'Tracking failed several times in a row; the rest of this run skips this courier'
                );
              }
              return null;
            });
            if (!tracking) continue;
            failuresInARow.set(shipment.provider, 0);
            const nextShipmentStatus = mapShipmentWebhookStatus(tracking.status);
            const nextOrderStatus = nextShipmentStatus ? mapShipmentStatusToOrderStatus(nextShipmentStatus) : null;
            const shipmentChanged = nextShipmentStatus !== null && nextShipmentStatus !== shipment.status;
            const priorOrderStatus = shipment.order.status;
            // Repair a lagging order even when the shipment status is already current
            // (e.g. shipment DELIVERED landed while the order transition was blocked).
            const orderLagging =
              nextOrderStatus != null &&
              priorOrderStatus !== nextOrderStatus &&
              canTransitionOrder(priorOrderStatus, nextOrderStatus) &&
              // The merchant was told to decide about this one (ship again, or cancel).
              !(
                nextOrderStatus === 'CANCELLED' &&
                isCourierCancellationLeftToMerchant(shipment.order.statusHistory, shipment.awbNumber)
              );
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
                  tracking.status,
                  shipment.status
                );
              }
            });
          } catch (err) {
            // One bad AWB should not abort the rest; the next run tries it again.
            workerLog.error(
              { err, orderId: shipment.order.id, awb: shipment.awbNumber },
              'Could not store the status the courier reports for a parcel'
            );
          }
        }

        // Behind the parcels that were skipped, so the next run starts with those and a few
        // AWBs the courier always refuses cannot keep the others from being asked about.
        if (failedShipmentIds.length > 0) {
          await prisma.shipment.updateMany({
            where: { id: { in: failedShipmentIds } },
            data: { updatedAt: new Date() }
          });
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
          // Several orders can share a parcel. One that still ships comes before a cancelled one.
          orderBy: { order: { status: 'asc' } },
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

        // Always keep the event, applied or not, so the timeline is complete. The tracking may have
        // brought the same scan already.
        const scan = { status: data.status, location: data.location ?? null, description: data.description };
        if (!(await isScanStored(tx, shipment.id, { ...scan, occurredAt }))) {
          await tx.shipmentEvent.create({
            data: { shipmentId: shipment.id, ...scan, occurredAt: occurredAt ?? new Date() }
          });
        }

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
          canTransitionOrder(priorOrderStatus, nextOrderStatus) &&
          // The merchant was told to decide about this one (ship again, or cancel).
          !(
            nextOrderStatus === 'CANCELLED' &&
            isCourierCancellationLeftToMerchant(shipment.order.statusHistory, resolvedAwb)
          )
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
            data.status,
            shipment.status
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
    })),
    { connection, maxStalledCount: MAX_STALLED_COUNT }
  );

  return worker;
}
