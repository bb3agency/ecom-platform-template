import { mapShipmentWebhookStatus } from '@common/orders/webhook-status-mappers';

/**
 * Delhivery reports a parcel's state as a PAIR: `StatusType` (which leg) + `Status` (what
 * happened on that leg). Neither half is enough on its own, and the same `Status` text means
 * different things per leg:
 *
 *   UD + Dispatched → out for delivery to the customer
 *   RT + Dispatched → on its way back to the seller
 *   DL + Delivered  → delivered to the customer
 *   DL + RTO        → returned to the seller (NOT a delivery)
 *
 * Reading `StatusType` alone turned "DL + RTO" into DELIVERED, which marks the COD amount of
 * a returned parcel as collected. Source: Delhivery "Prepaid and COD shipments" package
 * lifecycle, https://delhivery-express-api-doc.readme.io/reference/prepaid-and-cod-shipments
 *
 * Returns one status string that `mapShipmentWebhookStatus` understands, or the courier's own
 * text when the pair is not a documented one, so it is recorded but changes nothing.
 */
export function resolveDelhiveryStatus(
  status: string | null | undefined,
  statusType: string | null | undefined
): string | null {
  const text = status?.trim() ?? '';
  const type = statusType?.trim().toUpperCase() ?? '';
  if (!type) {
    return text || null;
  }
  if (!text) {
    return type;
  }
  const key = text.toUpperCase().replace(/[\s_-]+/g, '_');

  if (type === 'DL') {
    if (key === 'DELIVERED' || key === 'DL') return 'Delivered';
    if (key === 'RTO') return 'RTO Delivered';
    return text;
  }
  if (type === 'RT') {
    return 'RTO In Transit';
  }
  if (type === 'UD') {
    if (key === 'DISPATCHED') return 'Out For Delivery';
    if (key === 'PENDING') return 'In Transit';
    // "UD" is the undelivered forward leg, so a text claiming delivery contradicts it.
    if (mapShipmentWebhookStatus(text) === 'DELIVERED') return type;
  }
  return text;
}
