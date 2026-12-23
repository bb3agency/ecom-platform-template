import type { OrderStatus, Prisma, ShipmentStatus } from '@prisma/client';

export type ShipmentNotificationOrderContext = {
  id: string;
  orderNumber: string | null;
  /** Order status after the event was applied. */
  status: OrderStatus;
  /** Order status before the event was applied. */
  previousStatus: OrderStatus;
  email: string | null;
  phone: string | null;
  estimatedDelivery: Date | null;
  trackingUrl: string | null;
};

export type ShipmentStatusNotification = {
  /** `send-primary` job payload. */
  payload: {
    email: string | null;
    phone: string | null;
    template: string;
    data: Record<string, unknown>;
  };
  jobId: string;
};

/** The parcel is gone: "delivery attempt failed, please reschedule" would be untrue. */
const PARCEL_GONE = new Set(['LOST', 'DAMAGED', 'DESTROYED', 'DISPOSED_OFF']);

/** Statuses after "shipped" was announced. A parcel that goes back to the hub from one is not shipped again. */
const ALREADY_SHIPPED = new Set<ShipmentStatus>(['IN_TRANSIT', 'OUT_FOR_DELIVERY', 'FAILED_DELIVERY', 'RTO_INITIATED']);

/** Old news for a customer whose order was already marked delivered before the scan came in. */
const BEFORE_OR_AT_DELIVERY = new Set<ShipmentStatus>(['IN_TRANSIT', 'OUT_FOR_DELIVERY', 'DELIVERED']);

/**
 * True when "your order has shipped" was already queued for this parcel: at booking, by "Attach AWB",
 * or by an earlier scan. Remembered by the outbox row, which the clean-up keeps for 60 days.
 */
export async function wasShipmentAnnounced(
  tx: Prisma.TransactionClient,
  orderId: string,
  awb: string
): Promise<boolean> {
  // Typed as optional: the callers also run on clients without an outbox (see enqueue helpers).
  const outbox = (tx as { outboxMessage?: Partial<Prisma.TransactionClient['outboxMessage']> }).outboxMessage;
  if (!outbox?.findFirst) {
    return false;
  }
  const announced = await outbox.findFirst({
    where: {
      queueName: 'notifications',
      AND: [
        { payload: { path: ['template'], equals: 'OrderShipped' } },
        { payload: { path: ['data', 'orderId'], equals: orderId } },
        { payload: { path: ['data', 'awb'], equals: awb } }
      ]
    },
    select: { id: true }
  });
  return announced !== null;
}

/**
 * Single source of truth for shipment-status-driven customer notifications.
 * Used by the webhook, the background poll and the admin "Check courier" sync, so whichever
 * detects the transition first sends the correct template. The dedup jobId names the parcel
 * and the status: the others are a no-op, and a re-shipped parcel is announced again. Callers MUST only use this when they themselves changed the
 * shipment to `nextShipmentStatus` (or repaired a lagging order), so a repeated poll never
 * re-sends.
 *
 * `previousShipmentStatus` is the shipment's status before the event; `alreadyAnnounced` comes from
 * `wasShipmentAnnounced` and matters for IN_TRANSIT only.
 *
 * Returns null when there is nobody to tell or nothing to say.
 */
export function buildShipmentStatusNotification(
  order: ShipmentNotificationOrderContext,
  nextShipmentStatus: ShipmentStatus,
  awb: string,
  courierStatusText: string,
  previousShipmentStatus?: ShipmentStatus,
  alreadyAnnounced = false
): ShipmentStatusNotification | null {
  const { id: orderId, email, phone } = order;
  if (!email && !phone) {
    return null;
  }
  // A parcel still moving after its order was cancelled is the merchant's problem to sort
  // out; "your order has shipped" would only confuse a customer who was refunded.
  const orderClosed = order.status === 'CANCELLED' || order.status === 'REFUNDED';
  if (orderClosed && nextShipmentStatus !== 'CANCELLED') {
    return null;
  }
  if (order.previousStatus === 'DELIVERED' && BEFORE_OR_AT_DELIVERY.has(nextShipmentStatus)) {
    return null;
  }
  // The cancellation message is about the ORDER, so it is sent only when this event cancelled
  // it: not when the order lives on, and not when an admin or the customer already cancelled
  // it (they triggered their own message).
  if (nextShipmentStatus === 'CANCELLED' && (order.status !== 'CANCELLED' || order.previousStatus === 'CANCELLED')) {
    return null;
  }
  const build = (template: string, suffix: string, extra: Record<string, unknown> = {}): ShipmentStatusNotification => ({
    payload: {
      email,
      phone,
      template,
      data: { orderId, orderNumber: order.orderNumber ?? orderId, awb, ...extra }
    },
    jobId: `shipping:primary:${orderId}:${awb}:${suffix}`
  });

  switch (nextShipmentStatus) {
    case 'IN_TRANSIT': {
      if (alreadyAnnounced || (previousShipmentStatus && ALREADY_SHIPPED.has(previousShipmentStatus))) {
        return null;
      }
      // An estimate that has passed is left out.
      const msLeft = order.estimatedDelivery ? order.estimatedDelivery.getTime() - Date.now() : 0;
      const days = msLeft > 0 ? Math.max(1, Math.round(msLeft / (24 * 60 * 60 * 1000))) : undefined;
      // The id the booking uses, so the two can never both be sent.
      return build('OrderShipped', 'shipped', {
        trackingUrl: order.trackingUrl ?? '',
        estimatedDeliveryText:
          days != null ? `Estimated delivery in ${days} day${days === 1 ? '' : 's'}. ` : '',
        ...(days != null ? { estimatedDays: days } : {})
      });
    }
    case 'OUT_FOR_DELIVERY':
      return build('OutForDelivery', 'out-for-delivery');
    case 'DELIVERED':
      return build('OrderDelivered', 'delivered');
    case 'FAILED_DELIVERY': {
      const key = courierStatusText.trim().toUpperCase().replace(/[\s-]+/g, '_');
      return PARCEL_GONE.has(key) ? null : build('FailedDelivery', 'failed-delivery');
    }
    case 'CANCELLED':
      return build('OrderCancelled', 'cancelled-webhook');
    default:
      return null;
  }
}
