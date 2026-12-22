import type { OrderStatus, Prisma, ShipmentStatus } from '@prisma/client';
import type { StockActor } from '@common/inventory/apply-stock-movement';
import { REFUND_NOTE } from '@common/payments/refund-retry-policy';
import { orderHasDelivery } from '@common/reliability/delivery-mode';
import { hasOrderStockBeenDeducted, restoreOrderInventoryOnCancel } from './restore-inventory-on-cancel';

/** Before the courier has the parcel. A label may exist, the goods are still in the store. */
const GOODS_STILL_HERE: ReadonlySet<ShipmentStatus> = new Set<ShipmentStatus>(['PENDING', 'BOOKED', 'CANCELLED']);

/**
 * Put an order's stock back when a full refund closed it. The one rule for every path that
 * moves an order to REFUNDED (the refund.processed webhook, the reconciliation heal).
 *
 * - The goods never left: CONFIRMED or PROCESSING, and no courier has the parcel. Restock, once:
 *   the ledger key is the one a cancel uses, so a replay or a second path adds nothing.
 * - Placed without delivery: the goods may have been handed over in the store, and nothing
 *   recorded it. Never restock by itself; the order says so and a person decides.
 * - Any later status: the goods left, and a return or the cancel handles the stock.
 *
 * Call it in the transaction that moved the order, AFTER the status change: that update holds
 * the order row, so the lines read here cannot be edited any more.
 */
export async function restockOnFullRefund(
  tx: Prisma.TransactionClient,
  input: { orderId: string; priorStatus: OrderStatus; actor: StockActor; reason: string }
): Promise<void> {
  if (input.priorStatus !== 'CONFIRMED' && input.priorStatus !== 'PROCESSING') {
    return;
  }
  const order = await tx.order.findUnique({
    where: { id: input.orderId },
    select: {
      id: true,
      paymentMode: true,
      deliveryEnabled: true,
      items: { select: { variantId: true, quantity: true } },
      shipment: { select: { status: true } }
    }
  });
  if (!order) {
    return;
  }

  const hasDelivery = orderHasDelivery(order);
  if (hasDelivery && (!order.shipment || GOODS_STILL_HERE.has(order.shipment.status))) {
    await restoreOrderInventoryOnCancel(tx, order, { actor: input.actor, reason: input.reason });
    return;
  }

  if (await hasOrderStockBeenDeducted(tx, order)) {
    await tx.orderStatusHistory.create({
      data: {
        orderId: order.id,
        fromStatus: 'REFUNDED',
        toStatus: 'REFUNDED',
        triggeredBy: 'SYSTEM',
        note: `${REFUND_NOTE.stockNotReturned}: ${
          hasDelivery ? 'the courier has the parcel' : 'the items may already have been handed over'
        }. If you still have them, add them back in Inventory.`
      }
    });
  }
}
