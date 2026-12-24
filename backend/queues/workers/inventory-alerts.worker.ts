import { Worker, type ConnectionOptions } from 'bullmq';
import { PrismaClient as RealPrismaClient } from '@prisma/client';
import pino from 'pino';
import { sendLowStockAlert } from '../../src/modules/notifications/notification-failure-alert';
import { MAX_STALLED_COUNT } from '../queue-registry';

const log = pino({ name: 'inventory-alerts-worker' });

type InventoryAlertsWorkerDeps = {
  PrismaClient?: typeof RealPrismaClient;
  /** Shared process-wide client (workers/index.ts) — avoids one connection pool per worker. */
  prisma?: RealPrismaClient;
  Worker?: typeof Worker;
  sendLowStockAlert?: typeof sendLowStockAlert;
};

export function createInventoryAlertsWorker(
  connection: ConnectionOptions,
  deps?: InventoryAlertsWorkerDeps
): Worker {
  const PrismaClientCtor = deps?.PrismaClient ?? RealPrismaClient;
  const WorkerCtor = deps?.Worker ?? Worker;
  const alertFn = deps?.sendLowStockAlert ?? sendLowStockAlert;
  const prisma = deps?.prisma ?? new PrismaClientCtor();

  return new WorkerCtor(
    'inventory-alerts',
    async (job) => {
      if (job.name !== 'check-low-stock') {
        return;
      }

      const candidateItems = await prisma.inventory.findMany({
        where: {
          lowStockAlerted: false
        },
        include: {
          variant: {
            select: {
              product: {
                select: {
                  name: true
                }
              },
              id: true,
              sku: true,
              name: true
            }
          }
        }
      });
      const reservationDelegate = (prisma as unknown as { cartReservation?: RealPrismaClient['cartReservation'] }).cartReservation;
      const reserved = reservationDelegate
        ? await reservationDelegate.groupBy({
            by: ['variantId'],
            where: {
              expiresAt: { gt: new Date() }
            },
            _sum: { quantity: true }
          })
        : [];
      const reservedByVariant = new Map(reserved.map((item) => [item.variantId, item._sum.quantity ?? 0]));
      const lowStockItems = candidateItems
        .map((item) => {
          const reservedQuantity = reservedByVariant.get(item.variantId) ?? 0;
          const availableQuantity = Math.max(item.quantity - reservedQuantity, 0);
          return {
            ...item,
            availableQuantity
          };
        })
        .filter((item) => item.availableQuantity <= item.lowStockThreshold);

      if (lowStockItems.length === 0) {
        return;
      }

      // Alert first, record second. An item marked as alerted stays silent until it is
      // restocked, so marking it before the email is accepted can hide it for good. If
      // the alert does not go out, nothing is recorded and the next hourly run retries.
      const result = await alertFn({
        prisma,
        items: lowStockItems.map((item) => ({
          sku: item.variant.sku,
          quantity: item.availableQuantity,
          lowStockThreshold: item.lowStockThreshold
        }))
      });
      if (result !== 'sent') {
        log.error({ items: lowStockItems.length, result }, 'Low-stock alert not delivered; will retry on the next run');
        return;
      }

      const alertedItems: typeof lowStockItems = [];
      for (const item of lowStockItems) {
        const marked = await prisma.inventory.updateMany({
          // Quantity unchanged since it was read: a restock that landed while the email
          // was going out must not end up marked as already alerted.
          where: { id: item.id, lowStockAlerted: false, quantity: item.quantity },
          data: { lowStockAlerted: true }
        });
        if (marked.count > 0) {
          alertedItems.push(item);
        }
      }
      if (alertedItems.length === 0) {
        return;
      }

      await prisma.lowStockAlertEvent.createMany({
        data: alertedItems.map((item) => ({
          inventoryId: item.id,
          variantId: item.variantId,
          sku: item.variant.sku,
          variantName: item.variant.name,
          productName: item.variant.product.name,
          quantity: item.availableQuantity,
          lowStockThreshold: item.lowStockThreshold
        }))
      });
    },
    { connection, maxStalledCount: MAX_STALLED_COUNT }
  );
}

