import type { OrderStatus, ShipmentStatus } from '@prisma/client';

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

/**
 * Single source of truth for shipment-status-driven customer notifications.
 * Used by the webhook, the background poll and the admin "Check courier" sync, so whichever
 * detects the transition first sends the correct template. The dedup jobId names the parcel
 * and the status: the others are a no-op, and a re-shipped parcel is announced again. Callers MUST only use this when they themselves changed the
 * shipment to `nextShipmentStatus` (or repaired a lagging order), so a repeated poll never
 * re-sends.
 *
 * Returns null when there is nobody to tell or nothing to say.
 */
export function buildShipmentStatusNotification(
  order: ShipmentNotificationOrderContext,
  nextShipmentStatus: ShipmentStatus,
  awb: string,
  courierStatusText: string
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
      const days = order.estimatedDelivery
        ? Math.max(1, Math.round((order.estimatedDelivery.getTime() - Date.now()) / (24 * 60 * 60 * 1000)))
        : undefined;
      return build('OrderShipped', 'in-transit', {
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
