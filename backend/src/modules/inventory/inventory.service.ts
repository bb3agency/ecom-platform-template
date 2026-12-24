import { randomUUID } from 'node:crypto';
import { StockActorType, StockMovementType } from '@prisma/client';
import { FastifyInstance } from 'fastify';
import { AppError } from '@common/errors/app-error';
import { ERROR_CODES } from '@common/errors/error-codes';
import { invalidateProductsListCache } from '@common/cache/products-list-cache';
import {
  applyStockMovement,
  buildStockIdempotencyKey,
  InsufficientStockError,
  MissingInventoryRowError
} from '@common/inventory/apply-stock-movement';
import { sendTechnicalFailureAlert } from '@modules/notifications/notification-failure-alert';
import {
  BulkUpdateInventoryInput,
  InventoryAdminActor,
  InventoryHistoryQuery,
  InventoryListQuery,
  UpdateInventoryInput
} from './inventory.types';

/** Rows read per chunk while scanning for low stock. Bounds peak memory on a big catalogue. */
const LOW_STOCK_SCAN_CHUNK = 500;
/** Hard ceiling on the low-stock scan (chunks), so a pathological table can never hang a request. */
const LOW_STOCK_SCAN_MAX_CHUNKS = 400;

const DEFAULT_MANUAL_ADJUST_REASON = 'Manual stock adjustment (admin)';
const DEFAULT_BULK_ADJUST_REASON = 'Bulk stock update (admin)';

type InventoryWithVariant = {
  id: string;
  variantId: string;
  quantity: number;
  lowStockThreshold: number;
  lowStockAlerted: boolean;
  variant: {
    id: string;
    name: string;
    sku: string;
    product: {
      id: string;
      name: string;
      slug: string;
    };
  };
};

const inventoryWithVariantInclude = {
  variant: {
    include: {
      product: {
        select: {
          id: true,
          name: true,
          slug: true
        }
      }
    }
  }
} as const;

export class InventoryService {
  constructor(private readonly fastify: FastifyInstance) {}

  private serializeInventoryItem(item: InventoryWithVariant, reservedQuantity: number) {
    return {
      id: item.id,
      variantId: item.variantId,
      quantity: item.quantity,
      lowStockThreshold: item.lowStockThreshold,
      lowStockAlerted: item.lowStockAlerted,
      reservedQuantity,
      availableQuantity: Math.max(item.quantity - reservedQuantity, 0),
      variant: {
        id: item.variant.id,
        name: item.variant.name,
        sku: item.variant.sku,
        product: {
          id: item.variant.product.id,
          name: item.variant.product.name,
          slug: item.variant.product.slug
        }
      }
    };
  }

  /**
   * Live (unexpired) cart reservations per variant.
   *
   * @param variantIds - Variants to total reservations for; an empty list short-circuits.
   * @returns Map of variantId to reserved units; variants with no reservation are absent.
   */
  private async getReservedQuantities(variantIds: string[]): Promise<Map<string, number>> {
    if (variantIds.length === 0) {
      return new Map();
    }
    const reservationDelegate = (
      this.fastify.prisma as unknown as {
        cartReservation?: {
          groupBy: (args: Record<string, unknown>) => Promise<Array<{ variantId: string; _sum: { quantity: number | null } }>>;
        };
      }
    ).cartReservation;
    if (!reservationDelegate) {
      return new Map();
    }
    const reserved = await reservationDelegate.groupBy({
      by: ['variantId'],
      where: {
        variantId: { in: variantIds },
        expiresAt: { gt: new Date() }
      },
      _sum: { quantity: true }
    });
    return new Map(reserved.map((row) => [row.variantId, row._sum.quantity ?? 0]));
  }

  /**
   * Human-readable actor label for the ledger, resolved from the admin's user row.
   *
   * A lookup failure must never fail the stock change, so this degrades to `null` and the
   * row still carries `adminUserId`.
   *
   * @param adminUserId - Acting admin's user id, when the route supplied one.
   * @returns Email (preferred) or full name, else null.
   */
  private async resolveActorLabel(adminUserId?: string | null): Promise<string | null> {
    if (!adminUserId) {
      return null;
    }
    try {
      const user = await this.fastify.prisma.user.findUnique({
        where: { id: adminUserId },
        select: { email: true, firstName: true, lastName: true }
      });
      if (!user) {
        return null;
      }
      if (user.email) {
        return user.email;
      }
      const name = [user.firstName, user.lastName].filter((part) => !!part).join(' ').trim();
      return name.length > 0 ? name : null;
    } catch (error) {
      this.fastify.log.warn(
        { error: error instanceof Error ? error.message : String(error) },
        'Failed to resolve inventory actor label'
      );
      return null;
    }
  }

  /** Translate the stock-helper failures into the HTTP contract. */
  private toHttpStockError(error: unknown): unknown {
    if (error instanceof InsufficientStockError) {
      return new AppError(ERROR_CODES.CONFLICT, 'Inventory changed concurrently. Please retry.', 409);
    }
    if (error instanceof MissingInventoryRowError) {
      return new AppError(ERROR_CODES.NOT_FOUND, 'Inventory record not found', 404);
    }
    return error;
  }

  private async invalidateProductsListCacheSafe(component: string): Promise<void> {
    try {
      await invalidateProductsListCache(this.fastify.redis);
    } catch (error) {
      await sendTechnicalFailureAlert({
        prisma: this.fastify.prisma,
        template: 'InventoryCacheInvalidate',
        channel: 'UNKNOWN',
        recipient: 'products-list-cache',
        errorMessage: error instanceof Error ? error.message : 'Unknown product cache invalidation error',
        failureStage: 'CORE_LOGIC',
        domain: 'inventory',
        component
      });
      this.fastify.log.error(
        { error: error instanceof Error ? error.message : 'Unknown product cache invalidation error' },
        'Failed to invalidate product list cache after inventory update'
      );
    }
  }

  /**
   * Scan every inventory row and return the ones matching a reservation-aware predicate.
   *
   * "Available" compares two columns and subtracts a live aggregate from another table, so it
   * cannot be expressed as a single indexed Prisma predicate. The scan therefore reads only
   * the five columns it needs, in bounded chunks, and the FULL match set is resolved before
   * any pagination — so page/total metadata is honest. The heavy nested variant + product
   * payload is loaded for the requested page alone.
   *
   * @param matches - Predicate over the reservation-aware available quantity and the row.
   * @returns Matching rows (variantId, quantity, updatedAt), in primary-key scan order.
   */
  private async findAvailabilityMatches(
    matches: (available: number, row: { quantity: number; lowStockThreshold: number }) => boolean
  ): Promise<Array<{ variantId: string; quantity: number; updatedAt: Date }>> {
    const found: Array<{ variantId: string; quantity: number; updatedAt: Date }> = [];
    let cursorId: string | undefined;

    for (let chunk = 0; chunk < LOW_STOCK_SCAN_MAX_CHUNKS; chunk += 1) {
      const rows = await this.fastify.prisma.inventory.findMany({
        take: LOW_STOCK_SCAN_CHUNK,
        ...(cursorId ? { skip: 1, cursor: { id: cursorId } } : {}),
        orderBy: { id: 'asc' },
        select: { id: true, variantId: true, quantity: true, lowStockThreshold: true, updatedAt: true }
      });
      if (rows.length === 0) {
        break;
      }

      const reservedByVariant = await this.getReservedQuantities(rows.map((row) => row.variantId));
      for (const row of rows) {
        const available = Math.max(row.quantity - (reservedByVariant.get(row.variantId) ?? 0), 0);
        if (matches(available, row)) {
          found.push({ variantId: row.variantId, quantity: row.quantity, updatedAt: row.updatedAt });
        }
      }

      const last = rows[rows.length - 1];
      if (!last || rows.length < LOW_STOCK_SCAN_CHUNK) {
        break;
      }
      cursorId = last.id;
    }

    return found;
  }

  /**
   * Load, order and serialize one page of inventory rows by variant id.
   *
   * @param pageVariantIds - Variant ids of the page, already in display order.
   * @returns Serialized items in the given order.
   */
  private async loadInventoryPage(pageVariantIds: string[]) {
    if (pageVariantIds.length === 0) {
      return [];
    }
    const items = await this.fastify.prisma.inventory.findMany({
      where: { variantId: { in: pageVariantIds } },
      include: inventoryWithVariantInclude
    });
    const reservedByVariant = await this.getReservedQuantities(pageVariantIds);
    const positionByVariant = new Map(pageVariantIds.map((variantId, index) => [variantId, index]));

    return items
      .slice()
      .sort(
        (left, right) => (positionByVariant.get(left.variantId) ?? 0) - (positionByVariant.get(right.variantId) ?? 0)
      )
      .map((item) => this.serializeInventoryItem(item, reservedByVariant.get(item.variantId) ?? 0));
  }

  /**
   * Admin inventory list.
   *
   * @param query - page, limit, and an optional reservation-aware `stock` filter
   *   (`out` = nothing available, `low` = at or below threshold but not out). The filter uses
   *   the same availability rule as the low-stock list and the dashboard counts, so a
   *   dashboard tile and the filtered table always agree.
   */
  async listInventory(query: InventoryListQuery) {
    const page = Math.max(1, query.page ?? 1);
    const limit = Math.min(Math.max(1, query.limit ?? 20), 100);
    const skip = (page - 1) * limit;

    if (query.stock) {
      const stockFilter = query.stock;
      const allMatches = await this.findAvailabilityMatches((available, row) =>
        stockFilter === 'out' ? available <= 0 : available > 0 && available <= row.lowStockThreshold
      );
      // Same ordering as the unfiltered list (most recently touched first).
      allMatches.sort(
        (left, right) => right.updatedAt.getTime() - left.updatedAt.getTime() || left.variantId.localeCompare(right.variantId)
      );
      const total = allMatches.length;
      const pageVariantIds = allMatches.slice(skip, skip + limit).map((match) => match.variantId);

      return {
        items: await this.loadInventoryPage(pageVariantIds),
        meta: {
          page,
          limit,
          total,
          totalPages: Math.ceil(total / limit)
        }
      };
    }

    const [items, total] = await this.fastify.prisma.$transaction([
      this.fastify.prisma.inventory.findMany({
        skip,
        take: limit,
        orderBy: { updatedAt: 'desc' },
        include: inventoryWithVariantInclude
      }),
      this.fastify.prisma.inventory.count()
    ]);

    const reservedByVariant = await this.getReservedQuantities(items.map((item) => item.variantId));

    return {
      items: items.map((item) => this.serializeInventoryItem(item, reservedByVariant.get(item.variantId) ?? 0)),
      meta: {
        page,
        limit,
        total,
        totalPages: Math.ceil(total / limit)
      }
    };
  }

  /**
   * Variants whose reservation-aware available quantity has fallen to or below their
   * threshold, paginated like the other admin lists.
   *
   * "Low stock" cannot be expressed as a single indexed predicate (it compares two columns
   * and subtracts live reservations), so the match set is found by a chunked scan that only
   * reads the four columns it needs; the nested variant + product payload is then loaded for
   * the requested page alone instead of for the whole table.
   *
   * @param query - page (1-based) and limit (max 100).
   * @returns `{ items, meta }`, items ordered by raw quantity ascending.
   */
  async listLowStock(query: InventoryHistoryQuery = {}) {
    const page = Math.max(1, query.page ?? 1);
    const limit = Math.min(Math.max(1, query.limit ?? 20), 100);

    const matches = await this.findAvailabilityMatches((available, row) => available <= row.lowStockThreshold);
    matches.sort((left, right) => left.quantity - right.quantity || left.variantId.localeCompare(right.variantId));

    const total = matches.length;
    const pageVariantIds = matches.slice((page - 1) * limit, (page - 1) * limit + limit).map((match) => match.variantId);

    return {
      items: await this.loadInventoryPage(pageVariantIds),
      meta: {
        page,
        limit,
        total,
        totalPages: Math.ceil(total / limit)
      }
    };
  }

  /**
   * Admin single-variant stock/threshold edit.
   *
   * The request carries an ABSOLUTE quantity; the ledger takes a signed delta. The row is
   * re-read inside the transaction and the delta derived there, with an optimistic-concurrency
   * check on `updatedAt` so a change during this request fails loudly with 409 instead of being
   * silently clobbered. A change since the operator loaded the row is caught the same way when
   * the request carries `expectedQuantity`. The quantity change and its ledger
   * row are written in ONE transaction, so a committed quantity always has a movement
   * explaining it — the previous code wrote the audit row outside any transaction and
   * swallowed its failure.
   *
   * @param variantId - Variant whose inventory row is edited.
   * @param input - Absolute `quantity` and/or `lowStockThreshold`, plus an optional
   *   `expectedQuantity` and `reason`.
   * @param actor - Acting admin, threaded from the route.
   * @returns The serialized inventory item with live reserved/available figures.
   */
  async updateInventory(variantId: string, input: UpdateInventoryInput, actor: InventoryAdminActor = {}) {
    const existing = await this.fastify.prisma.inventory.findUnique({
      where: { variantId }
    });

    if (!existing) {
      throw new AppError(ERROR_CODES.NOT_FOUND, 'Inventory record not found', 404);
    }

    if (input.expectedQuantity !== undefined && input.expectedQuantity !== existing.quantity) {
      throw new AppError(ERROR_CODES.CONFLICT, 'Inventory changed concurrently. Please retry.', 409);
    }

    const nextQuantity = input.quantity ?? existing.quantity;
    const nextThreshold = input.lowStockThreshold ?? existing.lowStockThreshold;
    const shouldResetLowStockAlert = nextQuantity > nextThreshold;
    const reason = input.reason?.trim() || DEFAULT_MANUAL_ADJUST_REASON;
    const actorLabel = actor.label ?? (await this.resolveActorLabel(actor.adminUserId));

    let updated: InventoryWithVariant | null;
    try {
      updated = await this.fastify.prisma.$transaction(async (tx) => {
        // Optimistic concurrency. `lowStockThreshold` is always written (same value when the
        // operator did not change it) so the CAS predicate is never a no-op update.
        const casResult = await tx.inventory.updateMany({
          where: { variantId, updatedAt: existing.updatedAt },
          data: {
            lowStockThreshold: nextThreshold,
            ...(shouldResetLowStockAlert ? { lowStockAlerted: false } : {})
          }
        });
        if (casResult.count === 0) {
          throw new AppError(ERROR_CODES.CONFLICT, 'Inventory changed concurrently. Please retry.', 409);
        }

        const delta = nextQuantity - existing.quantity;
        if (delta !== 0) {
          await applyStockMovement(tx, {
            variantId,
            delta,
            type: StockMovementType.MANUAL_ADJUST,
            // Deterministic: the pre-state (updatedAt) plus the target quantity identifies
            // this exact edit, so a replay of the same request cannot double-apply.
            idempotencyKey: buildStockIdempotencyKey(
              'adjust',
              `${existing.updatedAt.getTime()}-${nextQuantity}`,
              variantId
            ),
            reason,
            actor: {
              type: StockActorType.ADMIN,
              adminUserId: actor.adminUserId ?? null,
              label: actorLabel
            }
          });
        }

        return tx.inventory.findUnique({
          where: { variantId },
          include: inventoryWithVariantInclude
        });
      });
    } catch (error) {
      throw this.toHttpStockError(error);
    }

    if (!updated) {
      throw new AppError(ERROR_CODES.NOT_FOUND, 'Inventory record not found', 404);
    }

    await this.invalidateProductsListCacheSafe('inventory-cache-invalidate');

    const reservedByVariant = await this.getReservedQuantities([variantId]);
    return this.serializeInventoryItem(updated, reservedByVariant.get(variantId) ?? 0);
  }

  async adminGetInventoryHistory(variantId: string, query: InventoryHistoryQuery) {
    const page = Math.max(1, query.page ?? 1);
    const limit = Math.min(100, Math.max(1, query.limit ?? 20));
    const skip = (page - 1) * limit;

    const existing = await this.fastify.prisma.inventory.findUnique({
      where: { variantId },
      select: { variantId: true }
    });
    if (!existing) {
      throw new AppError(ERROR_CODES.NOT_FOUND, 'Inventory record not found for this variant', 404);
    }

    const [items, total] = await this.fastify.prisma.$transaction([
      this.fastify.prisma.inventoryAdjustment.findMany({
        where: { variantId },
        skip,
        take: limit,
        orderBy: { createdAt: 'desc' }
      }),
      this.fastify.prisma.inventoryAdjustment.count({ where: { variantId } })
    ]);

    return {
      variantId,
      total,
      page,
      limit,
      items: items.map(
        (adjustment: {
          id: string;
          type?: StockMovementType;
          delta: number;
          quantityBefore?: number | null;
          quantityAfter: number;
          reason: string | null;
          actorType?: StockActorType;
          adminUserId: string | null;
          actorLabel?: string | null;
          orderId?: string | null;
          returnRequestId?: string | null;
          batchId?: string | null;
          createdAt: Date;
        }) => ({
          id: adjustment.id,
          type: adjustment.type ?? StockMovementType.MANUAL_ADJUST,
          delta: adjustment.delta,
          quantityBefore: adjustment.quantityBefore ?? null,
          quantityAfter: adjustment.quantityAfter,
          reason: adjustment.reason,
          actorType: adjustment.actorType ?? StockActorType.SYSTEM,
          adminUserId: adjustment.adminUserId,
          actorLabel: adjustment.actorLabel ?? null,
          orderId: adjustment.orderId ?? null,
          returnRequestId: adjustment.returnRequestId ?? null,
          batchId: adjustment.batchId ?? null,
          createdAt: adjustment.createdAt.toISOString()
        })
      )
    };
  }

  /**
   * Admin bulk stock/threshold edit (max 100 variants).
   *
   * Every item goes through the movement ledger under ONE shared `batchId`, so the whole run
   * is traceable as a single operation, and each item carries the same optimistic-concurrency
   * check as the single-variant path: a variant changed since the pre-read aborts the WHOLE
   * batch with 409 (all-or-nothing), rather than overwriting a just-deducted quantity.
   * An unknown variant ID or SKU is reported in `failed[]` as it was sent and is not fatal.
   * A variant named twice, by ID, SKU or both, is refused with 400 and nothing is written.
   *
   * @param input - Up to 100 `{ variantId | sku, quantity?, lowStockThreshold? }` items, optional `reason`.
   * @param actor - Acting admin, threaded from the route.
   * @returns `{ updated, failed, batchId }` — batchId locates the batch in variant history.
   */
  async adminBulkUpdateInventory(input: BulkUpdateInventoryInput, actor: InventoryAdminActor = {}) {
    const batchId = randomUUID();

    if (input.updates.length === 0) {
      return { updated: 0, failed: [], batchId };
    }
    if (input.updates.length > 100) {
      throw new AppError(ERROR_CODES.VALIDATION_ERROR, 'Bulk update limit is 100 items per request', 400);
    }

    const skus = input.updates.flatMap((update) => (update.sku !== undefined ? [update.sku.trim()] : []));
    const skuVariants =
      skus.length > 0
        ? await this.fastify.prisma.productVariant.findMany({
            where: { sku: { in: skus } },
            select: { id: true, sku: true }
          })
        : [];
    const variantIdBySku = new Map(skuVariants.map((variant) => [variant.sku, variant.id]));
    // `sentAs` is what the operator typed; the answer names the row by it.
    const updates = input.updates.map((update) => ({
      quantity: update.quantity,
      lowStockThreshold: update.lowStockThreshold,
      sentAs: update.sku ?? update.variantId,
      variantId: update.sku !== undefined ? variantIdBySku.get(update.sku.trim()) : update.variantId
    }));

    const variantIds = updates.flatMap((update) => update.variantId ?? []);
    const existing = await this.fastify.prisma.inventory.findMany({
      where: { variantId: { in: variantIds } },
      select: { variantId: true, quantity: true, lowStockThreshold: true, updatedAt: true }
    });
    const existingByVariant = new Map(existing.map((row) => [row.variantId, row]));

    const failed: string[] = [];
    const applicable = updates.flatMap(({ variantId, ...update }) => {
      if (variantId === undefined || !existingByVariant.has(variantId)) {
        failed.push(update.sentAs);
        return [];
      }
      return [{ ...update, variantId }];
    });

    if (applicable.length === 0) {
      return { updated: 0, failed, batchId };
    }

    const seen = new Set<string>();
    for (const { variantId, sentAs } of applicable) {
      if (seen.has(variantId)) {
        const name = skuVariants.find((variant) => variant.id === variantId)?.sku ?? sentAs;
        throw new AppError(ERROR_CODES.VALIDATION_ERROR, `${name} is listed twice. Keep one line for it.`, 400);
      }
      seen.add(variantId);
    }

    const reason = input.reason?.trim() || DEFAULT_BULK_ADJUST_REASON;
    const actorLabel = actor.label ?? (await this.resolveActorLabel(actor.adminUserId));
    // Deterministic variant order removes the deadlock window between two concurrent batches.
    const ordered = [...applicable].sort((left, right) => left.variantId.localeCompare(right.variantId));

    try {
      await this.fastify.prisma.$transaction(async (tx) => {
        for (const update of ordered) {
          const snapshot = existingByVariant.get(update.variantId);
          if (!snapshot) {
            throw new AppError(ERROR_CODES.NOT_FOUND, 'Inventory record not found', 404);
          }

          const nextQuantity = update.quantity ?? snapshot.quantity;
          const nextThreshold = update.lowStockThreshold ?? snapshot.lowStockThreshold;

          const casResult = await tx.inventory.updateMany({
            where: { variantId: update.variantId, updatedAt: snapshot.updatedAt },
            data: {
              lowStockThreshold: nextThreshold,
              ...(nextQuantity > nextThreshold ? { lowStockAlerted: false } : {})
            }
          });
          if (casResult.count === 0) {
            throw new AppError(
              ERROR_CODES.CONFLICT,
              `Inventory for variant ${update.sentAs} changed concurrently. Please reload and retry.`,
              409
            );
          }

          const delta = nextQuantity - snapshot.quantity;
          if (delta !== 0) {
            await applyStockMovement(tx, {
              variantId: update.variantId,
              delta,
              type: StockMovementType.BULK_ADJUST,
              idempotencyKey: buildStockIdempotencyKey('bulk', batchId, update.variantId),
              reason,
              actor: {
                type: StockActorType.ADMIN,
                adminUserId: actor.adminUserId ?? null,
                label: actorLabel
              },
              batchId
            });
          }
        }
      });
    } catch (error) {
      throw this.toHttpStockError(error);
    }

    await this.invalidateProductsListCacheSafe('inventory-bulk-cache-invalidate');

    return { updated: ordered.length, failed, batchId };
  }
}
