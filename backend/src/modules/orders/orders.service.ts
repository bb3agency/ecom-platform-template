import { createHash, timingSafeEqual, randomUUID } from 'crypto';
import { buildRefundOwed, recordRefundOwed, refundOwedWhere } from './refund-owed';
import { REFUND_NOTE, isMerchantOnlyRefundNote } from '@common/payments/refund-retry-policy';
import {
  AnalyticsEventType,
  Coupon,
  CouponType,
  OrderStatus,
  PaymentProvider,
  PaymentStatus,
  Prisma,
  PrismaClient,
  ShipmentStatus,
  ShippingProvider
} from '@prisma/client';
import { FastifyInstance } from 'fastify';
import { whyMessageCannotReachCustomer } from './customer-message-reach';
import { generateUniqueOrderNumber } from './order-number';
import { AppError } from '@common/errors/app-error';
import { ERROR_CODES } from '@common/errors/error-codes';
import { requestInProgressError } from '@common/errors/request-in-progress';
import { escapeCsvCell } from '@common/security/csv-cell';
import { decryptOpsConfigValue } from '@common/security/ops-config-crypto';
import { isProductionLikeEnv } from '@common/security/webhook-allowlist';
import { resolvePickupPincode } from '@common/shipping/resolve-pickup-pincode';
import { cartonize } from '@common/shipping/cartonize';
import {
  classifyLocalDeliverySplit,
  type LocalDeliverySplitMode
} from '@common/shipping/local-delivery-split';
import { parseBoxPresets } from '@common/shipping/select-box-preset';
import { normalizeShippingWebhookPayload, readStrictDelhiveryOccurredAt } from '@common/shipping/normalize-shipping-webhook-payload';
import { isDeliveryEnabled, orderHasDelivery } from '@common/reliability/delivery-mode';
import { resolveSelfDeliveryChargePaise } from '@common/shipping/self-delivery';
import { isFullRefundOutstanding, type RefundProgress } from '@common/payments/full-refund-outstanding';
import { buildWebhookInboxRedriveSpec, type WebhookInboxRedriveSpec } from '@common/reliability/webhook-inbox-reclaim';
import type { CheckoutRiskAssessmentPort } from '@common/interfaces/checkout-risk.interface';
import { PaymentProviderAdapter } from '@common/interfaces/payment-provider.interface';
import { canTransitionOrder, canCorrectOrderFromCourierEvidence } from '@common/orders/order-state-machine';
import {
  mapShipmentWebhookStatus,
  mapShipmentStatusToOrderStatus,
  mapShipmentStatusToCourierOrderStage
} from '@common/orders/webhook-status-mappers';
import { CartService } from '@modules/cart/cart.service';
import { createPaymentProvider } from '@modules/payments/payment-provider';
import { recordNewShipmentScans } from '@common/shipping/shipment-events';
import {
  isCourierCancellationLeftToMerchant,
  isMerchantOnlyShipmentNote,
  isParcelOffRoute,
  resolveShipmentReview,
  shipmentReviewJobId
} from '@common/shipping/shipment-review';
import { buildShipmentStatusNotification, wasShipmentAnnounced } from '@common/shipping/shipment-status-notification';
import { createShippingAdapterForProvider } from '@modules/shipping/shipping-provider';
import { createInvoiceStorageProvider } from '@modules/invoices/invoice-storage-provider';
import {
  generateInvoiceForOrder,
  isInvoiceEligibleOrderStatus,
  regenerateInvoicePdfForOrder
} from '@modules/invoices/generate-invoice';
import { readCreditNotePdf } from '@modules/invoices/generate-credit-note';
import {
  RETURN_PRICING_SELECT,
  findReturnPaidBy,
  priceReturn,
  readReturnedQuantities,
  withReturnRefunds,
  type PricedReturnItem
} from '@modules/invoices/return-pricing';
import { buildReturnRefundReason, readReturnRequestIdFromRefundNotes } from '@common/orders/return-refund-reason';
import {
  sendNotificationFailureAlert,
  sendTechnicalFailureAlert,
  type NotificationFailureChannel
} from '@modules/notifications/notification-failure-alert';
import { CheckoutRiskService } from './checkout-risk.service';
import { SettingsService } from '@modules/settings/settings.service';
import { recordCheckoutPath, recordWebhookEvent } from '@common/observability/metrics';
import { isStorefrontCouponsEnabled } from '@common/coupons/coupons-feature';
import { assertCouponWithinUsageLimits, finalizeCouponUsageForOrder, releaseCouponUsageForOrder, type CouponLimitClient } from '@common/coupons/coupon-usage';
import { couponScopeCoversLine, parseCouponScope } from '@common/coupons/coupon-scope';
import { clampStoredCouponPercentage, MAX_COUPON_PERCENTAGE } from '@common/coupons/percentage-cap';
import {
  BOOKING_INTENT_STALE_MS,
  buildBookingIntentPayload,
  isBookingIntent,
  isBookingRefused,
  readBookingIntentMeta
} from '@common/shipping/booking-intent';
import { lockOrderRow } from '@common/orders/lock-order-row';
import { hasOrderStockBeenDeducted, restoreOrderInventoryOnCancel } from '@common/orders/restore-inventory-on-cancel';
import {
  applyStockMovements,
  buildStockIdempotencyKey,
  InsufficientStockError,
  MissingInventoryRowError,
  type StockMovementInput
} from '@common/inventory/apply-stock-movement';
import { lockInventoryRows } from '@common/inventory/lock-inventory-rows';
import { invalidateProductsListCache } from '@common/cache/products-list-cache';
import { releaseReservationsForOrder } from '@common/orders/release-reservations';
import {
  AdminRetriggerNotificationInput,
  AdminOrderExportQuery,
  AdminOrderListQuery,
  AdminShipmentListQuery,
  AdminPaymentListQuery,
  CancelOrderInput,
  RecordManualRefundInput,
  CreateOrderInput,
  InitiatePaymentInput,
  ReturnRequestStatus,
  UpdateOrderStatusInput,
  UpdateReturnRequestInput,
  VerifyPaymentInput,
  PrepareCheckoutInput,
  ConfirmPrepaidInput
} from './orders.types';

/** Credit notes as the order responses list them, oldest first. */
const ORDER_CREDIT_NOTES = {
  select: {
    creditNoteNumber: true,
    amountPaise: true,
    reason: true,
    issuedAt: true,
    invoice: { select: { invoiceNumber: true } }
  },
  orderBy: { issuedAt: 'asc' }
} as const;

/** What `isFullRefundOutstanding` needs, for the lists that select columns. */
const REFUND_PROGRESS_SELECT = {
  status: true,
  amount: true,
  refundedAmountPaise: true,
  refundPendingAmountPaise: true,
  refundOwedPaise: true
} as const;

const CANCELLED_BY_ADMIN_NOTE = 'Cancelled by admin';
/** Stored on a return when the admin saved it without a note. */
const RETURN_WITHOUT_NOTE = 'Updated by admin';

/**
 * Buyers of one item wait for each other's stock lock, each with a connection, and everybody else
 * then waits for a connection. Prisma gives up after 2 and 5 seconds, which refuses good orders in a
 * rush. Both stay below the 20 s `pool_timeout` and the 30 s and more of the proxies in front.
 */
const STOCK_LOCK_TRANSACTION = { maxWait: 10_000, timeout: 15_000 };

type OutboxQueueName = 'orderProcessing' | 'shipping' | 'refunds' | 'notifications' | 'analytics';

/** Razorpay's smallest order is one rupee. https://razorpay.com/docs/api/orders/create/ */
const MIN_ONLINE_PAYMENT_PAISE = 100;

/** Every word of the search must match one of the fields: "Asha Rao" is a first and a last name. */
function matchEveryWord<Where>(
  search: string | undefined,
  fieldsFor: (word: string) => Where[]
): { OR?: Where[]; AND?: Array<{ OR: Where[] }> } {
  const clauses = (search ?? '')
    .split(/\s+/)
    .filter((word) => word.length > 0)
    .map((word) => ({ OR: fieldsFor(word) }));
  return clauses.length > 1 ? { AND: clauses } : (clauses[0] ?? {});
}

/** The customer's name for the admin lists. Both parts are optional, so fall back to a contact. */
function adminCustomerName(user: {
  firstName: string | null;
  lastName: string | null;
  email?: string | null;
  phone?: string | null;
}): string {
  return [user.firstName, user.lastName].filter(Boolean).join(' ').trim() || user.phone || user.email || '';
}

/** Units of each order line that did not come back in a completed (REFUNDED) return. */
function returnableQuantities(
  items: ReadonlyArray<{ id: string; quantity: number }>,
  settledReturns: ReadonlyArray<{ items: unknown }>
): Map<string, number> {
  const returnable = new Map(items.map((item) => [item.id, item.quantity]));
  for (const settled of settledReturns) {
    for (const [orderItemId, units] of readReturnedQuantities(settled.items)) {
      returnable.set(orderItemId, Math.max((returnable.get(orderItemId) ?? 0) - units, 0));
    }
  }
  return returnable;
}

/** Checkout names the product that is short, so the customer knows which line to change. */
function soldOutError(variant: { name: string; product: { name: string } }, availableQuantity: number): AppError {
  return new AppError(
    ERROR_CODES.INSUFFICIENT_STOCK,
    `Only ${availableQuantity} of "${variant.product.name}" (${variant.name}) can be ordered`,
    422,
    { productName: variant.product.name, variantName: variant.name, availableQuantity }
  );
}

/** What a shopper reads when the minimum was raised while checkout was open. */
function belowMinimumOrderMessage(minimumPaise: number): string {
  return `Your cart is below the minimum order value of ${formatRupees(minimumPaise)}. Please add more items.`;
}

/** Paise as "₹1,085.72" or "₹450", for notes people read. */
function formatRupees(paise: number): string {
  const digits = paise % 100 === 0 ? 0 : 2;
  return `₹${(paise / 100).toLocaleString('en-IN', { minimumFractionDigits: digits, maximumFractionDigits: digits })}`;
}

function orderSearchFields(word: string): Prisma.OrderWhereInput[] {
  return [
    { orderNumber: { contains: word, mode: 'insensitive' } },
    // Search by shipment AWB / tracking number (operators paste it from courier tools).
    { shipment: { awbNumber: { contains: word, mode: 'insensitive' } } },
    { user: { firstName: { contains: word, mode: 'insensitive' } } },
    { user: { lastName: { contains: word, mode: 'insensitive' } } },
    { user: { email: { contains: word, mode: 'insensitive' } } },
    { user: { phone: { contains: word } } }
  ];
}

/**
 * The cart-line shape both checkout paths load. `variant` is loaded with `include`, so all its
 * scalars (weight, package dimensions) are present for courier rating; `product` is a narrow
 * select that MUST carry `isLocalDeliveryOnly` for split classification.
 */
type CheckoutCartItem = {
  variantId: string;
  quantity: number;
  priceSnapshot: number;
  variant: {
    id: string;
    name: string;
    sku: string;
    weight?: number | null;
    packageLengthCm?: number | null;
    packageWidthCm?: number | null;
    packageHeightCm?: number | null;
    keepUpright?: boolean | null;
    product: { name: string; isLocalDeliveryOnly?: boolean | null };
  };
};

type PriceCheckCartLine = {
  id: string;
  variantId: string;
  priceSnapshot: number;
  variant: { price?: number | null };
};

type StaleCartPrice = {
  cartItemId: string;
  variantId: string;
  previousPricePaise: number;
  currentPricePaise: number;
};

/** Cart lines whose add-time snapshot no longer matches the live variant price. */
export function findStaleCartPrices(lines: PriceCheckCartLine[]): StaleCartPrice[] {
  return lines.flatMap((line) => {
    const livePrice = line.variant.price;
    if (typeof livePrice !== 'number' || livePrice === line.priceSnapshot) {
      return [];
    }
    return [
      {
        cartItemId: line.id,
        variantId: line.variantId,
        previousPricePaise: line.priceSnapshot,
        currentPricePaise: livePrice
      }
    ];
  });
}

/** One order's worth of a cart after splitting across fulfilment channels. */
type FulfilmentGroup = {
  /** NONE = the delivery switch is off: nothing is delivered, quoted or charged. */
  channel: 'LOCAL' | 'COURIER' | 'NONE';
  items: CheckoutCartItem[];
  subtotal: number;
  shippingCharge: number;
  discountAmount: number;
  total: number;
  selectedShippingProvider: 'LOCAL' | 'DELHIVERY' | 'SHIPROCKET' | null;
  courierCompanyId: number | null;
  estimatedDays: number | null;
};

export class OrdersService {
  /** History rows that recorded credit notes before the CreditNote table was used. */
  private static readonly legacyCreditNotePrefix = 'CREDIT_NOTE|';
  private readonly settingsService: SettingsService;
  private readonly checkoutRisk: CheckoutRiskAssessmentPort;
  private readonly invoiceStorage = createInvoiceStorageProvider();
  // Backward compatibility for existing tests that monkey-patch provider internals.
  private readonly razorpayAdapter: PaymentProviderAdapter;
  /** Public key id the payment window must be opened with. Read together with the adapter's own keys. */
  private readonly razorpayKey: { razorpayKeyId?: string };

  constructor(private readonly fastify: FastifyInstance) {
    this.razorpayAdapter = createPaymentProvider();
    const razorpayKeyId = process.env.RAZORPAY_KEY_ID?.trim();
    this.razorpayKey = razorpayKeyId ? { razorpayKeyId } : {};
    this.settingsService = new SettingsService(fastify);
    this.checkoutRisk = fastify.checkoutRisk ?? new CheckoutRiskService(fastify);
  }

  /**
   * Re-price stale cart lines from the live variant price (outside any checkout transaction,
   * so the refresh survives the rejection) and refuse checkout with PRICE_CHANGED so the
   * customer reviews the new total before paying. Never charge a days-old snapshot.
   */
  private async rejectStaleCartPrices(stale: StaleCartPrice[]): Promise<void> {
    if (stale.length === 0) {
      return;
    }
    for (const line of stale) {
      // The customer may have removed the line meanwhile; the others still get their new price.
      await this.fastify.prisma.cartItem.updateMany({
        where: { id: line.cartItemId },
        data: { priceSnapshot: line.currentPricePaise }
      });
    }
    throw new AppError(
      ERROR_CODES.PRICE_CHANGED,
      'Some prices in your cart have changed. Please review the updated total before paying.',
      409,
      {
        items: stale.map(({ variantId, previousPricePaise, currentPricePaise }) => ({
          variantId,
          previousPricePaise,
          currentPricePaise
        }))
      }
    );
  }

  /** Refuses an action that needs a delivery layer on an order placed without one. */
  private assertOrderHasDelivery(order: { deliveryEnabled?: boolean | null }, message: string): void {
    if (!orderHasDelivery(order)) {
      throw new AppError(ERROR_CODES.DELIVERY_DISABLED, message, 409);
    }
  }

  /**
   * The customer was shown one delivery charge and this checkout would take another: a new
   * courier rate, an edited local or flat charge, or the delivery switch. Refuse with
   * PRICE_CHANGED so the storefront quotes again and shows the new total first. A client that
   * does not send the charge is only compared with the stored quote (assertShippingChargeAsShown).
   */
  private assertDeliveryChargeWasShown(shownPaise: number | undefined, chargedPaise: number): void {
    if (shownPaise !== undefined && shownPaise !== chargedPaise) {
      throw this.deliveryChargeMovedError();
    }
  }

  /**
   * The cart's coupon stopped being usable between pricing and checkout (expired, paused, used
   * up, below its minimum). The total the customer reviewed no longer exists, so this is the
   * same event as a price edit: take the coupon off the cart and answer PRICE_CHANGED, which
   * storefronts already handle by reloading the cart and showing the new total.
   */
  private async rejectUnusableCartCoupon(userId: string, couponId: string): Promise<never> {
    await this.fastify.prisma.cart.updateMany({
      where: { userId, couponId },
      data: { couponId: null }
    });
    throw new AppError(
      ERROR_CODES.PRICE_CHANGED,
      'The coupon on your cart can no longer be used and was removed. Please review the updated total before paying.',
      409,
      { items: [] }
    );
  }

  /**
   * For a client that does not send the charge it showed: refuse a checkout whose delivery charge
   * differs from the stored quote. A charge that was sent has been checked already, and is newer
   * than that quote.
   */
  private async assertShippingChargeAsShown(
    cartService: CartService,
    shownPaise: number | undefined,
    input: Parameters<CartService['discardMovedShippingQuote']>[0]
  ): Promise<void> {
    if (shownPaise === undefined && await cartService.discardMovedShippingQuote(input)) {
      throw this.deliveryChargeMovedError();
    }
  }

  private deliveryChargeMovedError(): AppError {
    return new AppError(
      ERROR_CODES.PRICE_CHANGED,
      'The delivery charge for your cart has changed. Please review the updated total before paying.',
      409,
      { items: [] }
    );
  }

  /**
   * Drop the cached storefront product list after a committed stock movement.
   *
   * Always called AFTER the transaction commits: inside it, a later rollback would have
   * dropped the cache for a change that never happened. Best effort — a failure here only
   * costs a stale list until the TTL expires, and must never fail the order operation.
   */
  private async invalidateProductsListCacheAfterCommit(context: Record<string, unknown>): Promise<void> {
    const redis = this.fastify.redis;
    if (!redis) {
      return;
    }
    try {
      await invalidateProductsListCache(redis);
    } catch (error) {
      this.fastify.log?.warn(
        { err: error, ...context },
        'Failed to invalidate products-list cache after an inventory movement'
      );
    }
  }

  private async updateOrderStatusWithCas(input: {
    tx: Prisma.TransactionClient;
    orderId: string;
    fromStatus: OrderStatus;
    toStatus: OrderStatus;
  }): Promise<void> {
    const orderDelegate = input.tx.order as unknown as {
      update: (args: { where: { id: string }; data: { status: OrderStatus } }) => Promise<unknown>;
      updateMany?: (args: {
        where: { id: string; status: OrderStatus };
        data: { status: OrderStatus };
      }) => Promise<{ count: number }>;
    };

    const preferUpdateForMock =
      typeof orderDelegate.update === 'function' &&
      'mock' in (orderDelegate.update as unknown as Record<string, unknown>);

    if (orderDelegate.updateMany && !preferUpdateForMock) {
      const updateResult = await orderDelegate.updateMany({
        where: {
          id: input.orderId,
          status: input.fromStatus
        },
        data: {
          status: input.toStatus
        }
      });

      if (updateResult.count === 0) {
        throw new AppError(ERROR_CODES.CONFLICT, 'Order state changed concurrently', 409);
      }
      return;
    }

    await orderDelegate.update({
      where: { id: input.orderId },
      data: { status: input.toStatus }
    });
  }

  private hasCompleteShippingAddress(shippingAddress: unknown): boolean {
    if (!shippingAddress || typeof shippingAddress !== 'object') {
      return false;
    }
    const candidate = shippingAddress as {
      fullName?: unknown;
      phone?: unknown;
      line1?: unknown;
      city?: unknown;
      state?: unknown;
      pincode?: unknown;
    };
    return [
      candidate.fullName,
      candidate.phone,
      candidate.line1,
      candidate.city,
      candidate.state,
      candidate.pincode
    ].every((value) => typeof value === 'string' && value.trim().length > 0);
  }

  private resolveShipmentCustomerName(order: {
    shippingAddress: unknown;
    user: { firstName: string | null; lastName: string | null };
  }): string {
    if (order.shippingAddress && typeof order.shippingAddress === 'object') {
      const fullName = (order.shippingAddress as { fullName?: unknown }).fullName;
      if (typeof fullName === 'string' && fullName.trim().length > 0) {
        return fullName.trim();
      }
    }
    return `${order.user.firstName ?? ''} ${order.user.lastName ?? ''}`.trim() || 'Customer';
  }

  private resolveShipActionState(input: {
    status: OrderStatus;
    paymentMode?: string;
    payment: RefundProgress | null;
    shipmentStatus?: string | null;
    awbNumber?: string | null;
    /** The courier refused the last booking and nothing retries it (`isBookingRefused`). */
    bookingRefused?: boolean;
    hasCompleteShippingAddress?: boolean;
    hasItems?: boolean;
    pickupPincodeConfigured?: boolean;
    selectedShippingProvider?: string | null;
    deliveryEnabled?: boolean | null;
  }): { canShipNow: boolean; shipBlockReason: string | null } {
    // Placed while the delivery switch was off: there is nothing to book, ever.
    if (!orderHasDelivery(input)) {
      return {
        canShipNow: false,
        shipBlockReason: 'This order was placed without delivery, so there is nothing to ship.'
      };
    }
    // Merchant-fulfilled local delivery: no courier shipment is ever booked. The admin
    // fulfils directly and advances the status manually from the order detail panel.
    if (input.selectedShippingProvider === 'LOCAL') {
      return {
        canShipNow: false,
        shipBlockReason: 'Local delivery order — fulfil directly and update the status manually.'
      };
    }
    // Recovery: an order can reach SHIPPED with no AWB when an admin advanced the status
    // from the "Update order status" dropdown instead of using Ship order. Nothing books a
    // courier on that path, and the worker skips anything already SHIPPED, so the order was
    // stranded for good — no AWB, no label, and a shipped notification with no tracking.
    // Treat that exact state as bookable rather than finished.
    const isCourier = input.selectedShippingProvider !== 'LOCAL';
    const isShippedWithoutAwb =
      input.status === OrderStatus.SHIPPED && !input.awbNumber && isCourier;

    // Re-booking: the shipment was cancelled at the courier (cancelled in the courier's
    // own dashboard, or by the courier). The parcel is not going anywhere, but the order
    // is still a live, paid order the merchant may well want to ship again. Without this
    // the AWB on the dead booking made the order look finished and the Ship action stayed
    // disabled, leaving no way to re-book from admin.
    const canRebookCancelledShipment =
      input.shipmentStatus === 'CANCELLED' &&
      isCourier &&
      (input.status === OrderStatus.SHIPPED ||
        input.status === OrderStatus.CONFIRMED ||
        input.status === OrderStatus.PROCESSING);

    if (
      !isShippedWithoutAwb &&
      !canRebookCancelledShipment &&
      input.status !== OrderStatus.CONFIRMED &&
      input.status !== OrderStatus.PROCESSING
    ) {
      // Give a status-specific reason so the admin sees an accurate state instead of a
      // generic "not shippable" message once the order has progressed past booking.
      const reasonByStatus: Partial<Record<OrderStatus, string>> = {
        [OrderStatus.SHIPPED]: 'Order is already shipped.',
        [OrderStatus.OUT_FOR_DELIVERY]: 'Order is out for delivery.',
        [OrderStatus.DELIVERED]: 'Order has been delivered.',
        [OrderStatus.CANCELLED]: 'Order is cancelled.',
        [OrderStatus.REFUNDED]: 'Order has been refunded.',
        [OrderStatus.PENDING_PAYMENT]: 'Order is awaiting payment.',
        [OrderStatus.PAYMENT_FAILED]: 'Order payment failed.'
      };
      return {
        canShipNow: false,
        shipBlockReason: reasonByStatus[input.status] ?? 'Order is not in a shippable state.'
      };
    }
    if (isFullRefundOutstanding(input.payment)) {
      return {
        canShipNow: false,
        shipBlockReason: 'All the money for this order is being refunded, so it must not be shipped.'
      };
    }
    if (canRebookCancelledShipment) {
      return { canShipNow: true, shipBlockReason: null };
    }
    if (!input.awbNumber && input.shipmentStatus === 'PENDING' && !input.bookingRefused) {
      // Booking intent: a courier booking is in flight (or awaiting recovery by the
      // booking-intent sweep). Re-shipping now could double-book at the courier.
      return { canShipNow: false, shipBlockReason: 'Shipment booking is in progress.' };
    }
    if (input.awbNumber || (input.shipmentStatus && !input.bookingRefused)) {
      return { canShipNow: false, shipBlockReason: 'Shipment is already booked for this order.' };
    }
    if (
      (input.paymentMode ?? 'PREPAID') !== 'COD' &&
      input.payment?.status !== PaymentStatus.CAPTURED &&
      // Part of the money went back, the rest pays for this parcel (a full refund ended above).
      input.payment?.status !== PaymentStatus.PARTIALLY_REFUNDED
    ) {
      return {
        canShipNow: false,
        shipBlockReason: 'Captured payment is required before shipping prepaid orders.'
      };
    }
    if (input.hasCompleteShippingAddress === false) {
      return { canShipNow: false, shipBlockReason: 'Shipping address is incomplete.' };
    }
    if (input.hasItems === false) {
      return { canShipNow: false, shipBlockReason: 'Order has no shippable items.' };
    }
    if (input.pickupPincodeConfigured === false) {
      return { canShipNow: false, shipBlockReason: 'Pickup pincode is not configured.' };
    }
    return { canShipNow: true, shipBlockReason: null };
  }

  // (Removed 2026-07-04) enqueueMerchantShipmentNotifications: the store-contact
  // "order shipped" alert is replaced by per-admin opt-in AdminNewOrder
  // notifications on order placement (see order-processing.worker).

  private secureTokenMatch(actual: string | undefined, expected: string): boolean {
    if (!actual) {
      return false;
    }
    const actualBuffer = Buffer.from(actual, 'utf8');
    const expectedBuffer = Buffer.from(expected, 'utf8');
    if (actualBuffer.length !== expectedBuffer.length) {
      return false;
    }
    return timingSafeEqual(actualBuffer, expectedBuffer);
  }

  private hashIdentifier(value: string): string {
    return createHash('sha256').update(value).digest('hex').slice(0, 24);
  }

  private buildScopedKey(scope: string, identifier: string): string {
    return `${scope}:${this.hashIdentifier(identifier)}`;
  }

  private async resolveRuntimeConfig(keys: readonly string[]): Promise<NodeJS.ProcessEnv> {
    const runtimeConfig: NodeJS.ProcessEnv = {};
    const prismaLike = (this.fastify as unknown as { prisma?: unknown }).prisma as
      | { opsConfigSecret?: unknown }
      | undefined;
    if (!prismaLike?.opsConfigSecret) {
      return runtimeConfig;
    }

    const opsConfigSecretDelegate = prismaLike.opsConfigSecret as unknown as {
      findMany?: (args: {
        where: { isActive: true; secretKey: { in: string[] } };
        select: { secretKey: true; encryptedValue: true };
      }) => Promise<Array<{ secretKey: string; encryptedValue: string }>>;
    };

    if (!opsConfigSecretDelegate.findMany) {
      return runtimeConfig;
    }

    const rows = await opsConfigSecretDelegate.findMany({
      where: {
        isActive: true,
        secretKey: { in: [...keys] }
      },
      select: {
        secretKey: true,
        encryptedValue: true
      }
    });

    for (const row of rows) {
      runtimeConfig[row.secretKey] = decryptOpsConfigValue(row.encryptedValue);
    }

    return runtimeConfig;
  }

  /**
   * Refuses a courier event dated further in the future than the allowed clock difference.
   *
   * An OLD event is accepted: couriers push scans late (offline scanners, queues, redelivery),
   * and refusing one loses it. Age would not stop a replay either, because the courier's token
   * is static, so whoever holds it can write any time. Replays are stopped by the inbox, which
   * keeps every (AWB, status, time) for good, and an old event cannot move a shipment
   * backwards (`shouldApplyShipmentStatus`).
   */
  private assertShippingWebhookOccurrenceSkew(
    occurredAt: string | undefined,
    startedAt: number,
    eventLabel: string,
    runtimeConfig: NodeJS.ProcessEnv,
    activeProvider: 'shiprocket' | 'delhivery' | 'noop'
  ): void {
    // Shiprocket payloads often carry historical scan timestamps; rely on idempotency/inbox dedupe instead.
    if (activeProvider === 'shiprocket') {
      return;
    }

    const raw = occurredAt?.trim();
    if (!raw) {
      return;
    }
    const eventMs = Date.parse(raw);
    if (Number.isNaN(eventMs)) {
      recordWebhookEvent({
        provider: 'shipping',
        event: eventLabel,
        result: 'rejected',
        durationMs: Date.now() - startedAt
      });
      throw new AppError(
        ERROR_CODES.VALIDATION_ERROR,
        'Invalid occurredAt timestamp in shipping webhook payload',
        400
      );
    }
    const maxSkewRaw =
      runtimeConfig.DELHIVERY_WEBHOOK_MAX_SKEW_SECONDS ?? process.env.DELHIVERY_WEBHOOK_MAX_SKEW_SECONDS;
    const maxSkewSeconds = Number(maxSkewRaw ?? 300);
    const limitMs =
      (Number.isFinite(maxSkewSeconds) && maxSkewSeconds > 0 ? maxSkewSeconds : 300) * 1000;
    if (eventMs - Date.now() > limitMs) {
      recordWebhookEvent({
        provider: 'shipping',
        event: eventLabel,
        result: 'rejected',
        durationMs: Date.now() - startedAt
      });
      throw new AppError(
        ERROR_CODES.UNAUTHORISED,
        'Shipping webhook event timestamp outside allowed window',
        401
      );
    }
  }

  /**
   * Decides the fulfilment channel for a cart and prices it — always a single order.
   *
   * A whitelisted pincode means the merchant delivers the whole cart at the local fee
   * (LOCAL); otherwise it is an ordinary courier order — unless the cart holds a product
   * flagged `isLocalDeliveryOnly`, which cannot be couriered, in which case checkout is
   * refused with LOCAL_DELIVERY_ONLY_UNAVAILABLE (`error.details.products` names what to
   * remove). See common/shipping/local-delivery-split.ts for the full table.
   */
  private async resolveFulfilmentGroups(input: {
    db: Prisma.TransactionClient | PrismaClient;
    cartService: CartService;
    cart: { id: string; coupon: Coupon | null; items: CheckoutCartItem[] };
    userId: string;
    destinationPincode: string;
    paymentMode: 'COD' | 'PREPAID';
    subtotal: number;
    discountAmount: number;
    freeShippingCoupon: boolean;
    /** The delivery mode this checkout resolved once, up front. */
    deliveryEnabled: boolean;
    selectedShippingProviderHint?: string | undefined;
    courierCompanyIdHint?: number | undefined;
  }): Promise<{ mode: LocalDeliverySplitMode | 'NO_DELIVERY'; group: FulfilmentGroup }> {
    // Delivery switched off: no provider, only the merchant's own flat charge (0 when none is
    // set), and local-delivery-only products are sellable to any pincode because nothing is
    // couriered. Client hints are ignored.
    if (!input.deliveryEnabled) {
      const shippingCharge = await resolveSelfDeliveryChargePaise(input.db);
      return {
        mode: 'NO_DELIVERY',
        group: {
          channel: 'NONE',
          items: input.cart.items,
          subtotal: input.subtotal,
          shippingCharge,
          discountAmount: input.discountAmount,
          total: Math.max(input.subtotal + shippingCharge - input.discountAmount, 0),
          selectedShippingProvider: null,
          courierCompanyId: null,
          estimatedDays: null
        }
      };
    }

    // Free-above threshold is evaluated on the whole-cart subtotal.
    const localQuote = await input.cartService.getLocalDeliveryQuoteForCheckout(
      input.destinationPincode,
      input.subtotal,
      input.freeShippingCoupon,
      input.db
    );

    const decorated = input.cart.items.map((item) => ({
      item,
      isLocalDeliveryOnly: item.variant.product.isLocalDeliveryOnly === true
    }));
    const plan = classifyLocalDeliverySplit(decorated, {
      pincodeLocallyDeliverable: localQuote != null
    });

    if (plan.mode === 'BLOCKED') {
      const products = plan.blockedItems.map(({ item }) => ({
        variantId: item.variantId,
        productName: item.variant.product.name,
        variantName: item.variant.name,
        sku: item.variant.sku
      }));
      throw new AppError(
        ERROR_CODES.LOCAL_DELIVERY_ONLY_UNAVAILABLE,
        'Some items in your cart are available for local delivery only and cannot be delivered to this pincode. Remove them to continue.',
        422,
        { pincode: input.destinationPincode, products }
      );
    }

    // ALL_LOCAL — the merchant delivers the whole cart at the pincode fee, no courier.
    if (plan.mode === 'ALL_LOCAL') {
      const quote = localQuote!; // non-null here: ALL_LOCAL only reachable for a whitelisted pincode
      return {
        mode: plan.mode,
        group: {
          channel: 'LOCAL',
          items: input.cart.items,
          subtotal: input.subtotal,
          shippingCharge: quote.shippingChargePaise,
          discountAmount: input.discountAmount,
          total: Math.max(input.subtotal + quote.shippingChargePaise - input.discountAmount, 0),
          selectedShippingProvider: 'LOCAL',
          courierCompanyId: null,
          estimatedDays: quote.estimatedDays
        }
      };
    }

    // ALL_COURIER — ordinary courier order over the whole cart.
    const courierQuote = await this.resolveCourierQuoteForItems({
      db: input.db,
      cartService: input.cartService,
      cart: input.cart,
      items: input.cart.items,
      userId: input.userId,
      destinationPincode: input.destinationPincode,
      paymentMode: input.paymentMode,
      ...(input.selectedShippingProviderHint !== undefined
        ? { selectedShippingProviderHint: input.selectedShippingProviderHint }
        : {}),
      ...(input.courierCompanyIdHint !== undefined
        ? { courierCompanyIdHint: input.courierCompanyIdHint }
        : {})
    });
    return {
      mode: plan.mode,
      group: {
        channel: 'COURIER',
        items: input.cart.items,
        subtotal: input.subtotal,
        shippingCharge: courierQuote.shippingChargePaise,
        discountAmount: input.discountAmount,
        total: Math.max(input.subtotal + courierQuote.shippingChargePaise - input.discountAmount, 0),
        selectedShippingProvider: courierQuote.provider,
        courierCompanyId: courierQuote.courierCompanyId,
        estimatedDays: courierQuote.estimatedDays
      }
    };
  }

  /**
   * Authoritative courier quote for the cart.
   *
   * The provider is ALWAYS chosen server-side as the cheapest serviceable option — never
   * trusted from the client. Priority: cached quote the customer saw → fresh cross-provider
   * comparison → noop/single-provider fallback.
   */
  private async resolveCourierQuoteForItems(input: {
    db: Prisma.TransactionClient | PrismaClient;
    cartService: CartService;
    cart: { id: string; coupon: Coupon | null };
    items: CheckoutCartItem[];
    userId: string;
    destinationPincode: string;
    paymentMode: 'COD' | 'PREPAID';
    selectedShippingProviderHint?: string | undefined;
    courierCompanyIdHint?: number | undefined;
  }): Promise<{
    provider: 'DELHIVERY' | 'SHIPROCKET' | null;
    shippingChargePaise: number;
    courierCompanyId: number | null;
    estimatedDays: number | null;
  }> {
    const { cartService } = input;
    const usingNoop = cartService.usesNoopShipping();
    const pickupPincode = await resolvePickupPincode(input.db as unknown as PrismaClient, {
      noopFallback: usingNoop ? '500001' : null
    });
    if (!pickupPincode) {
      throw new AppError(ERROR_CODES.INTERNAL_ERROR, 'Shipping provider is not configured', 503);
    }

    const quoteCart = { coupon: input.cart.coupon, items: input.items };

    let authoritativeQuote = usingNoop
      ? null
      : await cartService.getStoredShippingQuote(
          input.userId,
          undefined,
          input.cart.id,
          input.destinationPincode,
          input.paymentMode,
          input.db
        );
    if (authoritativeQuote?.provider === 'LOCAL') {
      // Stale LOCAL quote (pincode de-whitelisted between quote and checkout) — discard.
      authoritativeQuote = null;
    }
    if (!authoritativeQuote && !usingNoop) {
      authoritativeQuote = await cartService.getCheapestProviderQuoteForCart({
        cart: quoteCart,
        destinationPincode: input.destinationPincode,
        pickupPincode,
        paymentMode: input.paymentMode,
        db: input.db
      });
    }

    if (authoritativeQuote && authoritativeQuote.provider !== 'LOCAL') {
      return {
        provider: authoritativeQuote.provider,
        shippingChargePaise: authoritativeQuote.shippingChargePaise,
        courierCompanyId: authoritativeQuote.courierCompanyId ?? null,
        estimatedDays: authoritativeQuote.estimatedDays ?? null
      };
    }

    const rawProviderKey = input.selectedShippingProviderHint?.toLowerCase();
    const selectedProviderKey: 'delhivery' | 'shiprocket' | undefined =
      rawProviderKey === 'delhivery' || rawProviderKey === 'shiprocket' ? rawProviderKey : undefined;
    const providerOverride =
      selectedProviderKey && !usingNoop
        ? (createShippingAdapterForProvider(selectedProviderKey) ?? undefined)
        : undefined;

    const noopQuote = await cartService.computeShippingChargeForCart({
      cart: quoteCart,
      destinationPincode: input.destinationPincode,
      originPincode: pickupPincode,
      usingNoop,
      paymentMode: input.paymentMode,
      db: input.db,
      ...(providerOverride ? { provider: providerOverride } : {})
    });
    const hintedProvider =
      selectedProviderKey === 'delhivery'
        ? 'DELHIVERY'
        : selectedProviderKey === 'shiprocket'
          ? 'SHIPROCKET'
          : null;
    return {
      provider: hintedProvider,
      shippingChargePaise: noopQuote.shippingChargePaise,
      courierCompanyId: input.courierCompanyIdHint ?? noopQuote.courierCompanyId ?? null,
      estimatedDays: noopQuote.estimatedDays ?? null
    };
  }

  async createOrder(userId: string | undefined, input: CreateOrderInput | undefined) {
    if (!input) {
      throw new AppError(ERROR_CODES.VALIDATION_ERROR, 'Order payload is required', 400);
    }
    if (!userId) {
      throw new AppError(ERROR_CODES.UNAUTHORISED, 'Authentication required before checkout', 401);
    }

    // Read the switch once, straight from Postgres, and use that answer for this whole
    // checkout: the gate, the charge and the stamp on the order must never disagree.
    const deliveryEnabled = await isDeliveryEnabled(this.fastify.prisma, this.fastify.log, {
      fresh: true
    });
    if (!deliveryEnabled && input.paymentMode === 'COD') {
      // COD cash is only recorded as collected on DELIVERED, which such an order never reaches.
      throw new AppError(
        ERROR_CODES.DELIVERY_DISABLED,
        'Cash on Delivery is not available. Please pay online.',
        409
      );
    }

    const address =
      userId && input.addressId
        ? await this.fastify.prisma.address.findFirst({
            where: { id: input.addressId, userId }
          })
        : null;
    if (userId && input.addressId && !address) {
      throw new AppError(ERROR_CODES.NOT_FOUND, 'Address not found', 404);
    }

    const shippingAddress = address
      ? {
          fullName: address.fullName,
          phone: address.phone,
          line1: address.line1,
          line2: address.line2 ?? undefined,
          city: address.city,
          state: address.state,
          pincode: address.pincode
        }
      : input.shippingAddress;
    if (!shippingAddress) {
      throw new AppError(ERROR_CODES.VALIDATION_ERROR, 'Shipping address is required', 400);
    }

    const cartService = new CartService(this.fastify);
    const serviceability = await cartService.checkPincodeServiceability(shippingAddress.pincode, {
      deliveryEnabled,
      // The parcel's weight is checked with the delivery quote below, once the cart is loaded.
      paymentMode: input.paymentMode === 'COD' ? 'COD' : 'PREPAID'
    });
    if (!serviceability.serviceable) {
      throw new AppError(
        ERROR_CODES.PINCODE_NOT_SERVICEABLE,
        'Delivery is unavailable for this pincode',
        422
      );
    }

    // Ask the couriers now: the transaction below must not wait for them.
    if (
      deliveryEnabled &&
      (await cartService.storeCourierQuoteForCheckout(
        userId,
        shippingAddress.pincode,
        input.paymentMode === 'COD' ? 'COD' : 'PREPAID'
      ))
    ) {
      throw this.deliveryChargeMovedError();
    }

    let stalePrices: StaleCartPrice[] = [];
    let unusableCouponId: string | null = null;
    const createdOrder = await this.fastify.prisma.$transaction(async (tx) => {
      const cart = await tx.cart.findFirst({
        where: { userId },
        include: {
          coupon: true,
          reservations: true,
          items: {
            include: {
              variant: {
                include: {
                  inventory: true,
                  product: {
                    select: { categoryId: true, name: true, isActive: true, isLocalDeliveryOnly: true }
                  }
                }
              }
            }
          }
        }
      });

      if (!cart || cart.items.length === 0) {
        throw new AppError(ERROR_CODES.VALIDATION_ERROR, 'Cart is empty', 400);
      }

      // Deactivated variants/products are purged from carts at deactivation time, but a cart line
      // can still race the deactivation (or predate the purge). Never let an inactive item be
      // ordered — tell the customer exactly which line to remove.
      const inactiveItem = cart.items.find(
        (item) => !item.variant.isActive || !item.variant.product.isActive
      );
      if (inactiveItem) {
        throw new AppError(
          ERROR_CODES.VALIDATION_ERROR,
          `"${inactiveItem.variant.product.name}" is no longer available. Remove it from your cart to continue.`,
          400
        );
      }

      stalePrices = findStaleCartPrices(cart.items);
      if (stalePrices.length > 0) {
        // Abort the transaction; the snapshots are refreshed outside it (below) so the
        // refresh is not rolled back with the rejected checkout.
        throw new AppError(ERROR_CODES.PRICE_CHANGED, 'Cart prices changed', 409);
      }

      const storeSettings = await tx.storeSettings.findUnique({
        where: { singletonKey: 'default' },
        select: { minOrderValuePaise: true }
      });

      // Whoever orders second waits here, and then sees the hold the first order makes below.
      const orderedVariantIds = cart.items.map((item) => item.variantId);
      await lockInventoryRows(tx, orderedVariantIds);
      const shelf = new Map(
        (
          await tx.inventory.findMany({
            where: { variantId: { in: orderedVariantIds } },
            select: { variantId: true, quantity: true }
          })
        ).map((row) => [row.variantId, row.quantity])
      );
      for (const item of cart.items) {
        const reservationDelegate = (
          tx as unknown as { cartReservation?: Prisma.TransactionClient['cartReservation'] }
        ).cartReservation;
        const reservedByOtherCarts = reservationDelegate
          ? await reservationDelegate.aggregate({
              where: {
                variantId: item.variantId,
                cartId: { not: cart.id },
                expiresAt: { gt: new Date() }
              },
              _sum: { quantity: true }
            })
          : { _sum: { quantity: 0 } };
        const available = Math.max(
          (shelf.get(item.variantId) ?? 0) - (reservedByOtherCarts._sum.quantity ?? 0),
          0
        );
        if (available < item.quantity) {
          throw soldOutError(item.variant, available);
        }
      }

      const subtotal = cart.items.reduce(
        (sum, item) => sum + item.priceSnapshot * item.quantity,
        0
      );
      const minimumOrderValue = storeSettings?.minOrderValuePaise ?? 0;
      if (subtotal < minimumOrderValue) {
        throw new AppError(
          ERROR_CODES.VALIDATION_ERROR,
          belowMinimumOrderMessage(minimumOrderValue),
          400
        );
      }
      const couponsEnabled = await isStorefrontCouponsEnabled(tx);
      const effectiveCoupon = this.resolveCheckoutCoupon(cart.coupon, couponsEnabled, deliveryEnabled);
      const flagUnusableCoupon = (error: unknown): never => {
        if (effectiveCoupon && error instanceof AppError) {
          unusableCouponId = effectiveCoupon.id;
        }
        throw error;
      };
      if (effectiveCoupon) {
        await this.validateOrderCoupon(effectiveCoupon, subtotal, userId, cart.items, tx).catch(flagUnusableCoupon);
      }
      const discountAmount = this.calculateOrderDiscount(subtotal, effectiveCoupon, cart.items);
      const requestedPaymentMode = input.paymentMode ?? 'PREPAID';
      const paymentModeForQuote: 'COD' | 'PREPAID' = requestedPaymentMode === 'COD' ? 'COD' : 'PREPAID';

      // Random, unguessable customer-facing reference (see order-number.ts) — sequential
      // numbers leaked order volume and were enumerable.
      const orderNumber = await generateUniqueOrderNumber(
        tx as unknown as Parameters<typeof generateUniqueOrderNumber>[0]
      );

      // Decide the fulfilment channel. A whitelisted pincode → the whole cart is delivered
      // locally; otherwise courier — unless the cart holds a local-delivery-only product bound
      // for a non-whitelisted pincode, which throws LOCAL_DELIVERY_ONLY_UNAVAILABLE.
      const { group } = await this.resolveFulfilmentGroups({
        db: tx,
        cartService,
        cart,
        userId,
        destinationPincode: shippingAddress.pincode,
        paymentMode: paymentModeForQuote,
        subtotal,
        discountAmount,
        freeShippingCoupon: effectiveCoupon?.type === CouponType.FREE_SHIPPING,
        deliveryEnabled,
        ...(input.selectedShippingProvider !== undefined
          ? { selectedShippingProviderHint: input.selectedShippingProvider }
          : {}),
        ...(input.courierCompanyId !== undefined
          ? { courierCompanyIdHint: input.courierCompanyId }
          : {})
      });
      this.assertDeliveryChargeWasShown(input.shippingChargePaise, group.shippingCharge);
      await this.assertShippingChargeAsShown(cartService, input.shippingChargePaise, {
        userId,
        cartId: cart.id,
        pincode: shippingAddress.pincode,
        paymentMode: paymentModeForQuote,
        chargePaise: group.shippingCharge
      });

      if (requestedPaymentMode === 'COD') {
        const codSettings = await tx.storeSettings.findUnique({
          where: { singletonKey: 'default' },
          select: { isCodEnabled: true }
        });
        if (!(codSettings as { isCodEnabled?: boolean } | null)?.isCodEnabled) {
          throw new AppError(
            ERROR_CODES.VALIDATION_ERROR,
            'Cash on Delivery is not available',
            400
          );
        }
      }
      const orderStatus =
        requestedPaymentMode === 'COD' ? OrderStatus.CONFIRMED : OrderStatus.PENDING_PAYMENT;

      const order = await tx.order.create({
        data: {
          orderNumber,
          userId,
          status: orderStatus,
          deliveryEnabled,
          ...({ paymentMode: requestedPaymentMode } as Record<string, unknown>),
          ...(group.selectedShippingProvider
            ? ({ selectedShippingProvider: group.selectedShippingProvider } as Record<string, unknown>)
            : {}),
          ...(group.courierCompanyId != null
            ? ({ courierCompanyId: group.courierCompanyId } as Record<string, unknown>)
            : {}),
          shippingAddress: {
            fullName: shippingAddress.fullName,
            phone: shippingAddress.phone,
            line1: shippingAddress.line1,
            ...(shippingAddress.line2 ? { line2: shippingAddress.line2 } : {}),
            city: shippingAddress.city,
            state: shippingAddress.state,
            pincode: shippingAddress.pincode
          },
          subtotal: group.subtotal,
          shippingCharge: group.shippingCharge,
          // No courier quoted anything when the delivery switch is off, so the column stays null.
          ...(deliveryEnabled
            ? ({ shippingChargeQuotedPaise: group.shippingCharge } as Record<string, unknown>)
            : {}),
          discountAmount: group.discountAmount,
          total: group.total,
          ...(input.notes !== undefined ? { notes: input.notes } : {}),
          ...(effectiveCoupon ? { coupons: { connect: { id: effectiveCoupon.id } } } : {})
        }
      });

      if (requestedPaymentMode === 'COD') {
        await tx.payment.create({
          data: {
            orderId: order.id,
            provider: PaymentProvider.COD,
            providerOrderId: `COD-${orderNumber}`,
            amount: group.total,
            currency: 'INR',
            status: PaymentStatus.CREATED
          }
        });
      }

      for (const item of group.items) {
        await tx.orderItem.create({
          data: {
            orderId: order.id,
            variantId: item.variantId,
            productName: item.variant.product.name,
            variantName: item.variant.name,
            sku: item.variant.sku,
            quantity: item.quantity,
            unitPrice: item.priceSnapshot,
            totalPrice: item.priceSnapshot * item.quantity,
            // Snapshot, not a live read: the invoice must keep printing the weight
            // that was actually sold even if the variant is edited later.
            weightGrams: item.variant.weight ?? null
          }
        });
      }

      const initialStatus =
        ((order as Record<string, unknown>)['status'] as OrderStatus) ??
        OrderStatus.PENDING_PAYMENT;
      await tx.orderStatusHistory.create({
        data: {
          orderId: order.id,
          fromStatus: null,
          toStatus: initialStatus,
          triggeredBy: 'SYSTEM',
          note: 'Order created'
        }
      });

      // Take exactly the lines this order was made from. A second checkout of the same cart waits
      // here for the first and then finds them gone; a line added meanwhile stays in the cart.
      const claimed = await tx.cartItem.deleteMany({
        where: { cartId: cart.id, OR: cart.items.map(({ id, quantity }) => ({ id, quantity })) }
      });
      if (claimed.count !== cart.items.length) {
        throw new AppError(
          ERROR_CODES.CONFLICT,
          'Your cart changed or was already ordered. Check your orders, then reload your cart and try again.',
          409
        );
      }
      const reservationDelegate = (
        tx as unknown as { cartReservation?: Prisma.TransactionClient['cartReservation'] }
      ).cartReservation;
      if (reservationDelegate) {
        // Hold the ordered units until the order job takes them off the shelf and removes the hold.
        // The cart's own hold may be gone by now, so it is made here if there is none.
        const now = Date.now();
        const expiresAt = new Date(now + 30 * 60 * 1000);
        for (const { variantId, quantity } of cart.items) {
          const live = cart.reservations?.find((row) => row.variantId === variantId && row.expiresAt.getTime() > now);
          // A live hold above the cart quantity also covers an order awaiting its payment retry.
          const held = Math.max(quantity, live?.quantity ?? 0);
          await reservationDelegate.upsert({
            where: { cartId_variantId: { cartId: cart.id, variantId } },
            create: { cartId: cart.id, variantId, quantity: held, expiresAt },
            update: { quantity: held, expiresAt }
          });
        }
      }
      await tx.cart.update({ where: { id: cart.id }, data: { couponId: null } });

      if (requestedPaymentMode === 'COD' && effectiveCoupon) {
        await finalizeCouponUsageForOrder(tx, {
          orderId: order.id,
          userId,
          discountAmount,
          coupons: [{ id: effectiveCoupon.id, usesCount: effectiveCoupon.usesCount }]
        }).catch((error: unknown) => {
          // Lost the last use to a concurrent checkout. A CONFLICT (contention) stays retryable.
          if (error instanceof AppError && error.code === ERROR_CODES.COUPON_USAGE_EXCEEDED) {
            unusableCouponId = effectiveCoupon.id;
          }
          throw error;
        });
      }

      // COD orders are CONFIRMED immediately, so queue the canonical side-effect handler
      // (stock deduction, OrderConfirmed message, invoice) in the SAME transaction, exactly
      // as confirmPrepaid does. Inserted after the commit, one failed write left a real
      // order that nothing ever processed, while the customer saw an error and re-ordered.
      if (requestedPaymentMode === 'COD') {
        await tx.outboxMessage.create({
          data: {
            queueName: 'orderProcessing',
            jobName: 'process-order-update',
            payload: {
              orderId: order.id,
              toStatus: OrderStatus.CONFIRMED,
              triggeredBy: 'COD_ORDER_CREATED',
              note: 'COD order placed'
            } as Prisma.InputJsonValue,
            jobId: `process-order-update-cod-created-${order.id}`
          }
        });
      }

      const finalized = await tx.order.findUniqueOrThrow({
        where: { id: order.id },
        include: {
          items: true,
          payment: true,
          invoice: {
            select: {
              invoiceNumber: true,
              pdfUrl: true,
              issuedAt: true
            }
          },
          shipment: {
            include: {
              events: {
                orderBy: { occurredAt: 'desc' }
              }
            }
          },
          creditNotes: ORDER_CREDIT_NOTES,
          statusHistory: {
            orderBy: { createdAt: 'desc' }
          }
        }
      });

      return this.serializeOrder(finalized, {
        exposeProviderReferences: false,
        exposeInternalReferences: false
      });
    }, STOCK_LOCK_TRANSACTION).catch(async (error: unknown) => {
      if (stalePrices.length > 0) {
        await this.rejectStaleCartPrices(stalePrices);
      }
      if (unusableCouponId) {
        await this.rejectUnusableCartCoupon(userId, unusableCouponId);
      }
      throw error;
    });
    recordCheckoutPath('/api/v1/orders', 'success');

    return createdOrder;
  }

  async getMyOrderById(userId: string, orderId: string) {
    const order = await this.fastify.prisma.order.findFirst({
      where: { id: orderId, userId },
      include: {
        // Variant → product slug + first image let the storefront render item thumbnails and
        // deep-link each line back to its PDP (`/products/<slug>?variant=<id>`).
        items: {
          include: {
            variant: {
              select: {
                isActive: true,
                product: {
                  select: {
                    slug: true,
                    isActive: true,
                    images: {
                      orderBy: { sortOrder: 'asc' },
                      take: 1,
                      select: { url: true }
                    }
                  }
                }
              }
            }
          }
        },
        payment: true,
        couponUsages: {
          include: {
            coupon: {
              select: {
                code: true
              }
            }
          }
        },
        invoice: {
          select: {
            invoiceNumber: true,
            pdfUrl: true,
            issuedAt: true
          }
        },
        shipment: {
          include: {
            events: {
              orderBy: { occurredAt: 'desc' }
            }
          }
        },
        creditNotes: ORDER_CREDIT_NOTES,
        statusHistory: {
          orderBy: { createdAt: 'desc' }
        }
      }
    });

    if (!order) {
      throw new AppError(ERROR_CODES.NOT_FOUND, 'Order not found', 404);
    }

    if (order.status === OrderStatus.PENDING_PAYMENT || order.status === OrderStatus.PAYMENT_FAILED) {
      throw new AppError(ERROR_CODES.NOT_FOUND, 'Order not found', 404);
    }

    // Surface the order's return requests so the customer can see the status of a return they
    // filed (and the UI can hide the "request a return" action while one is in flight).
    const returnRequests = await this.fastify.prisma.returnRequest.findMany({
      where: { orderId },
      orderBy: { createdAt: 'desc' },
      select: { id: true, status: true, reason: true, adminNote: true, items: true, createdAt: true, updatedAt: true }
    });
    const returnable = returnableQuantities(
      order.items,
      returnRequests.filter((request) => request.status === 'REFUNDED')
    );
    const serialized = this.serializeOrder(order, {
      exposeProviderReferences: false,
      exposeInternalReferences: false
    });

    return {
      ...serialized,
      items: serialized.items.map((item) => ({ ...item, returnableQuantity: returnable.get(item.id) ?? 0 })),
      returnRequests: returnRequests.map((rr) => ({
        id: rr.id,
        status: rr.status,
        reason: rr.reason,
        adminNote: this.customerReturnNote(rr.adminNote),
        createdAt: rr.createdAt.toISOString(),
        updatedAt: rr.updatedAt.toISOString()
      }))
    };
  }

  async getMyInvoicePdf(
    userId: string,
    orderId: string
  ): Promise<{ invoiceNumber: string; content: Buffer }> {
    // NOT gated on the GST flag (2026-08-10): every order has a downloadable document.
    // With GST off it is a plain "INVOICE" with no tax columns — a customer is always
    // entitled to a bill, so turning GST off must never remove the download.

    const order = await this.fastify.prisma.order.findFirst({
      where: { id: orderId, userId },
      select: {
        id: true,
        status: true,
        invoice: {
          select: {
            invoiceNumber: true,
            pdfUrl: true
          }
        }
      }
    });

    if (!order) {
      throw new AppError(ERROR_CODES.NOT_FOUND, 'Invoice not found', 404);
    }

    const invoice = await this.resolveOrGenerateInvoice(order, 'customer');

    const content = await this.readInvoicePdfSelfHealing(order.id, invoice, 'customer');
    return { invoiceNumber: invoice.invoiceNumber, content };
  }

  /** PDF of a credit note on one of the customer's own orders. */
  async getMyCreditNotePdf(userId: string, orderId: string, creditNoteNumber: string): Promise<Buffer> {
    return this.loadCreditNotePdf({ orderId, creditNoteNumber, userId }, 'customer');
  }

  /** PDF of a credit note on any order. */
  async adminGetCreditNotePdf(orderId: string, creditNoteNumber: string): Promise<Buffer> {
    return this.loadCreditNotePdf({ orderId, creditNoteNumber }, 'admin');
  }

  /** Same audience rule as invoices: only an admin sees a store configuration problem. */
  private async loadCreditNotePdf(
    key: { orderId: string; creditNoteNumber: string; userId?: string },
    audience: 'admin' | 'customer'
  ): Promise<Buffer> {
    const content = await readCreditNotePdf(this.fastify.prisma, this.invoiceStorage, key).catch(
      (error: unknown) => {
        if (audience === 'customer' && error instanceof AppError && error.statusCode < 500) {
          this.fastify.log?.warn({ err: error, orderId: key.orderId }, 'credit note PDF could not be produced');
          return null;
        }
        throw error;
      }
    );
    if (!content) {
      throw new AppError(ERROR_CODES.NOT_FOUND, 'Credit note not found', 404);
    }
    return content;
  }

  /**
   * Read the stored invoice PDF, self-healing a missing file: an Invoice row whose
   * PDF vanished from storage (container filesystem replaced before the shared
   * volume existed, host migration, manual delete) is re-rendered under its
   * already-issued invoice number instead of 404ing forever — the row is the legal
   * record; the file is just a rendering of it. Config-class regeneration failures
   * follow the same audience rules as resolveOrGenerateInvoice: admins see the
   * actionable 4xx, customers get a plain 404; unexpected failures rethrow so the
   * >=500 error-handler alerting fires.
   */
  private async readInvoicePdfSelfHealing(
    orderId: string,
    invoice: { invoiceNumber: string; pdfUrl: string },
    audience: 'admin' | 'customer'
  ): Promise<Buffer> {
    try {
      return await this.invoiceStorage.readInvoicePdf(invoice.pdfUrl);
    } catch (readError) {
      const missingFile = readError instanceof AppError && readError.statusCode === 404;
      if (!missingFile) {
        throw readError;
      }
      this.fastify.log?.warn(
        { orderId, invoiceNumber: invoice.invoiceNumber },
        'stored invoice PDF missing — re-rendering under the issued invoice number'
      );
      try {
        const regenerated = await regenerateInvoicePdfForOrder(
          this.fastify.prisma,
          orderId,
          this.invoiceStorage
        );
        if (!regenerated) {
          // No Invoice row after all — genuine 404 (row deleted between resolve and read).
          throw readError;
        }
        return await this.invoiceStorage.readInvoicePdf(regenerated.pdfUrl);
      } catch (error) {
        if (error === readError) {
          throw readError;
        }
        const isConfigError =
          error instanceof AppError && error.statusCode >= 400 && error.statusCode < 500;
        this.fastify.log?.[isConfigError ? 'warn' : 'error'](
          { err: error, orderId, audience },
          'invoice PDF self-heal regeneration failed'
        );
        if (audience === 'customer' && isConfigError) {
          throw new AppError(ERROR_CODES.NOT_FOUND, 'Invoice not found', 404);
        }
        throw error;
      }
    }
  }

  /**
   * Resolve an order's invoice for download, generating it on demand when missing.
   *
   * The primary path stays the async `generate-invoice` job enqueued at order
   * confirmation — in the normal case the PDF already exists and this just returns
   * it. The synchronous fallback covers a download clicked before that job ran (or
   * after it dead-lettered), so the "Download invoice" button works for every
   * invoice-eligible order. Safe under concurrent clicks: generation re-checks for
   * an existing invoice inside its transaction and `Invoice.orderId` is unique, so
   * a lost race falls through to serving the winner's invoice.
   */
  private async resolveOrGenerateInvoice(
    order: {
      id: string;
      status: string;
      invoice: { invoiceNumber: string; pdfUrl: string | null } | null;
    },
    audience: 'admin' | 'customer'
  ): Promise<{ invoiceNumber: string; pdfUrl: string }> {
    let invoice = order.invoice;

    if ((!invoice || !invoice.pdfUrl) && isInvoiceEligibleOrderStatus(order.status)) {
      try {
        await generateInvoiceForOrder(this.fastify.prisma, order.id, this.invoiceStorage);
      } catch (error) {
        const raced = await this.fastify.prisma.invoice.findUnique({
          where: { orderId: order.id },
          select: { id: true }
        });
        if (!raced) {
          // Merchant-fixable configuration problems (incomplete seller identity) surface
          // as 4xx AppErrors from generation. Admins get the actionable message; customers
          // must never see internal config state, so config-class failures become the same
          // 404 the endpoint returned before on-demand generation existed. UNEXPECTED
          // failures (storage, renderer, DB) rethrow for BOTH audiences: the global error
          // handler is what fires the technical-failure alert on >=500 responses, so
          // masking them here would silence real outages.
          const isConfigError =
            error instanceof AppError && error.statusCode >= 400 && error.statusCode < 500;
          this.fastify.log?.[isConfigError ? 'warn' : 'error'](
            { err: error, orderId: order.id, audience },
            'on-demand invoice generation failed'
          );
          if (audience === 'customer' && isConfigError) {
            throw new AppError(ERROR_CODES.NOT_FOUND, 'Invoice not found', 404);
          }
          throw error;
        }
        this.fastify.log?.warn(
          { err: error, orderId: order.id },
          'concurrent invoice generation race — serving existing invoice'
        );
      }
      invoice = await this.fastify.prisma.invoice.findUnique({
        where: { orderId: order.id },
        select: { invoiceNumber: true, pdfUrl: true }
      });
    }

    if (!invoice || !invoice.pdfUrl) {
      throw new AppError(ERROR_CODES.NOT_FOUND, 'Invoice not found', 404);
    }

    return { invoiceNumber: invoice.invoiceNumber, pdfUrl: invoice.pdfUrl };
  }

  /**
   * Customer-initiated cancel. The input is intentionally NARROWER than the admin
   * `CancelOrderInput`: a customer may give a reason but never an amount. Choosing a
   * partial refund is an admin decision (`adminUpdateOrderStatus`);
   * a customer cancel always refunds the full remaining refundable balance.
   */
  async cancelMyOrder(userId: string, orderId: string, input?: { reason?: string }) {
    const updatedOrder = await this.fastify.prisma.$transaction(async (tx) => {
      // Lock first: an item edit committing in between would make this return the old quantity.
      await lockOrderRow(tx, orderId);
      const existing = await tx.order.findFirst({
        where: { id: orderId, userId },
        include: {
          user: {
            select: {
              email: true,
              phone: true
            }
          },
          items: true,
          payment: true,
          invoice: {
            select: {
              invoiceNumber: true,
              pdfUrl: true,
              issuedAt: true
            }
          },
          shipment: {
            include: {
              events: {
                orderBy: { occurredAt: 'desc' }
              }
            }
          },
          creditNotes: ORDER_CREDIT_NOTES,
          statusHistory: {
            orderBy: { createdAt: 'desc' }
          }
        }
      });

      if (!existing) {
        throw new AppError(ERROR_CODES.NOT_FOUND, 'Order not found', 404);
      }

      if (
        !(existing.status === OrderStatus.CONFIRMED || existing.status === OrderStatus.PROCESSING)
      ) {
        throw new AppError(
          ERROR_CODES.INVALID_STATUS_TRANSITION,
          'Order cannot be cancelled at current status',
          409
        );
      }

      const cancelSettingsDelegate = (
        tx as unknown as { storeSettings?: { findUnique: (args: unknown) => Promise<unknown> } }
      ).storeSettings;
      const cancelSettings = cancelSettingsDelegate
        ? await cancelSettingsDelegate.findUnique({
            where: { singletonKey: 'default' },
            select: { cancellationWindowHours: true }
          })
        : null;
      const windowHours =
        (cancelSettings as { cancellationWindowHours?: number } | null)?.cancellationWindowHours ??
        24;
      const windowExpiry = new Date(existing.createdAt.getTime() + windowHours * 60 * 60 * 1000);
      if (new Date() > windowExpiry) {
        throw new AppError(
          ERROR_CODES.INVALID_STATUS_TRANSITION,
          `Orders can only be cancelled within ${windowHours} hours of placement`,
          409
        );
      }

      await this.updateOrderStatusWithCas({
        tx,
        orderId: existing.id,
        fromStatus: existing.status,
        toStatus: OrderStatus.CANCELLED
      });

      await tx.orderStatusHistory.create({
        data: {
          orderId: existing.id,
          fromStatus: existing.status,
          toStatus: OrderStatus.CANCELLED,
          triggeredBy: 'CUSTOMER',
          note: 'Cancelled by customer'
        }
      });

      if (
        existing.payment?.status === PaymentStatus.CAPTURED ||
        existing.payment?.status === PaymentStatus.PARTIALLY_REFUNDED
      ) {
        if (!existing.payment.providerPaymentId) {
          throw new AppError(ERROR_CODES.CONFLICT, 'Missing provider payment id for refund', 409);
        }
        // No amount is accepted or validated here any more: the customer cancel body no
        // longer carries `refundAmountPaise` (core 0.6.1). The refund job is enqueued with
        // no amount at all, which the refunds worker reads as "the full refundable balance".
        // The jobId is deterministic and matches `adminCancelOrder`'s for the same order.
        await this.writeOutboxMessage(
          tx,
          'refunds',
          'initiate-razorpay-refund',
          {
            orderId: existing.id,
            reason: input?.reason?.trim() || 'Order cancelled and refunded by customer',
            initiatedBy: 'CUSTOMER',
            sourceStatus: OrderStatus.CANCELLED
          },
          `initiate-razorpay-refund:${existing.id}:full:cancelled`
        );
      }

      await restoreOrderInventoryOnCancel(
        tx,
        {
          id: existing.id,
          paymentMode: existing.paymentMode,
          items: existing.items,
          statusHistory: existing.statusHistory
        },
        {
          actor: { type: 'CUSTOMER', label: userId },
          reason: `Restocked by customer cancellation of order ${existing.orderNumber}`
        }
      );

      await releaseCouponUsageForOrder(tx, existing.id);

      const cancelled = await tx.order.findUniqueOrThrow({
        where: { id: existing.id },
        include: {
          user: {
            select: {
              email: true,
              phone: true
            }
          },
          items: true,
          payment: true,
          invoice: {
            select: {
              invoiceNumber: true,
              pdfUrl: true,
              issuedAt: true
            }
          },
          shipment: {
            include: {
              events: {
                orderBy: { occurredAt: 'desc' }
              }
            }
          },
          creditNotes: ORDER_CREDIT_NOTES,
          statusHistory: {
            orderBy: { createdAt: 'desc' }
          }
        }
      });
      await this.queueOrderCancelledMessage(tx, cancelled);
      await this.queueShipmentCancellation(tx, cancelled.id, cancelled.shipment);
      return cancelled;
    }, STOCK_LOCK_TRANSACTION);

    await this.invalidateProductsListCacheAfterCommit({ orderId: updatedOrder.id, cause: 'customer-cancel' });
    recordCheckoutPath('/api/v1/orders/:id/cancel', 'success');
    return this.serializeOrder(updatedOrder, {
      exposeProviderReferences: false,
      exposeInternalReferences: false
    });
  }

  async initiatePayment(userId: string, input: InitiatePaymentInput, opts?: { clientIp?: string }) {
    const order = await this.fastify.prisma.order.findFirst({
      where: { id: input.orderId, userId },
      include: { payment: true }
    });
    if (!order) {
      throw new AppError(ERROR_CODES.NOT_FOUND, 'Order not found', 404);
    }

    if (order.paymentMode === 'COD') {
      throw new AppError(
        ERROR_CODES.VALIDATION_ERROR,
        'COD orders do not require online payment',
        400
      );
    }
    if (order.status !== OrderStatus.PENDING_PAYMENT) {
      throw new AppError(
        ERROR_CODES.INVALID_STATUS_TRANSITION,
        'Payment can only be initiated for pending-payment orders',
        409
      );
    }
    this.assertNotPaidYet(order.payment);
    this.assertPayableOnline(order.total);

    await this.checkoutRisk.assertInitiatePaymentAllowed({
      userId,
      orderId: order.id,
      orderTotalPaise: order.total,
      ...(opts?.clientIp !== undefined ? { clientIp: opts.clientIp } : {})
    });

    // Reuse the Razorpay order already issued for this order while it is still payable for
    // the same amount. Minting a new one on every initiate/retry orphaned the previous
    // order_id: a customer paying it from a still-open modal or second tab was charged, but
    // the webhook and verify could no longer match the payment to this order. Razorpay
    // accepts further attempts on an order_id after a failed one, so FAILED reuses too.
    const reusablePayment = order.payment;
    if (
      reusablePayment &&
      reusablePayment.provider === PaymentProvider.RAZORPAY &&
      reusablePayment.providerOrderId &&
      reusablePayment.amount === order.total &&
      (reusablePayment.status === PaymentStatus.CREATED || reusablePayment.status === PaymentStatus.FAILED)
    ) {
      let payment = reusablePayment;
      if (reusablePayment.status === PaymentStatus.FAILED) {
        await this.fastify.prisma.payment.updateMany({
          where: { id: reusablePayment.id, status: PaymentStatus.FAILED },
          data: { status: PaymentStatus.CREATED }
        });
        // The money may have arrived since the order was read.
        payment = await this.fastify.prisma.payment.findUniqueOrThrow({ where: { id: reusablePayment.id } });
        this.assertNotPaidYet(payment);
      }
      recordCheckoutPath('/api/v1/payments/initiate', 'success');
      return {
        orderId: order.id,
        provider: payment.provider,
        providerOrderId: payment.providerOrderId,
        amount: payment.amount,
        currency: payment.currency,
        ...this.razorpayKey
      };
    }

    let razorpayOrder: { providerOrderId: string; amount: number; currency: string };
    try {
      razorpayOrder = await this.razorpayAdapter.createOrder({
        amount: order.total,
        currency: 'INR',
        receipt: order.orderNumber,
        notes: { orderId: order.id }
      });
    } catch (error) {
      this.fastify.log?.error(
        { err: error, orderId: order.id, userId },
        'Razorpay createOrder failed during payment initiation'
      );
      throw new AppError(ERROR_CODES.INTERNAL_ERROR, 'Unable to initiate payment order', 502);
    }

    const payment = {
      provider: PaymentProvider.RAZORPAY,
      providerOrderId: razorpayOrder.providerOrderId,
      amount: razorpayOrder.amount,
      currency: razorpayOrder.currency,
      status: PaymentStatus.CREATED
    };
    if (order.payment) {
      const replaced = await this.fastify.prisma.payment.updateMany({
        where: { id: order.payment.id, status: { in: [PaymentStatus.CREATED, PaymentStatus.FAILED] } },
        data: payment
      });
      if (replaced.count === 0) {
        // The money arrived since the order was read.
        this.assertNotPaidYet(
          await this.fastify.prisma.payment.findUniqueOrThrow({ where: { id: order.payment.id } })
        );
      }
    } else {
      await this.fastify.prisma.payment.create({ data: { orderId: order.id, ...payment } });
    }

    await this.enqueueAnalyticsEvent(
      AnalyticsEventType.CHECKOUT_STARTED,
      `order:${order.id}`,
      userId,
      {
        orderId: order.id,
        amount: payment.amount
      }
    );

    await this.enqueueAnalyticsEvent(
      AnalyticsEventType.PAYMENT_INITIATED,
      `order:${order.id}`,
      userId,
      {
        orderId: order.id,
        provider: PaymentProvider.RAZORPAY,
        amount: payment.amount
      }
    );

    recordCheckoutPath('/api/v1/payments/initiate', 'success');
    return {
      orderId: order.id,
      provider: payment.provider,
      providerOrderId: payment.providerOrderId,
      amount: payment.amount,
      currency: payment.currency,
      ...this.razorpayKey
    };
  }

  /** The gateway takes no payment under one rupee; its refusal would only say "unable to pay". */
  private assertPayableOnline(totalPaise: number): void {
    if (totalPaise < MIN_ONLINE_PAYMENT_PAISE) {
      throw new AppError(
        ERROR_CODES.VALIDATION_ERROR,
        'Online payment needs a total of at least ₹1. Change your cart or coupon and try again.',
        400
      );
    }
  }

  /** Money that arrived for an order is never asked for twice, whatever the order status says. */
  private assertNotPaidYet(payment: { status: PaymentStatus } | null | undefined): void {
    if (
      payment?.status === PaymentStatus.CAPTURED ||
      payment?.status === PaymentStatus.PARTIALLY_REFUNDED ||
      payment?.status === PaymentStatus.REFUNDED
    ) {
      throw new AppError(
        ERROR_CODES.ORDER_PAYMENT_CAPTURED,
        'We already received a payment for this order. Reload the order to see its current status.',
        409
      );
    }
  }

  async verifyPayment(userId: string, input: VerifyPaymentInput) {
    const order = await this.fastify.prisma.order.findFirst({
      where: { id: input.orderId, userId },
      include: { payment: true }
    });
    if (!order || !order.payment) {
      throw new AppError(ERROR_CODES.NOT_FOUND, 'Payment not found for order', 404);
    }

    const signatureValid = this.razorpayAdapter.verifyPaymentSignature({
      providerOrderId: order.payment.providerOrderId,
      providerPaymentId: input.razorpayPaymentId,
      signature: input.razorpaySignature
    });
    if (!signatureValid) {
      throw new AppError(ERROR_CODES.PAYMENT_VERIFICATION_FAILED, 'Invalid payment signature', 401);
    }

    if (
      order.payment.status === PaymentStatus.CAPTURED &&
      order.payment.providerPaymentId === input.razorpayPaymentId &&
      order.status === OrderStatus.CONFIRMED
    ) {
      recordCheckoutPath('/api/v1/payments/verify', 'success');
      return { message: 'Payment already verified' };
    }

    if (
      order.payment.status === PaymentStatus.CAPTURED &&
      order.payment.providerPaymentId !== input.razorpayPaymentId
    ) {
      throw new AppError(
        ERROR_CODES.CONFLICT,
        'Payment is already captured with a different provider payment id',
        409
      );
    }

    const captureKey = this.buildScopedKey('rzp:capture', input.razorpayPaymentId);
    const captureLock = await this.fastify.redis.set(captureKey, '1', 'EX', 86400, 'NX');
    if (captureLock !== 'OK') {
      recordCheckoutPath('/api/v1/payments/verify', 'accepted');
      return { message: 'Payment verification already processing' };
    }

    try {
      await this.enqueueOutboxMessage(
        'orderProcessing',
        'deduct-inventory',
        {
          event: 'payment.captured',
          providerOrderId: order.payment.providerOrderId,
          providerPaymentId: input.razorpayPaymentId,
          payloadMetadata: {
            source: 'verify-payment',
            orderId: order.id
          }
        },
        `deduct-inventory:${this.hashIdentifier(input.razorpayPaymentId)}`
      );
    } catch {
      await this.fastify.redis.del(captureKey);
      throw new AppError(ERROR_CODES.INTERNAL_ERROR, 'Unable to enqueue payment confirmation', 502);
    }

    recordCheckoutPath('/api/v1/payments/verify', 'accepted');
    return { message: 'Payment verification accepted; confirmation is processing' };
  }

  // ── New payment flow: no DB order until payment succeeds ──────────────────

  async prepareCheckout(userId: string, input: PrepareCheckoutInput, opts?: { clientIp?: string }) {
    if (!userId) {
      throw new AppError(ERROR_CODES.UNAUTHORISED, 'Authentication required before checkout', 401);
    }

    // Read the switch once, straight from Postgres. The answer is stored on the checkout
    // session, and confirm-prepaid uses that stored value rather than the live switch.
    const deliveryEnabled = await isDeliveryEnabled(this.fastify.prisma, this.fastify.log, {
      fresh: true
    });

    const address = input.addressId
      ? await this.fastify.prisma.address.findFirst({ where: { id: input.addressId, userId } })
      : null;
    if (input.addressId && !address) {
      throw new AppError(ERROR_CODES.NOT_FOUND, 'Address not found', 404);
    }

    const shippingAddress = address
      ? { fullName: address.fullName, phone: address.phone, line1: address.line1, line2: address.line2 ?? undefined, city: address.city, state: address.state, pincode: address.pincode }
      : input.shippingAddress;
    if (!shippingAddress) {
      throw new AppError(ERROR_CODES.VALIDATION_ERROR, 'Shipping address is required', 400);
    }

    const cartService = new CartService(this.fastify);
    const serviceability = await cartService.checkPincodeServiceability(shippingAddress.pincode, {
      deliveryEnabled,
      paymentMode: 'PREPAID'
    });
    if (!serviceability.serviceable) {
      throw new AppError(ERROR_CODES.PINCODE_NOT_SERVICEABLE, 'Delivery is unavailable for this pincode', 422);
    }

    const cart = await this.fastify.prisma.cart.findFirst({
      where: { userId },
      include: {
        coupon: true,
        reservations: true,
        items: {
          include: {
            variant: {
              include: {
                inventory: true,
                product: {
                  select: { categoryId: true, name: true, isActive: true, isLocalDeliveryOnly: true }
                }
              }
            }
          }
        }
      }
    });

    if (!cart || cart.items.length === 0) {
      throw new AppError(ERROR_CODES.VALIDATION_ERROR, 'Cart is empty', 400);
    }

    // Same guard as createOrder: a deactivated variant/product must never be checked out, even
    // when the cart line raced the deactivation-time purge.
    const inactiveCheckoutItem = cart.items.find(
      (item) => !item.variant.isActive || !item.variant.product.isActive
    );
    if (inactiveCheckoutItem) {
      throw new AppError(
        ERROR_CODES.VALIDATION_ERROR,
        `"${inactiveCheckoutItem.variant.product.name}" is no longer available. Remove it from your cart to continue.`,
        400
      );
    }

    const storeSettings = await this.fastify.prisma.storeSettings.findUnique({
      where: { singletonKey: 'default' },
      select: { minOrderValuePaise: true }
    });

    await this.rejectStaleCartPrices(findStaleCartPrices(cart.items));

    // Same availability rule as createOrder: stock held by OTHER carts' live reservations is
    // not available to this shopper. Raw inventory.quantity let two shoppers both pay for
    // the last unit, and the loser's paid order could never be fulfilled.
    const reservationDelegate = (
      this.fastify.prisma as unknown as { cartReservation?: Prisma.TransactionClient['cartReservation'] }
    ).cartReservation;
    for (const item of cart.items) {
      const reservedByOtherCarts = reservationDelegate
        ? await reservationDelegate.aggregate({
            where: {
              variantId: item.variantId,
              cartId: { not: cart.id },
              expiresAt: { gt: new Date() }
            },
            _sum: { quantity: true }
          })
        : { _sum: { quantity: 0 } };
      const available = Math.max(
        (item.variant.inventory?.quantity ?? 0) - (reservedByOtherCarts._sum.quantity ?? 0),
        0
      );
      if (available < item.quantity) {
        throw soldOutError(item.variant, available);
      }
    }

    const subtotal = cart.items.reduce((sum, item) => sum + item.priceSnapshot * item.quantity, 0);
    const minimumOrderValue = storeSettings?.minOrderValuePaise ?? 0;
    if (subtotal < minimumOrderValue) {
      throw new AppError(ERROR_CODES.VALIDATION_ERROR, belowMinimumOrderMessage(minimumOrderValue), 400);
    }

    const couponsEnabled = await isStorefrontCouponsEnabled(this.fastify.prisma);
    const effectiveCoupon = this.resolveCheckoutCoupon(cart.coupon, couponsEnabled, deliveryEnabled);
    if (effectiveCoupon) {
      await this.validateOrderCoupon(effectiveCoupon, subtotal, userId, cart.items, this.fastify.prisma).catch(
        (error: unknown) => {
          if (error instanceof AppError) {
            return this.rejectUnusableCartCoupon(userId, effectiveCoupon.id);
          }
          throw error;
        }
      );
    }
    const discountAmount = this.calculateOrderDiscount(subtotal, effectiveCoupon, cart.items);

    // Decide the fulfilment channel (LOCAL for a whitelisted pincode, else courier) — or throw
    // LOCAL_DELIVERY_ONLY_UNAVAILABLE when a local-delivery-only product cannot reach this
    // pincode. Always a single order.
    const { group } = await this.resolveFulfilmentGroups({
      db: this.fastify.prisma,
      cartService,
      cart,
      userId,
      destinationPincode: shippingAddress.pincode,
      paymentMode: 'PREPAID',
      subtotal,
      discountAmount,
      freeShippingCoupon: effectiveCoupon?.type === CouponType.FREE_SHIPPING,
      deliveryEnabled,
      ...(input.selectedShippingProvider !== undefined
        ? { selectedShippingProviderHint: input.selectedShippingProvider }
        : {}),
      ...(input.courierCompanyId !== undefined
        ? { courierCompanyIdHint: input.courierCompanyId }
        : {})
    });

    this.assertDeliveryChargeWasShown(input.shippingChargePaise, group.shippingCharge);
    const shippingCharge = group.shippingCharge;
    const total = group.total;
    await this.assertShippingChargeAsShown(cartService, input.shippingChargePaise, {
      userId,
      cartId: cart.id,
      pincode: shippingAddress.pincode,
      paymentMode: 'PREPAID',
      chargePaise: shippingCharge
    });
    this.assertPayableOnline(total);

    await this.checkoutRisk.assertInitiatePaymentAllowed({
      userId,
      orderId: `prepare-${userId}`,
      orderTotalPaise: total,
      ...(opts?.clientIp !== undefined ? { clientIp: opts.clientIp } : {})
    });

    // Hold the stock for as long as this session can be paid. The cart's own hold may have
    // lapsed while it sat idle, and then the last unit could sell while the customer pays.
    const now = new Date();
    await this.holdStockForCheckout(
      cart.id,
      cart.items.map((item) => ({
        variantId: item.variantId,
        needed: item.quantity,
        // A live hold above the cart quantity also covers an order awaiting its payment retry.
        quantity: Math.max(
          item.quantity,
          (cart.reservations ?? []).find((row) => row.variantId === item.variantId && row.expiresAt > now)
            ?.quantity ?? 0
        )
      }))
    );

    let razorpayOrder: { providerOrderId: string; amount: number; currency: string };
    try {
      razorpayOrder = await this.razorpayAdapter.createOrder({
        amount: total,
        currency: 'INR',
        receipt: `pre-${Date.now()}`,
        notes: { userId }
      });
    } catch (error) {
      this.fastify.log?.error({ err: error, userId }, 'Razorpay createOrder failed during prepare-checkout');
      throw new AppError(ERROR_CODES.INTERNAL_ERROR, 'Unable to initiate payment order', 502);
    }

    const sessionId = `checkout:session:${randomUUID()}`;
    const sessionData = {
      userId,
      cartId: cart.id,
      addressId: input.addressId ?? null,
      shippingAddress,
      notes: input.notes ?? null,
      subtotal,
      shippingCharge,
      discountAmount,
      total,
      couponId: effectiveCoupon?.id ?? null,
      razorpayOrderId: razorpayOrder.providerOrderId,
      selectedShippingProvider: group.selectedShippingProvider,
      courierCompanyId: group.courierCompanyId,
      deliveryEnabled,
      items: cart.items.map((item) => ({
        variantId: item.variantId,
        productName: item.variant.product.name,
        variantName: item.variant.name,
        sku: item.variant.sku,
        quantity: item.quantity,
        unitPrice: item.priceSnapshot,
        totalPrice: item.priceSnapshot * item.quantity,
        weightGrams: item.variant.weight ?? null
      }))
    };

    await this.fastify.redis.set(sessionId, JSON.stringify(sessionData), 'EX', 1800);

    await this.enqueueAnalyticsEvent(AnalyticsEventType.CHECKOUT_STARTED, `prepare:${userId}`, userId, { amount: total });

    recordCheckoutPath('/api/v1/payments/prepare-checkout', 'success');
    return {
      checkoutSessionId: sessionId,
      razorpayOrderId: razorpayOrder.providerOrderId,
      amount: razorpayOrder.amount,
      currency: razorpayOrder.currency,
      ...this.razorpayKey
    };
  }

  /** The order a Razorpay order was paid for, with what the customer's response needs. */
  private async findOrderOfRazorpayOrder(razorpayOrderId: string) {
    const payment = await this.fastify.prisma.payment.findFirst({
      where: { providerOrderId: razorpayOrderId },
      include: { order: { include: { items: true, payment: true, invoice: { select: { invoiceNumber: true, pdfUrl: true, issuedAt: true } }, shipment: { include: { events: { orderBy: { occurredAt: 'desc' } } } }, creditNotes: ORDER_CREDIT_NOTES, statusHistory: { orderBy: { createdAt: 'desc' } }, couponUsages: { include: { coupon: { select: { code: true } } } } } } }
    });
    return payment?.order ?? null;
  }

  async confirmPrepaid(userId: string, input: ConfirmPrepaidInput) {
    const sessionRaw = await this.fastify.redis.get(input.checkoutSessionId);
    if (!sessionRaw) {
      // The session is deleted once its order is stored, so a repeated confirmation ends here.
      // The signature proves which payment this is; only the customer's own order is returned.
      const confirmed = this.razorpayAdapter.verifyPaymentSignature({
        providerOrderId: input.razorpayOrderId,
        providerPaymentId: input.razorpayPaymentId,
        signature: input.razorpaySignature
      })
        ? await this.findOrderOfRazorpayOrder(input.razorpayOrderId)
        : null;
      if (confirmed?.userId === userId) {
        return this.serializeOrder(confirmed, { exposeProviderReferences: false, exposeInternalReferences: false });
      }
      throw new AppError(ERROR_CODES.NOT_FOUND, 'Checkout session expired or not found. Please restart checkout.', 404);
    }

    const session = JSON.parse(sessionRaw) as {
      userId: string;
      cartId: string;
      addressId: string | null;
      shippingAddress: { fullName: string; phone: string; line1: string; line2?: string; city: string; state: string; pincode: string };
      notes: string | null;
      subtotal: number;
      shippingCharge: number;
      discountAmount: number;
      total: number;
      couponId: string | null;
      razorpayOrderId: string;
      selectedShippingProvider?: string | null;
      courierCompanyId?: number | null;
      /** Absent on sessions prepared before this field existed; those had delivery. */
      deliveryEnabled?: boolean;
      items: Array<{ variantId: string; productName: string; variantName: string; sku: string; quantity: number; unitPrice: number; totalPrice: number; weightGrams?: number | null }>;
      // Vestigial: the short-lived split release wrote a `groups` array. Local delivery no
      // longer splits, so a session carrying more than one group is stale — reject it below
      // rather than silently create just the first order.
      groups?: unknown[];
    };

    // A stale multi-group session predates the no-split change. Its flat fields describe only
    // the first order, so confirming it would drop the rest — make the customer restart.
    if (Array.isArray(session.groups) && session.groups.length > 1) {
      await this.fastify.redis.del(input.checkoutSessionId);
      throw new AppError(
        ERROR_CODES.NOT_FOUND,
        'Checkout session is no longer valid. Please restart checkout.',
        404
      );
    }

    if (session.userId !== userId) {
      throw new AppError(ERROR_CODES.FORBIDDEN, 'Checkout session does not belong to this user', 403);
    }
    if (session.razorpayOrderId !== input.razorpayOrderId) {
      throw new AppError(ERROR_CODES.VALIDATION_ERROR, 'Razorpay order ID mismatch', 400);
    }

    const signatureValid = this.razorpayAdapter.verifyPaymentSignature({
      providerOrderId: input.razorpayOrderId,
      providerPaymentId: input.razorpayPaymentId,
      signature: input.razorpaySignature
    });
    if (!signatureValid) {
      throw new AppError(ERROR_CODES.PAYMENT_VERIFICATION_FAILED, 'Invalid payment signature', 401);
    }

    // Idempotency: if order already confirmed for this Razorpay order, return it.
    const existing = await this.findOrderOfRazorpayOrder(input.razorpayOrderId);
    if (existing) {
      // Any order already materialised for this Razorpay order (CONFIRMED, or auto-cancelled
      // and refunded) is THE result — never create a second order for one payment.
      return this.serializeOrder(existing, { exposeProviderReferences: false, exposeInternalReferences: false });
    }

    // Use a session-scoped lock rather than the payment-ID capture lock that the webhook
    // handler uses. This prevents a race condition where the Razorpay webhook fires
    // payment.captured and sets rzp:capture:<paymentId> BEFORE the frontend can call
    // confirmPrepaid — which used to cause a false CONFLICT 409.
    // It outlives any transaction, but lapses before an unfinished request may run again
    // (ABANDONED_REQUEST_AFTER_MS); an order committed by then is found by the read above.
    const captureKey = this.buildScopedKey('rzp:confirm-prepaid', input.checkoutSessionId);
    const captureLock = await this.fastify.redis.set(captureKey, '1', 'EX', 240, 'NX');
    if (captureLock !== 'OK') {
      throw requestInProgressError('Payment confirmation already in progress for this session');
    }

    // What the customer agreed to and paid for, even if the switch moved since.
    const deliveryEnabled = orderHasDelivery(session);
    let committed = false;
    try {
      const createdOrder = await this.fastify.prisma.$transaction(async (tx) => {
        const effectiveCoupon = session.couponId
          ? await tx.coupon.findUnique({ where: { id: session.couponId } })
          : null;

        // Random, unguessable customer-facing reference (see order-number.ts).
        const orderNumber = await generateUniqueOrderNumber(
          tx as unknown as Parameters<typeof generateUniqueOrderNumber>[0]
        );

        const order = await tx.order.create({
          data: {
            orderNumber,
            userId,
            status: OrderStatus.CONFIRMED,
            paymentMode: 'PREPAID',
            deliveryEnabled,
            ...(session.selectedShippingProvider
              ? ({ selectedShippingProvider: session.selectedShippingProvider } as Record<string, unknown>)
              : {}),
            ...(session.courierCompanyId != null
              ? ({ courierCompanyId: session.courierCompanyId } as Record<string, unknown>)
              : {}),
            shippingAddress: {
              fullName: session.shippingAddress.fullName,
              phone: session.shippingAddress.phone,
              line1: session.shippingAddress.line1,
              ...(session.shippingAddress.line2 ? { line2: session.shippingAddress.line2 } : {}),
              city: session.shippingAddress.city,
              state: session.shippingAddress.state,
              pincode: session.shippingAddress.pincode
            },
            subtotal: session.subtotal,
            shippingCharge: session.shippingCharge,
            ...(deliveryEnabled
              ? ({ shippingChargeQuotedPaise: session.shippingCharge } as Record<string, unknown>)
              : {}),
            discountAmount: session.discountAmount,
            total: session.total,
            ...(session.notes ? { notes: session.notes } : {}),
            ...(effectiveCoupon ? { coupons: { connect: { id: effectiveCoupon.id } } } : {})
          }
        });

        await tx.payment.create({
          data: {
            orderId: order.id,
            provider: PaymentProvider.RAZORPAY,
            providerOrderId: input.razorpayOrderId,
            providerPaymentId: input.razorpayPaymentId,
            amount: session.total,
            currency: 'INR',
            status: PaymentStatus.CAPTURED,
            capturedAt: new Date()
          }
        });

        for (const item of session.items) {
          await tx.orderItem.create({
            data: {
              orderId: order.id,
              variantId: item.variantId,
              productName: item.productName,
              variantName: item.variantName,
              sku: item.sku,
              quantity: item.quantity,
              unitPrice: item.unitPrice,
              totalPrice: item.totalPrice,
              // Sessions created before this field existed replay with null — the
              // invoice then falls back to a plain unit count for those lines.
              weightGrams: item.weightGrams ?? null
            }
          });
        }

        await tx.orderStatusHistory.create({
          data: {
            orderId: order.id,
            fromStatus: null,
            toStatus: OrderStatus.CONFIRMED,
            triggeredBy: 'SYSTEM',
            note: 'Order confirmed after successful payment'
          }
        });

        // Take only what was paid for out of the cart: anything added while the payment window
        // was open is not part of this order and must still be there afterwards.
        for (const item of session.items) {
          const cartLine = { cartId: session.cartId, variantId: item.variantId };
          await tx.cartItem.deleteMany({ where: { ...cartLine, quantity: { lte: item.quantity } } });
          await tx.cartItem.updateMany({
            where: { ...cartLine, quantity: { gt: item.quantity } },
            data: { quantity: { decrement: item.quantity } }
          });
        }
        if (session.couponId) {
          await tx.cart.updateMany({
            where: { id: session.cartId, couponId: session.couponId },
            data: { couponId: null }
          });
        }

        // The money is already captured: from here on NOTHING may throw for a business
        // reason, or the rollback strands the payment with no order. A coupon whose last
        // slot (or this customer's per-user allowance) was used since prepare-checkout is
        // reported, and the order is cancelled + fully refunded instead.
        const couponOutcome = effectiveCoupon
          ? await finalizeCouponUsageForOrder(
              tx,
              {
                orderId: order.id,
                userId,
                discountAmount: session.discountAmount,
                coupons: [{ id: effectiveCoupon.id, usesCount: effectiveCoupon.usesCount }]
              },
              { onLimitExceeded: 'report' }
            )
          : { limitExceeded: false };

        if (couponOutcome.limitExceeded) {
          await tx.order.update({ where: { id: order.id }, data: { status: OrderStatus.CANCELLED } });
          await releaseReservationsForOrder(tx, order.id);
          await tx.orderStatusHistory.create({
            data: {
              orderId: order.id,
              fromStatus: OrderStatus.CONFIRMED,
              toStatus: OrderStatus.CANCELLED,
              triggeredBy: 'SYSTEM',
              note: 'Auto-cancelled: the coupon usage limit was reached before payment completed. Full refund issued.'
            }
          });
          await tx.outboxMessage.create({
            data: {
              queueName: 'refunds',
              jobName: 'initiate-razorpay-refund',
              payload: {
                orderId: order.id,
                reason: 'Auto-refund: coupon usage limit reached before payment completed',
                initiatedBy: 'SYSTEM',
                sourceStatus: OrderStatus.CANCELLED
              } as Prisma.InputJsonValue,
              jobId: `auto-refund-coupon-limit-${order.id}`
            }
          });
        } else {
          // Side effects (inventory deduction, email, invoice) are enqueued in the SAME
          // transaction as the order: a separate insert after commit could fail and leave a
          // paid CONFIRMED order that no job would ever process.
          await tx.outboxMessage.create({
            data: {
              queueName: 'orderProcessing',
              jobName: 'process-order-update',
              payload: {
                orderId: order.id,
                toStatus: OrderStatus.CONFIRMED,
                triggeredBy: 'PREPAID_CONFIRMED',
                note: 'Payment confirmed',
                providerOrderId: input.razorpayOrderId,
                providerPaymentId: input.razorpayPaymentId
              } as Prisma.InputJsonValue,
              // Own id, not the webhook producer's `process-order-update-confirmed-<id>`:
              // BullMQ drops the second job of a shared id, and a dropped PREPAID_CONFIRMED
              // means a paid order with no stock deduction, invoice or message.
              jobId: `process-order-update-prepaid-confirmed-${order.id}`
            }
          });
        }

        return tx.order.findUniqueOrThrow({
          where: { id: order.id },
          include: {
            items: true,
            payment: true,
            invoice: { select: { invoiceNumber: true, pdfUrl: true, issuedAt: true } },
            shipment: { include: { events: { orderBy: { occurredAt: 'desc' } } } },
            creditNotes: ORDER_CREDIT_NOTES, statusHistory: { orderBy: { createdAt: 'desc' } },
            couponUsages: { include: { coupon: { select: { code: true } } } }
          }
        });
      }, STOCK_LOCK_TRANSACTION);

      committed = true;

      // Delete the checkout session only after the order (and its outbox job) committed.
      // Best-effort: the order exists now, and a replay hits the idempotency check above.
      try {
        await this.fastify.redis.del(input.checkoutSessionId);
      } catch (error) {
        this.fastify.log?.warn({ err: error, orderId: createdOrder.id }, 'Failed to delete confirmed checkout session');
      }

      await this.enqueueAnalyticsEvent(AnalyticsEventType.PAYMENT_INITIATED, `order:${createdOrder.id}`, userId, {
        orderId: createdOrder.id,
        provider: PaymentProvider.RAZORPAY,
        amount: session.total
      });

      if (createdOrder.status === OrderStatus.CANCELLED) {
        try {
          const customer = await this.fastify.prisma.user.findUnique({
            where: { id: userId },
            select: { email: true, phone: true }
          });
          await this.enqueueOrderCancelledNotifications(createdOrder.id, customer?.email ?? null, customer?.phone ?? null);
        } catch (error) {
          this.fastify.log?.warn({ err: error, orderId: createdOrder.id }, 'Failed to notify coupon-limit auto-cancel');
        }
      }

      recordCheckoutPath('/api/v1/payments/confirm-prepaid', 'success');
      return this.serializeOrder(createdOrder, { exposeProviderReferences: false, exposeInternalReferences: false });
    } catch (err) {
      // Once the order exists the lock must stay: releasing it would let a second
      // confirmation that already passed the "existing order" read create another order.
      if (!committed) {
        await this.fastify.redis.del(captureKey);
      }
      throw err;
    }
  }

  async processPaymentWebhook(
    signature: string | undefined,
    payload: Buffer | string,
    eventIdHeader?: string,
    traceContext?: { correlationId?: string; traceId?: string }
  ) {
    const runtimeConfig = await this.resolveRuntimeConfig([
      'RAZORPAY_WEBHOOK_SECRET_OLD',
      'RAZORPAY_WEBHOOK_MAX_SKEW_SECONDS'
    ]);
    const startedAt = Date.now();
    const webhookRawBytes = typeof payload === 'string' ? Buffer.from(payload) : payload;
    if (!signature) {
      recordWebhookEvent({
        provider: 'razorpay',
        event: 'unknown',
        result: 'rejected',
        durationMs: Date.now() - startedAt
      });
      throw new AppError(ERROR_CODES.PAYMENT_VERIFICATION_FAILED, 'Invalid webhook signature', 401);
    }
    const previousWebhookSecret = runtimeConfig.RAZORPAY_WEBHOOK_SECRET_OLD?.trim();
    const signatureValid = this.razorpayAdapter.verifyWebhookSignature({
      payload: webhookRawBytes,
      signature,
      ...(previousWebhookSecret ? { previousSecret: previousWebhookSecret } : {})
    });
    if (!signatureValid) {
      recordWebhookEvent({
        provider: 'razorpay',
        event: 'unknown',
        result: 'rejected',
        durationMs: Date.now() - startedAt
      });
      throw new AppError(ERROR_CODES.PAYMENT_VERIFICATION_FAILED, 'Invalid webhook signature', 401);
    }

    let parsed: {
      event?: string;
      created_at?: number;
      payload?: {
        payment?: {
          entity?: {
            id?: string;
            order_id?: string;
            amount?: number;
            currency?: string;
            fee?: number | null;
            method?: string | null;
            amount_refunded?: number | null;
          };
        };
        refund?: {
          entity?: {
            id?: string;
            amount?: number;
            notes?: unknown;
            receipt?: unknown;
          };
        };
      };
    };
    try {
      parsed = JSON.parse(webhookRawBytes.toString('utf8')) as typeof parsed;
    } catch {
      throw new AppError(ERROR_CODES.VALIDATION_ERROR, 'Invalid payment webhook payload', 400);
    }

    // Razorpay repeats a failed delivery for up to 24 hours with the original `created_at`, so an
    // old event is accepted; only one dated ahead of our clock is refused.
    let deliveredLate = false;
    if (typeof parsed.created_at === 'number') {
      const maxSkewSeconds = Number(runtimeConfig.RAZORPAY_WEBHOOK_MAX_SKEW_SECONDS ?? 300);
      const ageSeconds = Math.floor(Date.now() / 1000) - parsed.created_at;
      deliveredLate = ageSeconds > maxSkewSeconds;
      if (-ageSeconds > maxSkewSeconds) {
        recordWebhookEvent({
          provider: 'razorpay',
          event: parsed.event ?? 'unknown',
          result: 'rejected',
          durationMs: Date.now() - startedAt
        });
        throw new AppError(
          ERROR_CODES.PAYMENT_VERIFICATION_FAILED,
          'Webhook event timestamp outside allowed window',
          401
        );
      }
    }

    const providerPaymentId = parsed.payload?.payment?.entity?.id;
    const providerOrderId = parsed.payload?.payment?.entity?.order_id;
    if (!providerPaymentId || !providerOrderId) {
      recordWebhookEvent({
        provider: 'razorpay',
        event: parsed.event ?? 'unknown',
        result: 'accepted',
        durationMs: Date.now() - startedAt
      });
      return { received: true };
    }

    const eventName = parsed.event ?? 'unknown';
    const normalizedEvent = eventName.trim().toLowerCase();
    // refund.* events carry the refund entity. A payment can see several refund
    // events (partial refunds, a failed refund then a retried one), so their
    // dedupe identity is event + refund id, not event + payment id.
    const refundEntity = normalizedEvent.startsWith('refund.') ? parsed.payload?.refund?.entity : undefined;
    const providerRefundId = typeof refundEntity?.id === 'string' && refundEntity.id.length > 0 ? refundEntity.id : null;
    const refundAmountPaise =
      typeof refundEntity?.amount === 'number' && Number.isInteger(refundEntity.amount) && refundEntity.amount > 0
        ? refundEntity.amount
        : null;
    // Lets the credit note credit the goods that came back. Absent for any other refund.
    const returnRequestId = readReturnRequestIdFromRefundNotes(refundEntity?.notes);
    // Set on every refund this platform sends (buildRefundReceipt in the refunds worker), so the
    // worker can tell them from refunds made in the Razorpay Dashboard.
    const refundNotes = refundEntity?.notes as { refundAttemptId?: unknown } | null | undefined;
    const refundAttemptId = [refundEntity?.receipt, refundNotes?.refundAttemptId].find(
      (value): value is string => typeof value === 'string' && value.startsWith('rf_')
    );
    // What Razorpay says it captured (paise), compared with the order by the worker.
    // https://razorpay.com/docs/webhooks/payloads/payments/
    const paymentEntity = parsed.payload?.payment?.entity;
    const capturedMoney =
      normalizedEvent === 'payment.captured' && Number.isInteger(paymentEntity?.amount)
        ? {
            capturedAmountPaise: paymentEntity?.amount,
            ...(typeof paymentEntity?.currency === 'string' ? { capturedCurrency: paymentEntity.currency } : {}),
            ...(typeof paymentEntity?.fee === 'number' ? { capturedFeePaise: paymentEntity.fee } : {})
          }
        : {};
    // How the customer paid (upi, card, netbanking, ...), stored on the payment by the worker.
    const paymentMethod =
      normalizedEvent === 'payment.captured' && typeof paymentEntity?.method === 'string' && paymentEntity.method
        ? paymentEntity.method
        : null;
    // `amount_refunded` is the payment's running total. The worker closes a duplicate or
    // orphan capture issue only once all of that payment went back.
    // https://razorpay.com/docs/webhooks/payloads/refunds/
    const paymentFullyRefunded =
      normalizedEvent === 'refund.processed' &&
      typeof paymentEntity?.amount === 'number' &&
      typeof paymentEntity.amount_refunded === 'number' &&
      paymentEntity.amount > 0 &&
      paymentEntity.amount_refunded >= paymentEntity.amount;
    const markerEvent = providerRefundId ? `${normalizedEvent}#${providerRefundId}` : normalizedEvent;
    const normalizedEventId = eventIdHeader?.trim();
    const inboxEventKey = normalizedEventId ?? `${markerEvent}:${providerPaymentId}`;
    const payloadHash = createHash('sha256').update(webhookRawBytes).digest('hex');
    // The Redis markers below last 24 hours, so a late event is compared with the permanent
    // inbox: the same body recorded under another key is the same event.
    if (deliveredLate && (await this.isRecordedUnderAnotherKey('razorpay', inboxEventKey, payloadHash))) {
      recordWebhookEvent({
        provider: 'razorpay',
        event: eventName,
        result: 'duplicate',
        durationMs: Date.now() - startedAt
      });
      return { received: true };
    }
    let eventIdKey: string | null = null;
    if (normalizedEventId) {
      eventIdKey = this.buildScopedKey('rzp:webhook:event', normalizedEventId);
      const eventLock = await this.fastify.redis.set(eventIdKey, '1', 'EX', 86400, 'NX');
      if (eventLock !== 'OK') {
        recordWebhookEvent({
          provider: 'razorpay',
          event: eventName,
          result: 'duplicate',
          durationMs: Date.now() - startedAt
        });
        return { received: true };
      }
    }

    const idempotencyKey = this.buildScopedKey('rzp:webhook', providerPaymentId);
    const paymentJobName =
      eventName === 'payment.captured' ? 'deduct-inventory' : 'payment-webhook';
    // The outbox message this delivery will write. It is stored on the inbox row
    // at claim time so the stuck-PROCESSING sweep can re-drive it after a crash;
    // the jobId is deterministic per event (same identity as the Redis marker) so
    // a re-drive never writes a second outbox row for an event that made it.
    const paymentOutboxJobId =
      paymentJobName === 'deduct-inventory'
        ? `deduct-inventory:${this.hashIdentifier(providerPaymentId)}`
        : `payment-webhook:${this.hashIdentifier(`${markerEvent}:${providerPaymentId}`)}`;
    const paymentRedriveSpec = buildWebhookInboxRedriveSpec(
      'orderProcessing',
      paymentJobName,
      {
        event: eventName,
        providerOrderId,
        providerPaymentId,
        ...(providerRefundId ? { providerRefundId } : {}),
        ...(refundAmountPaise !== null ? { refundAmountPaise } : {}),
        ...(returnRequestId ? { returnRequestId } : {}),
        ...(refundAttemptId ? { refundAttemptId } : {}),
        ...(paymentFullyRefunded ? { paymentFullyRefunded } : {}),
        ...capturedMoney,
        ...(paymentMethod ? { method: paymentMethod } : {}),
        payloadMetadata: {
          source: 'razorpay-webhook',
          payloadHash,
          eventId: normalizedEventId ?? null,
          correlationId: traceContext?.correlationId ?? null,
          traceId: traceContext?.traceId ?? null
        }
      },
      paymentOutboxJobId
    );
    // Rollback state for the failure handler below (be-rel-05).
    let inboxClaimed = false;
    let existingMarker: string | null = null;
    let createdMarker = false;
    let markerTouched = false;
    let markerBefore: string | null = null;
    let captureKeySet = false;
    try {
      const inboxState = await this.claimWebhookInboxEvent(
        'razorpay',
        inboxEventKey,
        payloadHash,
        eventName,
        paymentRedriveSpec
      );
      inboxClaimed = inboxState === 'claimed';
      if (inboxState !== 'claimed') {
        recordWebhookEvent({
          provider: 'razorpay',
          event: eventName,
          result: 'duplicate',
          durationMs: Date.now() - startedAt
        });
        return { received: true };
      }

      existingMarker = await this.fastify.redis.get(idempotencyKey);
      const processedEvents = new Set(
        (existingMarker ?? '')
          .split(',')
          .map((entry) => entry.trim())
          .filter((entry) => entry.length > 0)
      );
      if (processedEvents.has(markerEvent)) {
        await this.markWebhookInboxEvent('razorpay', inboxEventKey, 'PROCESSED');
        recordWebhookEvent({
          provider: 'razorpay',
          event: eventName,
          result: 'duplicate',
          durationMs: Date.now() - startedAt
        });
        return { received: true };
      }
      const nextMarker = [...processedEvents, markerEvent].join(',');
      if (!existingMarker) {
        const lock = await this.fastify.redis.set(idempotencyKey, nextMarker, 'EX', 86400, 'NX');
        if (lock !== 'OK') {
          const concurrentMarker = await this.fastify.redis.get(idempotencyKey);
          const concurrentEvents = new Set(
            (concurrentMarker ?? '')
              .split(',')
              .map((entry) => entry.trim())
              .filter((entry) => entry.length > 0)
          );
          if (concurrentEvents.has(markerEvent)) {
            await this.markWebhookInboxEvent('razorpay', inboxEventKey, 'PROCESSED');
            recordWebhookEvent({
              provider: 'razorpay',
              event: eventName,
              result: 'duplicate',
              durationMs: Date.now() - startedAt
            });
            return { received: true };
          }
          concurrentEvents.add(markerEvent);
          await this.fastify.redis.set(idempotencyKey, [...concurrentEvents].join(','), 'EX', 86400);
          markerBefore = concurrentMarker;
          markerTouched = true;
        } else {
          createdMarker = true;
          markerTouched = true;
        }
      } else {
        await this.fastify.redis.set(idempotencyKey, nextMarker, 'EX', 86400);
        markerBefore = existingMarker;
        markerTouched = true;
      }

      if (paymentJobName === 'deduct-inventory') {
        const captureKey = this.buildScopedKey('rzp:capture', providerPaymentId);
        const captureLock = await this.fastify.redis.set(captureKey, '1', 'EX', 86400, 'NX');
        captureKeySet = captureLock === 'OK';
        if (captureLock !== 'OK') {
          if (eventIdKey) {
            await this.fastify.redis.del(eventIdKey);
          }
          if (createdMarker) {
            await this.fastify.redis.del(idempotencyKey);
          } else if (existingMarker) {
            await this.fastify.redis.set(idempotencyKey, existingMarker, 'EX', 86400);
          }
          await this.markWebhookInboxEvent('razorpay', inboxEventKey, 'PROCESSED');
          recordWebhookEvent({
            provider: 'razorpay',
            event: eventName,
            result: 'duplicate',
            durationMs: Date.now() - startedAt
          });
          return { received: true };
        }
      }
    } catch (error) {
      // be-rel-05: the 24h event-id lock above was taken BEFORE the inbox claim and
      // marker writes. If any of them throws (Postgres blip, pool exhaustion, Redis
      // error) the route returns 5xx and Razorpay retries — but a retained lock
      // would ack every retry as a duplicate and silently lose the event. Undo
      // everything this delivery reserved so the retry can be processed.
      await this.releaseRazorpayWebhookReservation({
        eventIdKey,
        idempotencyKey,
        markerTouched,
        markerBefore,
        captureKey: captureKeySet ? this.buildScopedKey('rzp:capture', providerPaymentId) : null,
        inboxEventKey: inboxClaimed ? inboxEventKey : null,
        lastError: error instanceof Error ? error.message : 'Payment webhook processing failed'
      });
      throw error;
    }
    try {
      await this.enqueueOutboxMessage(
        paymentRedriveSpec.queueName,
        paymentRedriveSpec.jobName,
        paymentRedriveSpec.payload,
        paymentOutboxJobId
      );
    } catch (error) {
      await this.releaseRazorpayWebhookReservation({
        eventIdKey,
        idempotencyKey,
        markerTouched,
        markerBefore,
        captureKey: captureKeySet ? this.buildScopedKey('rzp:capture', providerPaymentId) : null,
        inboxEventKey,
        lastError: 'Unable to enqueue payment webhook processing'
      });
      this.fastify.log?.error(
        { eventName, queue: 'orderProcessing' },
        'Unable to enqueue payment webhook processing'
      );
      await sendTechnicalFailureAlert({
        prisma: this.fastify.prisma,
        template: eventName,
        channel: 'UNKNOWN',
        recipient: providerPaymentId,
        errorMessage:
          error instanceof Error ? error.message : 'Unable to enqueue payment webhook processing',
        failureStage: 'WEBHOOK_PROCESSING',
        domain: 'payments',
        component: 'razorpay-webhook-enqueue',
        queueName: 'orderProcessing',
        jobName: paymentJobName
      });
      recordWebhookEvent({
        provider: 'razorpay',
        event: eventName,
        result: 'enqueue_failed',
        durationMs: Date.now() - startedAt
      });
      // Not answered with 200: Razorpay sends the event again only after an error.
      throw error;
    }

    // be-rel-05: the outbox row is durable now — move the inbox row out of
    // PROCESSING so it is not mistaken for an in-flight / crashed claim. Best
    // effort: the event is already safely enqueued, so never fail the ack here.
    if (inboxClaimed) {
      try {
        await this.markWebhookInboxEvent('razorpay', inboxEventKey, 'ENQUEUED');
      } catch (markError) {
        this.fastify.log?.warn(
          { eventName, err: markError instanceof Error ? markError.message : String(markError) },
          'Unable to mark payment webhook inbox event ENQUEUED'
        );
      }
    }

    recordWebhookEvent({
      provider: 'razorpay',
      event: eventName,
      result: 'accepted',
      durationMs: Date.now() - startedAt
    });
    return { received: true };
  }

  /**
   * Best-effort rollback of everything a Razorpay webhook delivery reserved
   * before it failed, so the provider's retry is processed instead of being
   * acknowledged as a duplicate. Never throws — the original error is rethrown
   * by the caller.
   */
  private async releaseRazorpayWebhookReservation(input: {
    eventIdKey: string | null;
    idempotencyKey: string;
    markerTouched: boolean;
    /** Marker value before this delivery wrote it; null means the key did not exist. */
    markerBefore: string | null;
    captureKey: string | null;
    inboxEventKey: string | null;
    lastError: string;
  }): Promise<void> {
    const steps: Array<() => Promise<unknown>> = [];
    if (input.eventIdKey) {
      const { eventIdKey } = input;
      steps.push(() => this.fastify.redis.del(eventIdKey));
    }
    if (input.markerTouched) {
      const previous = input.markerBefore;
      steps.push(() =>
        previous === null
          ? this.fastify.redis.del(input.idempotencyKey)
          : this.fastify.redis.set(input.idempotencyKey, previous, 'EX', 86400)
      );
    }
    if (input.captureKey) {
      const { captureKey } = input;
      steps.push(() => this.fastify.redis.del(captureKey));
    }
    if (input.inboxEventKey) {
      const { inboxEventKey } = input;
      steps.push(() => this.markWebhookInboxEvent('razorpay', inboxEventKey, 'FAILED', input.lastError.slice(0, 500)));
    }
    const results = await Promise.allSettled(steps.map((step) => step()));
    const failures = results.filter((result) => result.status === 'rejected');
    if (failures.length > 0) {
      this.fastify.log?.error(
        { failures: failures.length },
        'Unable to fully release Razorpay webhook reservation after a processing failure'
      );
    }
  }

  /**
   * The scans of the parcel the order has now. When the courier cancelled a parcel and the
   * merchant shipped the order again, the scans of both hang on the same shipment row. Every scan
   * of the old one is older than the last timeline row before the new booking.
   */
  private scansOfCurrentParcel<Scan extends { occurredAt: Date }>(
    scans: Scan[],
    statusHistory: ReadonlyArray<{ note: string | null; createdAt: Date }>,
    currentAwb: string | null
  ): Scan[] {
    const timeline = [...statusHistory].sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime());
    let oldParcelCancelled = -1;
    timeline.forEach((entry, index) => {
      const awb = /\(AWB ([^)]+)\)/.exec(entry.note ?? '')?.[1];
      if (awb !== undefined && awb !== currentAwb && isCourierCancellationLeftToMerchant([entry], awb)) {
        oldParcelCancelled = index;
      }
    });
    if (oldParcelCancelled === -1) {
      return scans;
    }
    const booked = timeline.findIndex(
      ({ note }, index) =>
        index > oldParcelCancelled && /^(Shipment booked by admin via |AWB .+ attached manually)/.test(note ?? '')
    );
    const lastOfOldParcel = timeline[booked === -1 ? oldParcelCancelled : booked - 1]!.createdAt;
    return scans.filter((scan) => scan.occurredAt > lastOfOldParcel);
  }

  async getShippingTracking(userId: string, awb: string) {
    const shipment = await this.fastify.prisma.shipment.findFirst({
      where: {
        awbNumber: awb,
        order: { userId }
      },
      include: {
        events: {
          orderBy: { occurredAt: 'desc' }
        },
        order: { select: { statusHistory: { select: { note: true, createdAt: true } } } }
      }
    });

    if (!shipment) {
      throw new AppError(ERROR_CODES.NOT_FOUND, 'Shipment not found', 404);
    }

    return this.scansOfCurrentParcel(shipment.events, shipment.order.statusHistory, shipment.awbNumber).map((event) => ({
      id: event.id,
      status: event.status,
      location: event.location,
      description: event.description,
      occurredAt: event.occurredAt.toISOString()
    }));
  }

  async processShippingWebhook(
    authHeader: string | undefined,
    payload: Buffer | string,
    traceContext?: { correlationId?: string; traceId?: string }
  ) {
    const runtimeConfig = await this.resolveRuntimeConfig([
      'SHIPPING_PROVIDER',
      'DELHIVERY_API_KEY',
      'DELHIVERY_WEBHOOK_TOKEN',
      'SHIPROCKET_EMAIL',
      'SHIPROCKET_PASSWORD',
      'SHIPROCKET_WEBHOOK_TOKEN',
      'DELHIVERY_WEBHOOK_MAX_SKEW_SECONDS'
    ]);
    // Frontend integration contract:
    // - Browser clients MUST NOT call this webhook route directly.
    // - Delhivery Push API: the merchant creates their own secret and tells Delhivery (via their
    //   account manager) to echo it back as `Authorization: Token <DELHIVERY_WEBHOOK_TOKEN>`.
    // - Shiprocket expects `x-api-key: <SHIPROCKET_WEBHOOK_TOKEN>` (per official Shiprocket docs).
    //   `Authorization: Bearer <SHIPROCKET_WEBHOOK_TOKEN>` is also accepted for compatibility.
    //
    // SECURITY — fail closed. Neither provider token is optional. A shipping webhook that cannot be
    // authenticated against a *configured* provider secret is rejected with 401 and changes no
    // order, shipment or payment state. There is no accept-all path:
    //   * the IP allowlist is NOT a compensating control — an empty allowlist means "allowlist
    //     disabled", not "deny", so with no token and no allowlist the endpoint was fully open;
    //   * an unauthenticated DELIVERED callback carrying a guessable AWB used to mark a COD order
    //     delivered and its payment CAPTURED, i.e. record money nobody collected.
    // The provider is bound to the secret that actually matched, never to the shape of an
    // attacker-supplied header, so a caller cannot steer validation onto an unconfigured provider.
    // `noop` simulation acceptance is confined to non-production-like runtimes.
    const startedAt = Date.now();
    const env = (runtimeConfig.NODE_ENV ?? process.env.NODE_ENV ?? 'development').toLowerCase();
    const productionLike = isProductionLikeEnv(env);

    // Provider credentials decide which providers may legitimately call us.
    // When runtimeConfig is empty (test harness), fall back to process.env.
    const readShippingConfig = (key: string): string =>
      (runtimeConfig[key] ?? process.env[key] ?? '').trim();

    const hasDelhivery = Boolean(readShippingConfig('DELHIVERY_API_KEY'));
    const hasShiprocket =
      Boolean(readShippingConfig('SHIPROCKET_EMAIL')) && Boolean(readShippingConfig('SHIPROCKET_PASSWORD'));

    let delhiveryWebhookSecret = readShippingConfig('DELHIVERY_WEBHOOK_TOKEN');
    if (!delhiveryWebhookSecret && env === 'test') {
      // Test-only: the e2e harness configures DELHIVERY_API_KEY alone and signs with it.
      delhiveryWebhookSecret = readShippingConfig('DELHIVERY_API_KEY');
    }
    const shiprocketWebhookSecret = readShippingConfig('SHIPROCKET_WEBHOOK_TOKEN');

    // Every configured provider secret is a candidate; the request is authenticated if it matches
    // one of them (constant-time). No early break: the same number of comparisons runs either way.
    type ShippingWebhookCandidate = {
      provider: 'delhivery' | 'shiprocket';
      acceptedHeaders: readonly string[];
    };
    const candidates: ShippingWebhookCandidate[] = [];
    if (hasDelhivery && delhiveryWebhookSecret) {
      candidates.push({ provider: 'delhivery', acceptedHeaders: [`Token ${delhiveryWebhookSecret}`] });
    }
    if (hasShiprocket && shiprocketWebhookSecret) {
      candidates.push({
        provider: 'shiprocket',
        acceptedHeaders: [shiprocketWebhookSecret, `Bearer ${shiprocketWebhookSecret}`]
      });
    }

    let matchedProvider: 'delhivery' | 'shiprocket' | 'noop' | null = null;
    for (const candidate of candidates) {
      for (const acceptedHeader of candidate.acceptedHeaders) {
        const matches = this.secureTokenMatch(authHeader, acceptedHeader);
        if (matches && matchedProvider === null) {
          matchedProvider = candidate.provider;
        }
      }
    }

    // Local simulation only: with no provider credentials at all and a non-production-like runtime,
    // any non-empty token stands in for a courier. Unreachable in production-like profiles.
    const noopSimulationAllowed = !hasDelhivery && !hasShiprocket && !productionLike;
    if (
      matchedProvider === null &&
      noopSimulationAllowed &&
      typeof authHeader === 'string' &&
      authHeader.trim().length > 0
    ) {
      matchedProvider = 'noop';
    }

    if (matchedProvider === null) {
      const missingConfigKeys = [
        hasDelhivery && !delhiveryWebhookSecret ? 'DELHIVERY_WEBHOOK_TOKEN' : null,
        hasShiprocket && !shiprocketWebhookSecret ? 'SHIPROCKET_WEBHOOK_TOKEN' : null,
        !hasDelhivery && !hasShiprocket
          ? 'DELHIVERY_API_KEY (or SHIPROCKET_EMAIL + SHIPROCKET_PASSWORD)'
          : null
      ].filter((key): key is string => key !== null);

      recordWebhookEvent({
        provider: 'shipping',
        event: 'unknown',
        result: 'rejected',
        durationMs: Date.now() - startedAt
      });

      if (missingConfigKeys.length > 0) {
        // Alert-raising: the backend emails active Ops/Admin users on log.error. This is the only
        // signal an operator gets that courier callbacks are being dropped wholesale.
        this.fastify.log?.error(
          {
            provider: 'shipping',
            missingConfigKeys,
            remediation:
              'Set the provider webhook token via Ops config (POST /api/v1/ops/config/save) and restart API + workers. Until then every courier callback is rejected and shipment statuses will not advance.'
          },
          'Shipping webhook rejected: no provider webhook secret is configured, so no courier callback can be authenticated'
        );
      } else {
        this.fastify.log?.warn(
          { provider: 'shipping' },
          'Shipping webhook rejected: auth header matched no configured provider secret'
        );
      }

      throw new AppError(ERROR_CODES.UNAUTHORISED, 'Invalid shipping webhook token', 401);
    }

    const activeProvider = matchedProvider;
    const isShiprocket = activeProvider === 'shiprocket';
    const isNoopShipping = activeProvider === 'noop';

    const webhookRawBytes = typeof payload === 'string' ? Buffer.from(payload) : payload;
    let parsedRaw: unknown;
    try {
      parsedRaw = JSON.parse(webhookRawBytes.toString('utf8'));
    } catch {
      throw new AppError(ERROR_CODES.VALIDATION_ERROR, 'Invalid shipping webhook payload', 400);
    }

    const normalized = normalizeShippingWebhookPayload(parsedRaw);
    if (!normalized) {
      recordWebhookEvent({
        provider: 'shipping',
        event: 'unknown',
        result: 'accepted',
        durationMs: Date.now() - startedAt
      });
      return { received: true };
    }

    const parsed = normalized;

    if (!isShiprocket && !isNoopShipping) {
      const strictOccurredAt = readStrictDelhiveryOccurredAt(parsedRaw);
      if (strictOccurredAt && !parsed.occurredAt) {
        recordWebhookEvent({
          provider: 'shipping',
          event: parsed.status,
          result: 'rejected',
          durationMs: Date.now() - startedAt
        });
        throw new AppError(
          ERROR_CODES.VALIDATION_ERROR,
          'Invalid occurredAt timestamp in shipping webhook payload',
          400
        );
      }
    }

    this.assertShippingWebhookOccurrenceSkew(
      parsed.occurredAt,
      startedAt,
      parsed.status,
      runtimeConfig,
      isShiprocket ? 'shiprocket' : isNoopShipping ? 'noop' : 'delhivery'
    );

    const shippingProviderKey = isShiprocket ? 'shiprocket' : 'delhivery';
    const webhookIdentity = parsed.awb || parsed.shiprocketShipmentId || 'unknown';
    const idempotencyRef = `${webhookIdentity}:${parsed.status}:${parsed.occurredAt ?? 'na'}`;
    const idempotencyKey = this.buildScopedKey(`${shippingProviderKey}:webhook`, idempotencyRef);
    const lock = await this.fastify.redis.set(idempotencyKey, '1', 'EX', 86400, 'NX');
    if (lock !== 'OK') {
      recordWebhookEvent({
        provider: 'shipping',
        event: parsed.status,
        result: 'duplicate',
        durationMs: Date.now() - startedAt
      });
      return { received: true };
    }

    const inboxEventKey = `${webhookIdentity}:${parsed.status}:${parsed.occurredAt ?? 'na'}`;
    const payloadHash = createHash('sha256').update(webhookRawBytes).digest('hex');
    const inboxProviderKey: 'razorpay' | 'delhivery' | 'shiprocket' = isShiprocket
      ? 'shiprocket'
      : 'delhivery';
    const shippingOutboxJobId = `update-shipment-status:${webhookIdentity}:${parsed.status}:${parsed.occurredAt ?? 'na'}`;
    const shippingRedriveSpec = buildWebhookInboxRedriveSpec(
      'shipping',
      'update-shipment-status',
      {
        awb: parsed.awb,
        status: parsed.status,
        description: parsed.description,
        location: parsed.location ?? null,
        occurredAt: parsed.occurredAt ?? null,
        ...(parsed.shiprocketShipmentId ? { shiprocketShipmentId: parsed.shiprocketShipmentId } : {}),
        payloadMetadata: {
          source: `${shippingProviderKey}-webhook`,
          payloadHash,
          correlationId: traceContext?.correlationId ?? null,
          traceId: traceContext?.traceId ?? null
        }
      },
      shippingOutboxJobId
    );
    let inboxState: 'claimed' | 'duplicate';
    try {
      inboxState = await this.claimWebhookInboxEvent(
        inboxProviderKey,
        inboxEventKey,
        payloadHash,
        parsed.status,
        shippingRedriveSpec
      );
    } catch (error) {
      // Nothing was recorded, so the courier's next delivery of this scan must not look handled.
      await this.fastify.redis.del(idempotencyKey);
      throw error;
    }
    if (inboxState !== 'claimed') {
      recordWebhookEvent({
        provider: 'shipping',
        event: parsed.status,
        result: 'duplicate',
        durationMs: Date.now() - startedAt
      });
      return { received: true };
    }

    try {
      await this.enqueueOutboxMessage(
        shippingRedriveSpec.queueName,
        shippingRedriveSpec.jobName,
        shippingRedriveSpec.payload,
        shippingOutboxJobId
      );
    } catch (enqueueError) {
      await this.fastify.redis.del(idempotencyKey);
      await this.markWebhookInboxEvent(
        inboxProviderKey,
        inboxEventKey,
        'FAILED',
        'Unable to enqueue shipping webhook processing'
      );
      this.fastify.log?.error(
        { status: parsed.status, occurredAt: parsed.occurredAt ?? null, queue: 'shipping' },
        'Unable to enqueue shipping webhook processing'
      );
      await sendTechnicalFailureAlert({
        prisma: this.fastify.prisma,
        template: `${shippingProviderKey}.webhook.${parsed.status}`,
        channel: 'UNKNOWN',
        recipient: parsed.awb,
        errorMessage: enqueueError instanceof Error ? enqueueError.message : 'Unable to enqueue shipping webhook processing',
        failureStage: 'WEBHOOK_PROCESSING',
        domain: 'shipping',
        component: `${shippingProviderKey}-webhook-enqueue`,
        queueName: 'shipping',
        jobName: 'update-shipment-status'
      });
      recordWebhookEvent({
        provider: 'shipping',
        event: parsed.status,
        result: 'enqueue_failed',
        durationMs: Date.now() - startedAt
      });
      // Not answered with 200: the courier sends the scan again only after an error.
      throw enqueueError;
    }

    // Same as the Razorpay path: once the outbox row is durable, move the inbox row
    // out of PROCESSING so the stuck-inbox sweep does not treat it as a crashed claim.
    try {
      await this.markWebhookInboxEvent(inboxProviderKey, inboxEventKey, 'ENQUEUED');
    } catch (markError) {
      this.fastify.log?.warn(
        { status: parsed.status, err: markError instanceof Error ? markError.message : String(markError) },
        'Unable to mark shipping webhook inbox event ENQUEUED'
      );
    }

    recordWebhookEvent({
      provider: 'shipping',
      event: parsed.status,
      result: 'accepted',
      durationMs: Date.now() - startedAt
    });
    return { received: true };
  }

  async adminListOrders(query: AdminOrderListQuery) {
    const page = query.page ?? 1;
    const limit = Math.min(query.limit ?? 20, 100);
    const skip = (page - 1) * limit;
    const fromDate = query.from ? new Date(query.from) : undefined;
    const toDate = query.to ? new Date(query.to) : undefined;
    const baseWhere = {
      ...(query.status !== undefined ? { status: query.status } : {}),
      ...(query.paymentMode !== undefined ? { paymentMode: query.paymentMode } : {}),
      ...(query.deliveryEnabled !== undefined ? { deliveryEnabled: query.deliveryEnabled } : {}),
      ...((fromDate || toDate) && {
        createdAt: {
          ...(fromDate ? { gte: fromDate } : {}),
          ...(toDate ? { lte: toDate } : {})
        }
      }),
      ...matchEveryWord(query.search, orderSearchFields)
    };
    // Same predicate as the dashboard's refundsOwed count, so the count and the
    // list it links to always agree.
    const whereClause: Prisma.OrderWhereInput =
      query.refund === 'owed' ? { AND: [baseWhere, refundOwedWhere()] } : baseWhere;

    const sortDir = query.sort === 'oldest' ? ('asc' as const) : ('desc' as const);

    const [items, total] = await this.fastify.prisma.$transaction([
      this.fastify.prisma.order.findMany({
        where: whereClause,
        orderBy: { createdAt: sortDir },
        skip,
        take: limit,
        select: {
          id: true,
          orderNumber: true,
          userId: true,
          status: true,
          paymentMode: true,
          deliveryEnabled: true,
          selectedShippingProvider: true,
          subtotal: true,
          shippingCharge: true,
          discountAmount: true,
          total: true,
          createdAt: true,
          user: {
            select: {
              firstName: true,
              lastName: true,
              email: true,
              phone: true
            }
          },
          payment: {
            select: {
              method: true,
              ...REFUND_PROGRESS_SELECT
            }
          },
          shipment: {
            select: {
              awbNumber: true,
              labelUrl: true,
              status: true,
              webhookPayload: true
            }
          }
        }
      }),
      this.fastify.prisma.order.count({ where: whereClause })
    ]);

    return {
      items: items.map((item) => ({
        ...this.resolveShipActionState({
          status: item.status,
          paymentMode:
            ((item as Record<string, unknown>)['paymentMode'] as string | undefined) ?? 'PREPAID',
          payment: item.payment,
          shipmentStatus: item.shipment?.status ?? null,
          awbNumber: item.shipment?.awbNumber ?? null,
          bookingRefused: isBookingRefused(item.shipment),
          selectedShippingProvider:
            ((item as Record<string, unknown>)['selectedShippingProvider'] as string | null) ?? null,
          deliveryEnabled: item.deliveryEnabled
        }),
        deliveryEnabled: orderHasDelivery(item),
        isLocalDelivery:
          (((item as Record<string, unknown>)['selectedShippingProvider'] as string | null) ?? null) === 'LOCAL',
        shippingMode: 'MANUAL',
        id: item.id,
        orderNumber: item.orderNumber,
        userId: item.userId,
        status: item.status,
        paymentMode: ((item as Record<string, unknown>)['paymentMode'] as string) ?? 'PREPAID',
        subtotal: item.subtotal,
        shippingCharge: item.shippingCharge,
        discountAmount: item.discountAmount,
        total: item.total,
        createdAt: item.createdAt.toISOString(),
        customerName: adminCustomerName(item.user),
        customerEmail: item.user.email,
        customerPhone: item.user.phone,
        paymentMethod: item.payment?.method ?? null,
        paymentStatus: item.payment?.status ?? null,
        awbNumber: item.shipment?.awbNumber ?? null,
        labelUrl: item.shipment?.labelUrl ?? null,
        shipmentStatus: item.shipment?.status ?? null
      })),
      meta: {
        page,
        limit,
        total,
        totalPages: Math.ceil(total / limit)
      }
    };
  }

  async adminGetOrderBoard() {
    const boardStatuses = [
      OrderStatus.CONFIRMED,
      OrderStatus.PROCESSING,
      OrderStatus.SHIPPED,
      OrderStatus.OUT_FOR_DELIVERY,
      OrderStatus.DELIVERED,
      OrderStatus.CANCELLED
    ] as const;

    const select = {
      id: true,
      orderNumber: true,
      status: true,
      paymentMode: true,
      deliveryEnabled: true,
      selectedShippingProvider: true,
      total: true,
      createdAt: true,
      user: {
        select: {
          firstName: true,
          lastName: true,
          phone: true
        }
      },
      shipment: {
        select: {
          awbNumber: true,
          labelUrl: true,
          status: true,
          webhookPayload: true
        }
      },
      payment: { select: REFUND_PROGRESS_SELECT }
    } satisfies Prisma.OrderSelect;

    // One query per column, so a busy column never pushes another one's orders off the board.
    // A full column keeps the oldest open orders (they wait longest) or the latest finished ones.
    const loadColumn = async (status: (typeof boardStatuses)[number]) => {
      const isFinished = status === OrderStatus.DELIVERED || status === OrderStatus.CANCELLED;
      const found = await this.fastify.prisma.order.findMany({
        where: { status },
        orderBy: { createdAt: isFinished ? 'desc' : 'asc' },
        take: 100,
        select
      });
      return isFinished ? found : found.reverse();
    };
    const [loadedColumns, counts] = await Promise.all([
      Promise.all(boardStatuses.map(loadColumn)),
      this.fastify.prisma.order.groupBy({
        by: ['status'],
        where: { status: { in: [...boardStatuses] } },
        _count: { _all: true }
      })
    ]);
    const orders = loadedColumns.flat();

    type BoardItem = {
      canShipNow: boolean;
      shipBlockReason: string | null;
      deliveryEnabled: boolean;
      isLocalDelivery: boolean;
      shippingMode: 'AUTO' | 'MANUAL';
      id: string;
      orderNumber: string;
      status: string;
      paymentMode: string;
      total: number;
      createdAt: string;
      customerName: string;
      customerPhone: string | null;
      awbNumber: string | null;
      labelUrl: string | null;
      shipmentStatus: string | null;
    };

    const columns: {
      CONFIRMED: BoardItem[];
      PROCESSING: BoardItem[];
      SHIPPED: BoardItem[];
      OUT_FOR_DELIVERY: BoardItem[];
      DELIVERED: BoardItem[];
      CANCELLED: BoardItem[];
      [key: string]: BoardItem[];
    } = {
      CONFIRMED: [],
      PROCESSING: [],
      SHIPPED: [],
      OUT_FOR_DELIVERY: [],
      DELIVERED: [],
      CANCELLED: []
    };

    for (const order of orders) {
      const col = columns[order.status];
      if (!col) continue;
      col.push({
        ...this.resolveShipActionState({
          status: order.status,
          paymentMode:
            ((order as Record<string, unknown>)['paymentMode'] as string | undefined) ?? 'PREPAID',
          payment: order.payment,
          shipmentStatus: order.shipment?.status ?? null,
          awbNumber: order.shipment?.awbNumber ?? null,
          bookingRefused: isBookingRefused(order.shipment),
          selectedShippingProvider:
            ((order as Record<string, unknown>)['selectedShippingProvider'] as string | null) ?? null,
          deliveryEnabled: order.deliveryEnabled
        }),
        deliveryEnabled: orderHasDelivery(order),
        isLocalDelivery:
          (((order as Record<string, unknown>)['selectedShippingProvider'] as string | null) ?? null) === 'LOCAL',
        shippingMode: 'MANUAL',
        id: order.id,
        orderNumber: order.orderNumber,
        status: order.status,
        paymentMode: ((order as Record<string, unknown>)['paymentMode'] as string) ?? 'PREPAID',
        total: order.total,
        createdAt: order.createdAt.toISOString(),
        customerName: adminCustomerName(order.user),
        customerPhone: order.user.phone,
        awbNumber: order.shipment?.awbNumber ?? null,
        labelUrl: order.shipment?.labelUrl ?? null,
        shipmentStatus: order.shipment?.status ?? null
      });
    }

    // How many orders each status really has: a column shows at most 100 of them.
    const totals = Object.fromEntries(
      boardStatuses.map((status) => [status, counts.find((row) => row.status === status)?._count._all ?? 0])
    );
    return { columns, totals };
  }

  async adminExportOrdersCsv(query: AdminOrderExportQuery) {
    const fromDate = new Date(query.from);
    const toDate = new Date(query.to);
    if (Number.isNaN(fromDate.getTime()) || Number.isNaN(toDate.getTime())) {
      throw new AppError(ERROR_CODES.VALIDATION_ERROR, 'Invalid date range', 400);
    }
    if (fromDate > toDate) {
      throw new AppError(
        ERROR_CODES.VALIDATION_ERROR,
        '`from` date must be before or equal to `to` date',
        400
      );
    }

    const baseWhere = {
      createdAt: {
        gte: fromDate,
        lte: toDate
      },
      ...(query.status !== undefined ? { status: query.status } : {}),
      ...(query.paymentMode !== undefined ? { paymentMode: query.paymentMode } : {}),
      ...(query.deliveryEnabled !== undefined ? { deliveryEnabled: query.deliveryEnabled } : {}),
      ...matchEveryWord(query.search, orderSearchFields)
    };
    // Same filters as adminListOrders, so the file matches the list on screen.
    const whereClause: Prisma.OrderWhereInput =
      query.refund === 'owed' ? { AND: [baseWhere, refundOwedWhere()] } : baseWhere;

    const orders = await this.fastify.prisma.order.findMany({
      where: whereClause,
      orderBy: { createdAt: 'desc' },
      select: {
        orderNumber: true,
        status: true,
        total: true,
        createdAt: true,
        user: {
          select: {
            email: true,
            phone: true,
            firstName: true,
            lastName: true
          }
        },
        payment: {
          select: {
            method: true,
            status: true
          }
        }
      }
    });

    const header = [
      'orderNumber',
      'createdAt',
      'status',
      'totalPaise',
      'customerName',
      'customerEmail',
      'customerPhone',
      'paymentMethod',
      'paymentStatus'
    ];

    const escapeCsv = escapeCsvCell;
    // The store's own time (`2026-04-01 00:45`), so an order falls on the day its invoice shows.
    const indianTime = new Intl.DateTimeFormat('sv-SE', {
      timeZone: 'Asia/Kolkata',
      dateStyle: 'short',
      timeStyle: 'short'
    });
    const rows = orders.map((order) =>
      [
        order.orderNumber,
        indianTime.format(order.createdAt),
        order.status,
        String(order.total),
        adminCustomerName(order.user),
        order.user.email,
        order.user.phone ?? '',
        order.payment?.method ?? '',
        order.payment?.status ?? ''
      ]
        .map((value) => escapeCsv(String(value)))
        .join(',')
    );

    return [header.join(','), ...rows].join('\n');
  }

  async adminGetOrderById(orderId: string) {
    const order = await this.fastify.prisma.order.findUnique({
      where: { id: orderId },
      include: {
        user: {
          select: {
            firstName: true,
            lastName: true,
            email: true,
            phone: true
          }
        },
        items: true,
        payment: true,
        couponUsages: {
          include: {
            coupon: {
              select: {
                id: true,
                code: true,
                type: true,
                value: true,
                minOrderPaise: true,
                maxUsesTotal: true,
                usesCount: true
              }
            }
          }
        },
        invoice: {
          select: {
            invoiceNumber: true,
            pdfUrl: true,
            issuedAt: true
          }
        },
        shipment: {
          include: {
            events: {
              orderBy: { occurredAt: 'desc' }
            }
          }
        },
        creditNotes: ORDER_CREDIT_NOTES,
        statusHistory: {
          orderBy: { createdAt: 'desc' }
        }
      }
    });

    if (!order) {
      throw new AppError(ERROR_CODES.NOT_FOUND, 'Order not found', 404);
    }

    // Self-heal missing invoices: if invoicing is enabled and this paid/confirmed order
    // has no invoice (e.g. the generation job dead-lettered under the old strict
    // missing-HSN rule), re-enqueue generation. The worker is idempotent (skips when an
    // invoice row exists) and the admin panel polls this endpoint, so a stuck order
    // fixes itself the moment the admin opens it. Redis NX throttles the enqueue so
    // polling can't spam the queue; no fixed jobId (a failed BullMQ job with the same
    // id would silently swallow retries).
    if (!order.invoice && isInvoiceEligibleOrderStatus(order.status)) {
      try {
        const claimed = await this.fastify.redis.set(`invoice:requeue:${order.id}`, '1', 'EX', 300, 'NX');
        if (claimed === 'OK') {
          await this.enqueueOutboxMessage('orderProcessing', 'generate-invoice', { orderId: order.id });
        }
      } catch (error) {
        this.fastify.log?.warn({ err: error, orderId: order.id }, 'invoice self-heal enqueue failed');
      }
    }

    // Local delivery orders (and orders placed without delivery) skip cartonization entirely — no courier box dimensions or
    // packaging weight are needed when the merchant delivers directly.
    const isLocalDeliveryOrder =
      ((order as Record<string, unknown>)['selectedShippingProvider'] as string | null) === 'LOCAL';
    const packingBox = isLocalDeliveryOrder || !orderHasDelivery(order) ? null : await this.computeOrderPackingBox(order.items);
    return { ...this.serializeOrder(order), packingBox };
  }

  /**
   * Compute the recommended packing box (the SAME dimensions cartonization sends to the
   * courier for rating/AWB) so the admin order detail can show the merchant exactly which
   * carton to pack into. Uses the live `cartonize` engine over the order's variant box
   * dimensions + the configured box presets. Returns null when there are no items.
   */
  private async computeOrderPackingBox(
    items: Array<{ variantId: string; quantity: number }>
  ) {
    if (items.length === 0) return null;
    const variantIds = items.map((i) => i.variantId);
    const variants = await this.fastify.prisma.productVariant.findMany({
      where: { id: { in: variantIds } },
      select: {
        id: true,
        weight: true,
        packageLengthCm: true,
        packageWidthCm: true,
        packageHeightCm: true,
        keepUpright: true
      }
    });
    const variantById = new Map(variants.map((v) => [v.id, v]));
    const settings = await this.fastify.prisma.storeSettings.findUnique({
      where: { singletonKey: 'default' },
      select: { boxPresets: true, packagingWeightGrams: true }
    });
    const settingsRecord = settings as
      | { boxPresets?: unknown; packagingWeightGrams?: number | null }
      | null;
    const boxPresets = parseBoxPresets(settingsRecord?.boxPresets).map((b) => ({
      name: b.name,
      lengthCm: b.lengthCm,
      widthCm: b.widthCm,
      heightCm: b.heightCm,
      ...(b.boxWeightGrams != null ? { boxWeightGrams: b.boxWeightGrams } : {})
    }));
    const cartonItems = items.map((it) => {
      const v = variantById.get(it.variantId);
      return {
        lengthCm: v?.packageLengthCm ?? 0,
        widthCm: v?.packageWidthCm ?? 0,
        heightCm: v?.packageHeightCm ?? 0,
        weightGrams: v?.weight ?? 0,
        quantity: it.quantity,
        keepUpright: v?.keepUpright ?? false
      };
    });
    const carton = cartonize({
      items: cartonItems,
      boxPresets,
      packagingWeightGramsOverride: settingsRecord?.packagingWeightGrams ?? null
    });
    return {
      lengthCm: carton.lengthCm,
      widthCm: carton.widthCm,
      heightCm: carton.heightCm,
      // Full sealed-parcel weight (items + packaging) — matches what is declared to
      // the courier and captured at the hub scale.
      weightGrams: carton.weightGrams,
      packagingWeightGrams: carton.packagingWeightGrams,
      source: carton.source,
      boxName: carton.boxName ?? null
    };
  }

  async adminGetInvoicePdf(orderId: string): Promise<{ invoiceNumber: string; content: Buffer }> {
    // NOT gated on the GST flag (2026-08-10) — see getMyInvoicePdf. Turning GST invoicing
    // off switches the document to a plain "INVOICE"; it never blocks the download.

    const order = await this.fastify.prisma.order.findUnique({
      where: { id: orderId },
      select: {
        id: true,
        status: true,
        invoice: {
          select: {
            invoiceNumber: true,
            pdfUrl: true
          }
        }
      }
    });

    if (!order) {
      throw new AppError(ERROR_CODES.NOT_FOUND, 'Invoice not found', 404);
    }

    const invoice = await this.resolveOrGenerateInvoice(order, 'admin');

    const content = await this.readInvoicePdfSelfHealing(order.id, invoice, 'admin');
    return { invoiceNumber: invoice.invoiceNumber, content };
  }

  async adminUpdateOrderStatus(orderId: string, input: UpdateOrderStatusInput) {
    const refundAmountLabel =
      typeof input.refundAmountPaise === 'number' ? input.refundAmountPaise.toString() : 'full';
    const updatedOrder = await this.fastify.prisma.$transaction(async (tx) => {
      // Lock first: a cancel must return the quantity on the order now, not the one before an
      // item edit, and a refund request must see a shipment that was booked meanwhile.
      await lockOrderRow(tx, orderId);
      const existing = await tx.order.findUnique({
        where: { id: orderId },
        include: {
          items: true,
          payment: true,
          invoice: {
            select: {
              invoiceNumber: true,
              pdfUrl: true,
              issuedAt: true
            }
          },
          shipment: true,
          creditNotes: ORDER_CREDIT_NOTES,
          statusHistory: {
            orderBy: { createdAt: 'desc' }
          },
          user: { select: { email: true, phone: true } }
        }
      });

      if (!existing) {
        throw new AppError(ERROR_CODES.NOT_FOUND, 'Order not found', 404);
      }

      if (existing.status === input.status) {
        return existing;
      }

      if (
        existing.status === OrderStatus.PENDING_PAYMENT &&
        input.status === OrderStatus.CONFIRMED
      ) {
        throw new AppError(
          ERROR_CODES.INVALID_STATUS_TRANSITION,
          'Order confirmation is webhook-driven and cannot be set manually',
          409
        );
      }

      // Placed while the delivery switch was off: the lifecycle ends at CONFIRMED, and the
      // merchant can still cancel or refund.
      if (input.status !== OrderStatus.CANCELLED && input.status !== OrderStatus.REFUNDED) {
        this.assertOrderHasDelivery(
          existing,
          'This order was placed without delivery, so it stays confirmed. It can only be cancelled or refunded.'
        );
      }

      // A courier-fulfilled order must take SHIPPED from the Ship action, which books the
      // AWB. Letting the manual dropdown jump straight to SHIPPED produced an order the
      // courier had never heard of: the shipping worker skips anything already SHIPPED, so
      // no AWB could ever be booked, the label could not be printed, and the customer was
      // notified with no tracking. Local delivery is exempt — manual updates are its only
      // status driver.
      const orderShippingProvider =
        ((existing as Record<string, unknown>)['selectedShippingProvider'] as string | null) ?? null;
      const manualFulfilmentStatuses: ReadonlyArray<OrderStatus> = [
        OrderStatus.SHIPPED,
        OrderStatus.OUT_FOR_DELIVERY,
        OrderStatus.DELIVERED
      ];
      if (orderShippingProvider !== 'LOCAL' && manualFulfilmentStatuses.includes(input.status)) {
        // On a courier order these three stages are facts only the courier knows. SHIPPED
        // comes from booking the shipment; OUT_FOR_DELIVERY and DELIVERED come from the
        // courier's webhook or the "Check courier" sync. Setting them by hand tells the
        // customer their parcel is moving when it may still be sitting on the counter —
        // which is exactly what happened to an order marked out for delivery before the
        // courier had picked it up — and pushes the order past the point where it can be
        // cancelled. Local delivery is exempt: manual updates are its only status driver.
        const guidance =
          input.status === OrderStatus.SHIPPED
            ? 'Use "Ship order" in Fulfilment to book the courier — that is what marks it shipped.'
            : 'This updates itself from the courier. Use "Check courier" on the order to pull the latest status now.';
        throw new AppError(
          ERROR_CODES.INVALID_STATUS_TRANSITION,
          `A courier order cannot be moved to ${input.status.replace(/_/g, ' ').toLowerCase()} by hand. ${guidance}`,
          409
        );
      }

      if (
        manualFulfilmentStatuses.includes(input.status) &&
        (existing.status === OrderStatus.CONFIRMED || existing.status === OrderStatus.PROCESSING) &&
        isFullRefundOutstanding(existing.payment)
      ) {
        throw new AppError(
          ERROR_CODES.CONFLICT,
          'All the money for this order is being refunded, so it must not be handed over.',
          409
        );
      }

      if (input.status === OrderStatus.REFUNDED) {
        if (
          (existing.payment?.status !== PaymentStatus.CAPTURED &&
            existing.payment?.status !== PaymentStatus.PARTIALLY_REFUNDED) ||
          (!existing.payment.providerPaymentId && existing.paymentMode !== 'COD')
        ) {
          throw new AppError(
            ERROR_CODES.INVALID_STATUS_TRANSITION,
            'Refund requires a captured payment with provider payment id',
            409
          );
        }
        if (
          input.refundAmountPaise !== undefined &&
          (input.refundAmountPaise <= 0 ||
            // Cap against the REMAINING refundable balance, not the full captured
            // amount — otherwise a PARTIALLY_REFUNDED payment could be re-refunded up
            // to 100% on each call. (The refunds worker also atomically clamps to the
            // remaining balance; this is the earlier, clearer rejection.)
            input.refundAmountPaise >
              existing.payment.amount -
                existing.payment.refundedAmountPaise -
                existing.payment.refundPendingAmountPaise)
        ) {
          throw new AppError(
            ERROR_CODES.VALIDATION_ERROR,
            'Invalid refund amount for captured payment',
            400
          );
        }
        const refundablePaise =
          existing.payment.amount -
          existing.payment.refundedAmountPaise -
          existing.payment.refundPendingAmountPaise;
        // A full refund ends the order. Where the state machine cannot reach REFUNDED the
        // money left while the parcel kept moving and the order stayed SHIPPED for good.
        // Part refunds are fine at any stage: they do not change the status.
        if (
          (input.refundAmountPaise ?? refundablePaise) >= refundablePaise &&
          !canTransitionOrder(existing.status, OrderStatus.REFUNDED)
        ) {
          throw new AppError(
            ERROR_CODES.INVALID_STATUS_TRANSITION,
            existing.status === OrderStatus.SHIPPED
              ? 'This parcel is already on its way. Cancel the order instead: that recalls the parcel, restocks the items and refunds the customer.'
              : `An order that is ${existing.status.replace(/_/g, ' ').toLowerCase()} cannot be refunded in full. Wait until it is delivered or returned.`,
            409
          );
        }

        let noteAmountPaise = input.refundAmountPaise ?? refundablePaise;
        // Set when the debt was recorded on the payment (see refund-owed.ts).
        let recordedRefundPaise: number | null = null;
        if (existing.status !== OrderStatus.CANCELLED) {
          // One outstanding admin refund at a time: a double-click must not owe the money twice.
          const recorded = await recordRefundOwed(tx, existing.id, noteAmountPaise, {
            onlyIfNothingOwed: true
          });
          if (!recorded) {
            throw new AppError(
              ERROR_CODES.CONFLICT,
              'Another refund on this order is not finished yet. Wait for it to complete, then try again.',
              409
            );
          }
          recordedRefundPaise = recorded;
          noteAmountPaise = recorded;
        }
        const paidByHand = !existing.payment.providerPaymentId;
        if (!paidByHand) {
          await this.writeOutboxMessage(
            tx,
            'refunds',
            'initiate-razorpay-refund',
            {
              orderId: existing.id,
              reason: input.note?.trim() || 'Order refunded by admin',
              ...(recordedRefundPaise !== null
                ? { refundAmountPaise: recordedRefundPaise, recordedOwed: true }
                : input.refundAmountPaise !== undefined
                  ? { refundAmountPaise: input.refundAmountPaise }
                  : {}),
              initiatedBy: 'ADMIN',
              sourceStatus: existing.status
            },
            [
              'initiate-razorpay-refund',
              existing.id,
              refundAmountLabel,
              existing.status,
              // A second refund of the same amount, after the first one settled, is a new job.
              ...(existing.payment.refundedAmountPaise > 0 ? [String(existing.payment.refundedAmountPaise)] : [])
            ].join(':')
          );
        }

        await tx.orderStatusHistory.create({
          data: {
            orderId: existing.id,
            fromStatus: existing.status,
            toStatus: existing.status,
            triggeredBy: 'ADMIN',
            note: paidByHand
              ? `${REFUND_NOTE.stillOwed} (${noteAmountPaise} paise) — cash on delivery order. Pay the customer, then record it on the order.${input.note?.trim() ? ` ${input.note.trim()}` : ''}`
              : `Refund initiated (${noteAmountPaise} paise).${input.note?.trim() ? ` ${input.note.trim()}` : ''}`
          }
        });

        return tx.order.findUniqueOrThrow({
          where: { id: existing.id },
          include: {
            items: true,
            payment: true,
            invoice: {
              select: {
                invoiceNumber: true,
                pdfUrl: true,
                issuedAt: true
              }
            },
            shipment: {
              include: {
                events: {
                  orderBy: { occurredAt: 'desc' }
                }
              }
            },
            creditNotes: ORDER_CREDIT_NOTES,
            statusHistory: {
              orderBy: { createdAt: 'desc' }
            }
          }
        });
      }

      if (!canTransitionOrder(existing.status, input.status)) {
        throw new AppError(
          ERROR_CODES.INVALID_STATUS_TRANSITION,
          `Cannot transition order from ${existing.status} to ${input.status}`,
          409
        );
      }

      if (input.status === OrderStatus.CANCELLED && existing.status !== OrderStatus.PAYMENT_FAILED) {
        return this.cancelOrderByAdmin(tx, orderId, input.note);
      }

      await this.updateOrderStatusWithCas({
        tx,
        orderId,
        fromStatus: existing.status,
        toStatus: input.status
      });

      await tx.orderStatusHistory.create({
        data: {
          orderId: existing.id,
          fromStatus: existing.status,
          toStatus: input.status,
          triggeredBy: 'ADMIN',
          ...(input.note !== undefined ? { note: input.note } : {})
        }
      });

      const isLocalDeliveryOrder =
        ((existing as Record<string, unknown>)['selectedShippingProvider'] as string | null) === 'LOCAL';
      if (isLocalDeliveryOrder) {
        // SHIPPED + OUT_FOR_DELIVERY both use the local variant — the store's own team
        // delivers, so the courier/tracking wording of OrderShipped/OutForDelivery is wrong.
        const localTemplateByStatus: Partial<Record<OrderStatus, string>> = {
          [OrderStatus.SHIPPED]: 'LocalOrderOutForDelivery',
          [OrderStatus.OUT_FOR_DELIVERY]: 'LocalOrderOutForDelivery',
          [OrderStatus.DELIVERED]: 'OrderDelivered',
          [OrderStatus.CANCELLED]: 'OrderCancelled'
        };
        // Manual status changes are the ONLY status driver here (no courier webhooks exist), so
        // they must fire the customer notifications the shipping worker would otherwise send.
        const template = localTemplateByStatus[input.status];
        const email = existing.user?.email ?? null;
        const phone = existing.user?.phone ?? null;
        if (template && (email || phone)) {
          // send-primary honours the merchant's per-template channel map (email/SMS/WhatsApp).
          await this.writeOutboxMessage(
            tx,
            'notifications',
            'send-primary',
            {
              ...(email ? { email } : {}),
              ...(phone ? { phone } : {}),
              template,
              data: {
                orderId,
                orderNumber: existing.orderNumber,
                // Local delivery has no AWB/tracking link — the registry falls back to
                // "your account orders page" for the OrderShipped tracking parameter.
                trackingUrl: ''
              }
            },
            `local-status-${orderId}-${input.status}`
          );
        }

        // Local COD marked DELIVERED = cash collected at the doorstep — capture the payment
        // (courier orders get this from the shipping webhook; local orders have no webhook).
        if (
          input.status === OrderStatus.DELIVERED &&
          existing.paymentMode === 'COD' &&
          existing.payment
        ) {
          const collected = await tx.payment.updateMany({
            // Only a payment that never held money: this must not undo a refund, or
            // re-date a capture another path has just recorded.
            where: {
              orderId: existing.id,
              status: { in: [PaymentStatus.CREATED, PaymentStatus.FAILED] }
            },
            data: { status: PaymentStatus.CAPTURED, capturedAt: new Date() }
          });
          if (collected.count > 0) {
            await tx.orderStatusHistory.create({
              data: {
                orderId: existing.id,
                fromStatus: OrderStatus.DELIVERED,
                toStatus: OrderStatus.DELIVERED,
                triggeredBy: 'ADMIN',
                note: 'COD payment marked as collected on local delivery'
              }
            });
          }
        }
      }

      const updated = await tx.order.findUniqueOrThrow({
        where: { id: existing.id },
        include: {
          items: true,
          payment: true,
          invoice: {
            select: {
              invoiceNumber: true,
              pdfUrl: true,
              issuedAt: true
            }
          },
          shipment: {
            include: {
              events: {
                orderBy: { occurredAt: 'desc' }
              }
            }
          },
          creditNotes: ORDER_CREDIT_NOTES,
          statusHistory: {
            orderBy: { createdAt: 'desc' }
          }
        }
      });
      if (input.status === OrderStatus.CANCELLED) {
        await this.queueShipmentCancellation(tx, updated.id, updated.shipment);
      }
      return updated;
    }, STOCK_LOCK_TRANSACTION);

    if (updatedOrder.status === OrderStatus.CANCELLED) {
      await this.invalidateProductsListCacheAfterCommit({
        orderId: updatedOrder.id,
        cause: 'admin-status-cancel'
      });
    }

    return this.serializeOrder(updatedOrder);
  }

  async adminShipOrder(orderId: string) {
    const pickupPincode = await this.resolvePickupPincode();

    const existing = await this.fastify.prisma.order.findUnique({
      where: { id: orderId },
      include: {
        payment: true,
        invoice: {
          select: {
            invoiceNumber: true,
            pdfUrl: true,
            issuedAt: true
          }
        },
        shipment: true,
        items: true,
        creditNotes: ORDER_CREDIT_NOTES,
        statusHistory: {
          orderBy: { createdAt: 'desc' }
        },
        user: {
          select: {
            firstName: true,
            lastName: true,
            email: true,
            phone: true
          }
        }
      }
    });
    if (!existing) {
      throw new AppError(ERROR_CODES.NOT_FOUND, 'Order not found', 404);
    }

    this.assertOrderHasDelivery(
      existing,
      'This order was placed without delivery, so there is nothing to ship.'
    );

    // Defense in depth: local delivery orders never book a courier shipment, even if a
    // client bypasses the disabled UI action.
    if (
      ((existing as Record<string, unknown>)['selectedShippingProvider'] as string | null) === 'LOCAL'
    ) {
      throw new AppError(
        ERROR_CODES.VALIDATION_ERROR,
        'This is a local delivery order — no courier shipment is booked. Fulfil it directly and update the status manually.',
        422
      );
    }

    // SHIPPED -> SHIPPED is not a transition the state machine allows, but two cases still
    // need booking from that state: an order marked SHIPPED by hand (no AWB at all), and a
    // shipment the courier cancelled (dead AWB, order still live and paid). Skip the
    // transition check for those; resolveShipActionState is what authorises them.
    const shipmentCancelled = existing.shipment?.status === ShipmentStatus.CANCELLED;
    const needsAwbRecovery =
      existing.status === OrderStatus.SHIPPED && !existing.shipment?.awbNumber;
    if (
      !needsAwbRecovery &&
      !shipmentCancelled &&
      !canTransitionOrder(existing.status, OrderStatus.SHIPPED)
    ) {
      throw new AppError(
        ERROR_CODES.INVALID_STATUS_TRANSITION,
        'Order cannot be shipped at current status',
        409
      );
    }

    const shipState = this.resolveShipActionState({
      status: existing.status,
      paymentMode: existing.paymentMode ?? 'PREPAID',
      payment: existing.payment,
      shipmentStatus: existing.shipment?.status ?? null,
      awbNumber: existing.shipment?.awbNumber ?? null,
      bookingRefused: isBookingRefused(existing.shipment),
      hasCompleteShippingAddress: this.hasCompleteShippingAddress(existing.shippingAddress),
      hasItems: existing.items.length > 0,
      pickupPincodeConfigured: Boolean(pickupPincode),
      selectedShippingProvider: existing.selectedShippingProvider
    });
    if (!shipState.canShipNow) {
      throw new AppError(
        ERROR_CODES.VALIDATION_ERROR,
        shipState.shipBlockReason ?? 'Order cannot be shipped',
        422
      );
    }

    if (existing.shipment && isBookingRefused(existing.shipment)) {
      const webhookPayload = await this.restartRefusedBooking(existing.id);
      return this.serializeOrder({ ...existing, shipment: { ...existing.shipment, webhookPayload } });
    }

    // The courier will not reuse a reference it holds as cancelled, so retire it before
    // enqueueing: the worker then books `<orderNumber>-R<n>`, a fresh courier order,
    // instead of failing on the dead one.
    if (shipmentCancelled) {
      await this.fastify.prisma.order.update({
        where: { id: existing.id },
        data: { shipmentBookingAttempt: { increment: 1 } } as Record<string, unknown>
      });
    }

    try {
      // No fixed jobId here — the shipping worker's own idempotency guard (skip if AWB
      // already exists) handles deduplication safely. A fixed jobId caused BullMQ to
      // silently drop every retry once the first job landed in the failed state (7-day
      // retention), meaning the order could never be shipped again without manual Redis
      // intervention.
      await this.enqueueOutboxMessage(
        'shipping',
        'create-shipment',
        {
          orderId: existing.id,
          // Explicit re-ship over a shipment the courier cancelled. The worker refuses to
          // book over a CANCELLED shipment without this, so a replayed job cannot create
          // a second courier shipment by itself.
          ...(shipmentCancelled ? { rebook: true } : {})
        }
      );
    } catch {
      throw new AppError(ERROR_CODES.INTERNAL_ERROR, 'Unable to enqueue shipment booking', 502);
    }

    return this.serializeOrder(existing);
  }

  /**
   * Queues a new booking for an intent the courier refused. The intent is kept with the reference
   * that was sent, so the job looks that up at the courier first and takes over what it finds
   * there. Under the order's row lock, so a second press reads that the first one started it.
   */
  private async restartRefusedBooking(orderId: string): Promise<Prisma.JsonObject> {
    return this.fastify.prisma.$transaction(async (tx) => {
      await lockOrderRow(tx, orderId);
      const shipment = await tx.shipment.findUnique({
        where: { orderId },
        select: { id: true, status: true, awbNumber: true, webhookPayload: true }
      });
      const refused = isBookingRefused(shipment) ? readBookingIntentMeta(shipment?.webhookPayload) : null;
      // Without `previous`: a new round, with its own retries.
      const webhookPayload =
        refused && buildBookingIntentPayload(refused.clientReference, null, new Date(), refused.contentKey);
      const restarted =
        shipment && webhookPayload
          ? await tx.shipment.updateMany({
              where: { id: shipment.id, status: ShipmentStatus.PENDING, awbNumber: null },
              data: { webhookPayload }
            })
          : { count: 0 };
      if (!webhookPayload || restarted.count === 0) {
        throw new AppError(ERROR_CODES.VALIDATION_ERROR, 'Shipment booking is in progress.', 422);
      }
      await tx.order.update({
        where: { id: orderId },
        data: { shipmentBookingError: null, shipmentBookingFailedAt: null }
      });
      await tx.outboxMessage.create({
        data: { queueName: 'shipping', jobName: 'create-shipment', payload: { orderId } }
      });
      return webhookPayload;
    });
  }

  /** Rejects fulfilment actions on orders without delivery and on terminal (cancelled/refunded) orders. */
  private async assertOrderFulfilmentActive(orderId: string, action: string): Promise<void> {
    const order = await this.fastify.prisma.order.findUnique({
      where: { id: orderId },
      select: { status: true, deliveryEnabled: true }
    });
    if (order) {
      this.assertOrderHasDelivery(order, `Cannot ${action}: this order was placed without delivery.`);
    }
    if (order && (order.status === OrderStatus.CANCELLED || order.status === OrderStatus.REFUNDED)) {
      throw new AppError(
        ERROR_CODES.INVALID_STATUS_TRANSITION,
        `Cannot ${action}: this order is ${order.status.toLowerCase()}.`,
        409
      );
    }
  }

  /**
   * A booking the courier cancelled leaves its dead AWB behind; that is the very case "attach
   * AWB" exists for. A live AWB blocks it, and so does a booking job that may be talking to the
   * courier right now: it would end in a second parcel. An intent nobody touched for
   * BOOKING_INTENT_STALE_MS has no job behind it any more, and neither has one the courier refused.
   * An order that is over, or whose whole payment goes back, takes no AWB, as "Ship" would refuse.
   */
  private assertAwbAttachable({
    status,
    payment,
    shipment
  }: {
    status: OrderStatus;
    payment: RefundProgress | null;
    shipment: { status: ShipmentStatus; awbNumber: string | null; updatedAt: Date; webhookPayload: unknown } | null;
  }): void {
    if (shipment?.awbNumber && shipment.status !== ShipmentStatus.CANCELLED) {
      throw new AppError(
        ERROR_CODES.VALIDATION_ERROR,
        `This order already has AWB ${shipment.awbNumber}.`,
        409
      );
    }
    if (
      shipment &&
      isBookingIntent(shipment) &&
      !isBookingRefused(shipment) &&
      Date.now() - shipment.updatedAt.getTime() < BOOKING_INTENT_STALE_MS
    ) {
      throw new AppError(
        ERROR_CODES.CONFLICT,
        'A courier booking for this order is still in progress. Wait 15 minutes, reload the order, and attach the AWB only if it still has none.',
        409
      );
    }
    const attachableStatuses: ReadonlyArray<OrderStatus> = [
      OrderStatus.CONFIRMED,
      OrderStatus.PROCESSING,
      OrderStatus.SHIPPED
    ];
    if (!attachableStatuses.includes(status)) {
      throw new AppError(
        ERROR_CODES.INVALID_STATUS_TRANSITION,
        `Cannot attach an AWB to a ${status.toLowerCase().replace(/_/g, ' ')} order.`,
        422
      );
    }
    if (isFullRefundOutstanding(payment)) {
      throw new AppError(
        ERROR_CODES.VALIDATION_ERROR,
        'All the money for this order is being refunded, so it must not be shipped.',
        422
      );
    }
  }

  /**
   * One AWB on two orders is usually a typing mistake, and then two customers follow one parcel. It
   * is right when both orders were packed together, so the merchant is asked, not refused for good.
   * Asked whichever courier the other order names: Shiprocket hands out AWBs of other couriers.
   */
  private async assertAwbNotOnOtherOrder(
    tx: Prisma.TransactionClient,
    orderId: string,
    awbNumber: string,
    provider: ShippingProvider
  ): Promise<void> {
    const candidates = await tx.shipment.findMany({
      where: {
        orderId: { not: orderId },
        awbNumber: { equals: awbNumber, mode: 'insensitive' },
        status: { not: ShipmentStatus.CANCELLED }
      },
      select: { awbNumber: true, provider: true, order: { select: { orderNumber: true } } }
    });
    // Compared again here: "_" and "%" in an AWB are wildcards in the query above.
    const other = candidates.find((row) => row.awbNumber?.toLowerCase() === awbNumber.toLowerCase());
    if (other) {
      const otherCourier =
        other.provider === provider
          ? ''
          : ` That order has it with ${other.provider === ShippingProvider.SHIPROCKET ? 'Shiprocket' : 'Delhivery'}: one parcel has one courier, so choose the same one here.`;
      throw new AppError(
        ERROR_CODES.CONFLICT,
        `AWB ${awbNumber} is already on order ${other.order.orderNumber}. Attach it to this order too only if both orders are in one parcel.${otherCourier}`,
        409,
        { kind: 'business_rule', hintKey: 'awb_on_other_order' }
      );
    }
  }

  /**
   * Attach an AWB that already exists at the courier.
   *
   * Recovery path for a parcel booked outside the app. The usual cause: the original
   * client reference was cancelled at the courier, so the merchant cloned the order in
   * the courier's own dashboard and shipped it from there. That parcel is real and moving,
   * but nothing here knows its AWB — the order stays "not booked", the label cannot be
   * printed, and the customer never receives tracking. This links the two back together.
   *
   * It does NOT talk to the courier: the AWB is taken on the operator's word, because the
   * booking we would otherwise look up was made under a reference we never issued.
   *
   * `provider` is the courier that carries this parcel, which may differ from the one the order
   * was priced with. It is stored on the shipment, and everything after this follows it: tracking
   * link, status checks, label, pickup and cancellation. Without it the courier of the order's
   * parcel so far is used, or the order's own when there was none.
   */
  async adminAttachAwb(
    orderId: string,
    input: {
      awbNumber: string;
      provider?: 'DELHIVERY' | 'SHIPROCKET';
      trackingUrl?: string;
      shiprocketShipmentId?: string;
      confirmDuplicateAwb?: boolean;
    }
  ) {
    const awbNumber = input.awbNumber.trim();
    if (!awbNumber) {
      throw new AppError(ERROR_CODES.VALIDATION_ERROR, 'AWB number is required', 422);
    }

    const existing = await this.fastify.prisma.order.findUnique({
      where: { id: orderId },
      include: { shipment: true, payment: true }
    });
    if (!existing) {
      throw new AppError(ERROR_CODES.NOT_FOUND, 'Order not found', 404);
    }

    this.assertOrderHasDelivery(
      existing,
      'This order was placed without delivery, so no courier AWB applies.'
    );

    const selectedProvider =
      ((existing as Record<string, unknown>)['selectedShippingProvider'] as string | null) ?? null;
    if (selectedProvider === 'LOCAL') {
      throw new AppError(
        ERROR_CODES.VALIDATION_ERROR,
        'This is a local delivery order — no courier AWB applies.',
        422
      );
    }
    this.assertAwbAttachable(existing);

    const provider =
      input.provider ??
      existing.shipment?.provider ??
      (selectedProvider === 'DELHIVERY' ? ShippingProvider.DELHIVERY : ShippingProvider.SHIPROCKET);

    const trackingUrl =
      input.trackingUrl?.trim() ||
      (provider === ShippingProvider.SHIPROCKET
        ? `https://shiprocket.co/tracking/${awbNumber}`
        : `https://www.delhivery.com/track/package/${awbNumber}`);

    // Label generation and pickup scheduling are keyed by Shiprocket's own shipment id,
    // not the AWB, so resolve it now from the AWB. Without it both actions fail on a
    // manually attached shipment. Best effort: a failed lookup must not block the attach,
    // and both actions retry the resolution on demand.
    // An id typed in by the operator wins: they are reading it off the courier's own
    // dashboard, which beats any lookup we can make.
    let providerShipmentId: string | null =
      provider === ShippingProvider.SHIPROCKET ? input.shiprocketShipmentId?.trim() || null : null;
    let providerOrderId: string | null = null;
    if (provider === ShippingProvider.SHIPROCKET && !providerShipmentId) {
      const adapter = createShippingAdapterForProvider('shiprocket');
      if (adapter?.findShipmentByAwb) {
        try {
          const lookup = await adapter.findShipmentByAwb(awbNumber);
          if (lookup.state === 'found') {
            providerShipmentId = lookup.shiprocketShipmentId ?? null;
            providerOrderId = lookup.shiprocketOrderId ?? null;
          }
        } catch (error) {
          this.fastify.log.error(
            { orderId: existing.id, error: error instanceof Error ? error.message : 'unknown' },
            'Attaching AWB: could not resolve the Shiprocket shipment id'
          );
        }
      }
    }

    await this.fastify.prisma.$transaction(async (tx) => {
      // The booking job takes the same lock before it records its intent, so either it sees
      // this AWB and books nothing, or the check below sees its intent. A cancellation or refund
      // that came in while the courier was asked is seen here too.
      await lockOrderRow(tx, existing.id);
      const current = await tx.order.findUniqueOrThrow({
        where: { id: existing.id },
        select: {
          status: true,
          payment: { select: REFUND_PROGRESS_SELECT },
          shipment: { select: { status: true, awbNumber: true, updatedAt: true, webhookPayload: true } }
        }
      });
      this.assertAwbAttachable(current);
      // One attach of an AWB at a time, whichever order it is for, so the second sees the first.
      // Always after the order's own lock, and nothing is locked after it that another attach holds.
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext('attach-awb'), hashtext(lower(${awbNumber})))`;
      if (!input.confirmDuplicateAwb) {
        await this.assertAwbNotOnOtherOrder(tx, existing.id, awbNumber, provider);
      }
      await tx.shipment.upsert({
        where: { orderId: existing.id },
        create: {
          orderId: existing.id,
          provider,
          status: ShipmentStatus.BOOKED,
          awbNumber,
          trackingUrl,
          ...(providerShipmentId ? { shiprocketShipmentId: providerShipmentId } : {})
        },
        update: {
          provider,
          status: ShipmentStatus.BOOKED,
          awbNumber,
          trackingUrl,
          // Nothing of an earlier booking may be printed, picked up or cancelled for this one.
          labelUrl: null,
          pickupScheduledDate: null,
          estimatedDelivery: null,
          shiprocketShipmentId: providerShipmentId
        }
      });

      if (current.status !== OrderStatus.SHIPPED) {
        await this.updateOrderStatusWithCas({
          tx,
          orderId: existing.id,
          fromStatus: current.status,
          toStatus: OrderStatus.SHIPPED
        });
      }
      await tx.order.update({
        where: { id: existing.id },
        data: {
          // The order is genuinely booked now, so any recorded booking failure is history.
          shipmentBookingError: null,
          shipmentBookingFailedAt: null,
          // Needed by any later cancel, which Shiprocket keys by ORDER id. Null when unknown:
          // the cancel then looks it up from the AWB.
          shiprocketOrderId: providerOrderId
        } as Record<string, unknown>
      });

      await tx.orderStatusHistory.create({
        data: {
          orderId: existing.id,
          fromStatus: current.status,
          toStatus: OrderStatus.SHIPPED,
          triggeredBy: 'ADMIN',
          note: `AWB ${awbNumber} attached manually (booked outside the app at ${provider})`
        }
      });
    });

    // Tell the customer, now that there is finally something to track.
    let customerNotified = false;
    try {
      await this.adminRetriggerNotification(existing.id, { template: 'OrderShipped' } as never);
      customerNotified = true;
    } catch (error) {
      // The AWB is attached either way — a notification failure must not undo it.
      this.fastify.log.error(
        { orderId: existing.id, error: error instanceof Error ? error.message : 'unknown' },
        'Attached AWB but the shipped notification was not sent'
      );
    }

    return {
      attached: true,
      awbNumber,
      status: OrderStatus.SHIPPED as string,
      trackingUrl,
      customerNotified
    };
  }

  /**
   * Resolve (and persist) Shiprocket's own shipment id for a shipment we only know by AWB.
   *
   * A manually attached AWB — a parcel booked in the courier's dashboard — has no
   * Shiprocket shipment id, but label generation and pickup scheduling are keyed by it,
   * not by the AWB. Rather than making the merchant re-attach or print from the dashboard,
   * look it up by AWB on first use and store it, so this happens once per shipment.
   *
   * Returns null when it cannot be resolved; callers surface an actionable message
   * instead of the raw "no Shiprocket shipment ID".
   */
  private async resolveShiprocketShipmentId(shipment: {
    id: string;
    awbNumber: string | null;
    shiprocketShipmentId?: string | null;
  }): Promise<string | null> {
    if (shipment.shiprocketShipmentId) return shipment.shiprocketShipmentId;
    if (!shipment.awbNumber) return null;

    // `createShippingAdapterForProvider` returns null only when the provider is genuinely
    // unconfigured — that, and nothing else, is a configuration problem. A missing method
    // on an otherwise working adapter means this build cannot look shipments up by AWB,
    // which is a capability gap, not a credential gap. Conflating the two reported a
    // fully working Shiprocket account as "not configured on this server".
    const provider = createShippingAdapterForProvider('shiprocket');
    if (!provider) {
      throw new AppError(
        ERROR_CODES.CONFIG_NOT_READY,
        'Shiprocket is not configured on this server, so the shipment cannot be looked up. ' +
          'Check the Shiprocket credentials in Ops config.',
        503
      );
    }
    if (!provider.findShipmentByAwb) {
      this.fastify.log.error(
        { shipmentId: shipment.id },
        'Shipping adapter exposes no findShipmentByAwb — cannot resolve the shipment id'
      );
      return null;
    }

    try {
      const lookup = await provider.findShipmentByAwb(shipment.awbNumber);
      if (lookup.state !== 'found' || !lookup.shiprocketShipmentId) {
        this.fastify.log.error(
          {
            shipmentId: shipment.id,
            awbNumber: shipment.awbNumber,
            lookupState: lookup.state,
            providerPayload: lookup.providerPayload
          },
          'Shiprocket does not recognise this AWB — cannot resolve its shipment id'
        );
        return null;
      }
      await this.fastify.prisma.shipment.update({
        where: { id: shipment.id },
        data: {
          shiprocketShipmentId: lookup.shiprocketShipmentId
        } as Record<string, unknown>
      });
      if (lookup.shiprocketOrderId) {
        // Needed by any later cancel, which Shiprocket keys by ORDER id.
        await this.fastify.prisma.order.updateMany({
          where: { shipment: { id: shipment.id } },
          data: { shiprocketOrderId: lookup.shiprocketOrderId } as Record<string, unknown>
        });
      }
      return lookup.shiprocketShipmentId;
    } catch (error) {
      this.fastify.log.error(
        {
          shipmentId: shipment.id,
          error: error instanceof Error ? error.message : 'unknown'
        },
        'Could not resolve the Shiprocket shipment id from the AWB'
      );
      return null;
    }
  }

  async adminSchedulePickup(orderId: string) {
    await this.assertOrderFulfilmentActive(orderId, 'schedule pickup');
    const shipment = await this.fastify.prisma.shipment.findFirst({
      where: { orderId }
    });
    if (!shipment) {
      throw new AppError(ERROR_CODES.NOT_FOUND, 'Shipment not found for this order', 404);
    }
    if (shipment.status === 'CANCELLED') {
      throw new AppError(
        ERROR_CODES.INVALID_STATUS_TRANSITION,
        'Cannot schedule pickup: the shipment for this order was cancelled.',
        409
      );
    }

    const shipmentExt = shipment as typeof shipment & {
      shiprocketShipmentId?: string | null;
      awbNumber?: string | null;
    };

    let result: import('@common/interfaces/shipping-provider.interface').SchedulePickupResult;

    if (shipment.provider === ShippingProvider.DELHIVERY) {
      const provider = createShippingAdapterForProvider('delhivery');
      if (!provider?.schedulePickup) {
        throw new AppError(ERROR_CODES.INTERNAL_ERROR, 'Delhivery adapter is not configured', 501);
      }
      // One Delhivery request covers the whole warehouse, so announce every parcel waiting there.
      const expectedPackageCount = await this.fastify.prisma.shipment.count({
        where: {
          provider: ShippingProvider.DELHIVERY,
          status: ShipmentStatus.BOOKED,
          awbNumber: { not: null }
        }
      });
      result = await provider.schedulePickup(shipmentExt.awbNumber ?? '', { expectedPackageCount });
    } else {
      // Shiprocket (and legacy single-provider) path
      const shiprocketShipmentId = await this.resolveShiprocketShipmentId({
        id: shipment.id,
        awbNumber: shipmentExt.awbNumber ?? null,
        shiprocketShipmentId: shipmentExt.shiprocketShipmentId ?? null
      });
      if (!shiprocketShipmentId) {
        throw new AppError(
          ERROR_CODES.VALIDATION_ERROR,
          'Shiprocket does not recognise this AWB, so pickup cannot be scheduled here. ' +
            'Open the shipment in the Shiprocket dashboard and re-attach it with its Shipment ID, ' +
            'or schedule the pickup there.',
          422
        );
      }
      const provider = createShippingAdapterForProvider('shiprocket');
      if (!provider?.schedulePickup) {
        throw new AppError(ERROR_CODES.INTERNAL_ERROR, 'Shiprocket adapter is not configured', 501);
      }
      result = await provider.schedulePickup(shiprocketShipmentId);
    }

    // The provider refused to raise a new pickup request because the shipment is
    // past that stage. Nothing failed and nothing changed, so say exactly that
    // and point the operator at the place the truth lives — never a generic
    // "something went wrong", and never a green tick we cannot substantiate.
    if (result.pickupNotApplicable) {
      throw new AppError(
        ERROR_CODES.INVALID_STATUS_TRANSITION,
        'The courier will not raise a new pickup request for this shipment because it is past the ' +
          'pickup-request stage. A pickup is most likely already arranged for it (check Pickups & ' +
          'Manifests in the provider dashboard) or the parcel has already been collected. ' +
          'Nothing was changed.',
        409
      );
    }

    // Persist pickup state whenever the provider confirms the shipment is covered
    // — including the "already in pickup queue" case, where no new slot time is
    // returned. Without this, `pickupScheduledDate` stays null and the admin UI
    // re-shows the "Schedule pickup" button on every refresh (Shiprocket often
    // returns no date; Delhivery always does, which is why it appeared to work).
    // Fall back to the action timestamp so the record reflects that pickup was
    // arranged even when the provider omits the slot time.
    if (result.scheduled || result.alreadyScheduled) {
      const scheduledDate = result.pickupScheduledDate
        ? new Date(result.pickupScheduledDate)
        : new Date();
      const persistedDate = Number.isNaN(scheduledDate.getTime()) ? new Date() : scheduledDate;
      await this.fastify.prisma.shipment.update({
        where: { id: shipment.id },
        data: {
          pickupScheduledDate: persistedDate
        } as Record<string, unknown>
      });
    }
    return result;
  }

  async adminPrintLabel(orderId: string) {
    await this.assertOrderFulfilmentActive(orderId, 'print label');
    const shipment = await this.fastify.prisma.shipment.findFirst({
      where: { orderId }
    });
    if (!shipment) {
      throw new AppError(ERROR_CODES.NOT_FOUND, 'Shipment not found for this order', 404);
    }
    const shipmentExt = shipment as typeof shipment & {
      shiprocketShipmentId?: string | null;
      labelUrl?: string | null;
      awbNumber?: string | null;
    };

    // --- Delhivery path ---
    if (shipment.provider === ShippingProvider.DELHIVERY) {
      const awbNumber = shipmentExt.awbNumber;
      if (!awbNumber) {
        throw new AppError(ERROR_CODES.VALIDATION_ERROR, 'Shipment has no AWB — cannot generate Delhivery label', 422);
      }
      const provider = createShippingAdapterForProvider('delhivery');
      if (!provider?.generateLabel) {
        throw new AppError(ERROR_CODES.INTERNAL_ERROR, 'Delhivery adapter is not configured', 501);
      }
      const result = await provider.generateLabel(awbNumber);
      // Delhivery returns HTML for in-browser rendering (no PDF URL).
      // labelHtml is returned to the frontend which opens it in a new tab via document.write.
      return { labelHtml: result.labelHtml };
    }

    // --- Shiprocket path (and legacy single-provider) ---
    if (shipmentExt.labelUrl) {
      return { labelUrl: shipmentExt.labelUrl };
    }
    const shiprocketShipmentId = await this.resolveShiprocketShipmentId({
      id: shipment.id,
      awbNumber: shipmentExt.awbNumber ?? null,
      shiprocketShipmentId: shipmentExt.shiprocketShipmentId ?? null
    });
    if (!shiprocketShipmentId) {
      throw new AppError(
        ERROR_CODES.VALIDATION_ERROR,
        'Shiprocket does not recognise this AWB, so the label cannot be generated here. ' +
          'Open the shipment in the Shiprocket dashboard and re-attach it with its Shipment ID, ' +
          'or print the label there.',
        422
      );
    }
    const provider = createShippingAdapterForProvider('shiprocket');
    if (!provider?.generateLabel) {
      throw new AppError(ERROR_CODES.INTERNAL_ERROR, 'Shiprocket adapter is not configured', 501);
    }
    const result = await provider.generateLabel(shiprocketShipmentId);
    await this.fastify.prisma.shipment.update({
      where: { id: shipment.id },
      data: { labelUrl: result.labelUrl } as Record<string, unknown>
    });
    return { labelUrl: result.labelUrl };
  }

  /**
   * Admin "Retry refund" for a cancelled order whose refund never completed
   * (see refund-owed.ts). Re-queues the refund job; the worker's CAS gate makes
   * a double refund impossible even if an automatic retry runs at the same time.
   * A failure restarts the automatic retry schedule.
   */
  async adminRetryRefund(orderId: string, adminUserId: string) {
    const order = await this.fastify.prisma.order.findUnique({
      where: { id: orderId },
      include: { payment: true, statusHistory: { orderBy: { createdAt: 'desc' }, take: 50 } }
    });
    if (!order) {
      throw new AppError(ERROR_CODES.NOT_FOUND, 'Order not found', 404);
    }
    const owed = buildRefundOwed(order, new Date(), { ignoreGracePeriod: true });
    if (!owed) {
      const isWithRazorpay = (order.payment?.refundPendingAmountPaise ?? 0) > 0;
      throw new AppError(
        ERROR_CODES.CONFLICT,
        isWithRazorpay
          ? 'This refund is already with Razorpay, or is being checked there, so it is not sent again. The order shows when it is done.'
          : 'No refund is owed on this order',
        409
      );
    }
    if (owed.channel === 'MANUAL') {
      throw new AppError(
        ERROR_CODES.CONFLICT,
        'This was a cash on delivery order, so there is no online payment to refund. Pay the customer, then use "Record refund paid".',
        409
      );
    }

    await this.fastify.prisma.orderStatusHistory.create({
      data: {
        orderId: order.id,
        fromStatus: order.status,
        toStatus: order.status,
        triggeredBy: 'ADMIN',
        note: `Refund retry requested (${owed.amountPaise} paise) [admin:${adminUserId}]`
      }
    });
    const returnRequestId = await this.findReturnOwedRefund(order, owed.amountPaise);
    await this.enqueueOutboxMessage(
      'refunds',
      'initiate-razorpay-refund',
      {
        orderId: order.id,
        // The credit note finds the returned goods by the reason.
        reason: returnRequestId ? buildReturnRefundReason(returnRequestId) : 'Refund retried by admin',
        refundAmountPaise: owed.amountPaise,
        initiatedBy: 'ADMIN',
        ...(order.status !== OrderStatus.CANCELLED ? { recordedOwed: true } : {})
      },
      `initiate-razorpay-refund:${order.id}:admin-retry:${randomUUID()}`
    );
    return this.adminGetOrderById(order.id);
  }

  /** The return the owed amount pays for, or null when that is not certain (findReturnPaidBy). */
  private async findReturnOwedRefund(
    order: { id: string; status: OrderStatus; payment: { refundedAmountPaise: number } | null },
    owedPaise: number
  ): Promise<string | null> {
    if (order.status === OrderStatus.CANCELLED || !order.payment) {
      return null;
    }
    const refundedReturns = await this.fastify.prisma.returnRequest.findMany({
      where: { orderId: order.id, status: 'REFUNDED' },
      select: { id: true, items: true }
    });
    // As the payment will stand once this refund has gone through.
    return findReturnPaidBy(
      { amountPaise: owedPaise },
      { refundOwedPaise: 0, refundedAmountPaise: order.payment.refundedAmountPaise + owedPaise },
      refundedReturns
    );
  }

  /**
   * Record a refund the merchant already paid outside the gateway (cash, UPI, bank
   * transfer) on a cash on delivery order. Nothing is sent to a provider.
   *
   * The payment row is changed by ONE conditional UPDATE that requires the debt to still
   * cover the amount, so concurrent calls can never record more than is owed. The unique
   * key on ManualRefund makes a retried request return the first result.
   *
   * @throws 409 when less is owed than the amount given, or the order was paid online.
   */
  async adminRecordManualRefund(
    orderId: string,
    adminUserId: string,
    input: RecordManualRefundInput,
    requestKey: string
  ) {
    const prisma = this.fastify.prisma;
    const reference = input.reference.trim();
    if (!reference) {
      throw new AppError(ERROR_CODES.VALIDATION_ERROR, 'Enter a payment reference', 400);
    }
    const idempotencyKey = `${orderId}:${requestKey}`;
    const replay = async (): Promise<boolean> => {
      const previous = await prisma.manualRefund.findUnique({ where: { idempotencyKey } });
      if (!previous) return false;
      if (
        previous.amountPaise !== input.amountPaise ||
        previous.method !== input.method ||
        previous.reference !== reference
      ) {
        throw new AppError(ERROR_CODES.CONFLICT, 'Idempotency-Key payload mismatch', 409);
      }
      return true;
    };
    if (await replay()) {
      return this.adminGetOrderById(orderId);
    }

    try {
      await prisma.$transaction(async (tx) => {
        const order = await tx.order.findUnique({ where: { id: orderId }, include: { payment: true } });
        if (!order) {
          throw new AppError(ERROR_CODES.NOT_FOUND, 'Order not found', 404);
        }
        if (!order.payment || order.paymentMode !== 'COD' || order.payment.providerPaymentId) {
          throw new AppError(
            ERROR_CODES.CONFLICT,
            'Only cash on delivery orders are refunded by hand. This order was paid online: refund it through the gateway.',
            409
          );
        }

        const record = await tx.manualRefund.create({
          data: {
            orderId,
            amountPaise: input.amountPaise,
            method: input.method,
            reference,
            adminUserId,
            idempotencyKey
          }
        });
        const paid = await tx.payment.updateMany({
          where: {
            id: order.payment.id,
            providerPaymentId: null,
            status: { in: [PaymentStatus.CAPTURED, PaymentStatus.PARTIALLY_REFUNDED] },
            refundOwedPaise: { gte: input.amountPaise }
          },
          data: {
            refundOwedPaise: { decrement: input.amountPaise },
            refundedAmountPaise: { increment: input.amountPaise }
          }
        });
        if (paid.count === 0) {
          throw new AppError(
            ERROR_CODES.CONFLICT,
            'That is more than is still owed on this order. Reload the order to see the current amount.',
            409
          );
        }

        const payment = await tx.payment.findUniqueOrThrow({ where: { id: order.payment.id } });
        const isFullyRefunded = payment.refundedAmountPaise >= payment.amount;
        await tx.payment.update({
          where: { id: payment.id },
          data: {
            status: isFullyRefunded ? PaymentStatus.REFUNDED : PaymentStatus.PARTIALLY_REFUNDED,
            ...(payment.refundOwedPaise === 0 ? { refundOwedSince: null } : {})
          }
        });

        const closesOrder = isFullyRefunded && canTransitionOrder(order.status, OrderStatus.REFUNDED);
        if (closesOrder) {
          await this.updateOrderStatusWithCas({
            tx,
            orderId,
            fromStatus: order.status,
            toStatus: OrderStatus.REFUNDED
          });
          await releaseCouponUsageForOrder(tx, orderId);
        }
        await tx.orderStatusHistory.create({
          data: {
            orderId,
            fromStatus: order.status,
            toStatus: closesOrder ? OrderStatus.REFUNDED : order.status,
            triggeredBy: 'ADMIN',
            note: `${REFUND_NOTE.paidOutside} (${input.amountPaise} paise) by ${input.method.replace(/_/g, ' ').toLowerCase()} — ref ${reference} [admin:${adminUserId}]`
          }
        });
        // A note for a return credits the returned items at their own tax rate.
        const refundedReturns = await tx.returnRequest.findMany({
          where: { orderId, status: 'REFUNDED' },
          select: { id: true, items: true }
        });
        const returnRequestId = findReturnPaidBy(input, payment, refundedReturns);
        await tx.outboxMessage.create({
          data: {
            queueName: 'orderProcessing',
            jobName: 'generate-credit-note',
            payload: {
              orderId,
              reason: `Refund processed (${input.amountPaise} paise)`,
              refundAmountPaise: input.amountPaise,
              ...(returnRequestId ? { returnRequestId } : {}),
              // Same field the gateway path uses: it is what keeps one note per refund.
              providerRefundId: `manual-${record.id}`
            },
            jobId: `generate-credit-note-${orderId}-manual-${record.id}`
          }
        });
      });
    } catch (error) {
      // Two identical requests raced: the loser reports the winner's result.
      if (
        error instanceof Prisma.PrismaClientKnownRequestError &&
        error.code === 'P2002' &&
        (await replay())
      ) {
        return this.adminGetOrderById(orderId);
      }
      throw error;
    }
    return this.adminGetOrderById(orderId);
  }

  async adminCancelOrder(orderId: string, input?: CancelOrderInput) {
    const updatedOrder = await this.fastify.prisma.$transaction(
      (tx) => this.cancelOrderByAdmin(tx, orderId, input?.reason),
      STOCK_LOCK_TRANSACTION
    );

    await this.invalidateProductsListCacheAfterCommit({ orderId: updatedOrder.id, cause: 'admin-cancel' });
    return this.serializeOrder(updatedOrder);
  }

  /** Everything an admin cancellation does, for the cancel route and the status route alike. */
  private async cancelOrderByAdmin(tx: Prisma.TransactionClient, orderId: string, reason?: string) {
    const cancelReason = reason?.trim();
    // Lock first: an item edit committing in between would make this return the old quantity.
    await lockOrderRow(tx, orderId);
    const existing = await tx.order.findUnique({
      where: { id: orderId },
      include: {
        payment: true,
        shipment: true,
        creditNotes: ORDER_CREDIT_NOTES,
        statusHistory: {
          orderBy: { createdAt: 'desc' }
        },
        items: {
          select: {
            variantId: true,
            quantity: true
          }
        },
        user: {
          select: {
            email: true,
            phone: true
          }
        }
      }
    });

    if (!existing) {
      throw new AppError(ERROR_CODES.NOT_FOUND, 'Order not found', 404);
    }

    // Admin may cancel up to and including SHIPPED (in transit). Once the parcel is
    // OUT_FOR_DELIVERY it can no longer be recalled, so cancellation stops there.
    // For SHIPPED orders, queueShipmentCancellation cancels the AWB with the carrier
    // (Delhivery/Shiprocket initiate RTO server-side when the parcel is already picked up).
    const cancellableStatuses: ReadonlyArray<OrderStatus> = [
      OrderStatus.CONFIRMED,
      OrderStatus.PROCESSING,
      OrderStatus.SHIPPED
    ];
    if (!cancellableStatuses.includes(existing.status)) {
      throw new AppError(
        ERROR_CODES.INVALID_STATUS_TRANSITION,
        'Order cannot be cancelled at current status',
        409
      );
    }

    const shouldRefund =
      existing.payment?.status === PaymentStatus.CAPTURED ||
      existing.payment?.status === PaymentStatus.PARTIALLY_REFUNDED;
    const nextOrderStatus = OrderStatus.CANCELLED;
    if (!canTransitionOrder(existing.status, nextOrderStatus)) {
      throw new AppError(
        ERROR_CODES.INVALID_STATUS_TRANSITION,
        'Order cannot be cancelled at current status',
        409
      );
    }

    if (shouldRefund) {
      if (!existing.payment?.providerPaymentId) {
        throw new AppError(ERROR_CODES.CONFLICT, 'Missing provider payment id for refund', 409);
      }
      // Always the whole remaining balance: a cancelled order owes all of it (refund-owed.ts).
      await this.writeOutboxMessage(
        tx,
        'refunds',
        'initiate-razorpay-refund',
        {
          orderId: existing.id,
          reason: cancelReason || 'Order cancelled and refunded by admin',
          initiatedBy: 'ADMIN',
          sourceStatus: OrderStatus.CANCELLED
        },
        `initiate-razorpay-refund:${existing.id}:full:cancelled`
      );
    }

    await this.updateOrderStatusWithCas({
      tx,
      orderId: existing.id,
      fromStatus: existing.status,
      toStatus: nextOrderStatus
    });

    await tx.orderStatusHistory.create({
      data: {
        orderId: existing.id,
        fromStatus: existing.status,
        toStatus: nextOrderStatus,
        triggeredBy: 'ADMIN',
        // What the admin typed is for the admin history only (customerHistoryNote).
        note:
          cancelReason && !cancelReason.startsWith(CANCELLED_BY_ADMIN_NOTE)
            ? `${CANCELLED_BY_ADMIN_NOTE}: ${cancelReason}`
            : cancelReason || CANCELLED_BY_ADMIN_NOTE
      }
    });

    await restoreOrderInventoryOnCancel(
      tx,
      {
        id: existing.id,
        paymentMode: existing.paymentMode,
        items: existing.items,
        statusHistory: existing.statusHistory
      },
      {
        actor: { type: 'ADMIN' },
        reason: `Restocked by admin cancellation of order ${existing.orderNumber}`
      }
    );

    await releaseCouponUsageForOrder(tx, existing.id);

    const cancelled = await tx.order.findUniqueOrThrow({
      where: { id: existing.id },
      include: {
        user: {
          select: {
            email: true,
            phone: true
          }
        },
        items: true,
        payment: true,
        invoice: {
          select: {
            invoiceNumber: true,
            pdfUrl: true,
            issuedAt: true
          }
        },
        shipment: {
          include: {
            events: {
              orderBy: { occurredAt: 'desc' }
            }
          }
        },
        creditNotes: ORDER_CREDIT_NOTES,
        statusHistory: {
          orderBy: { createdAt: 'desc' }
        }
      }
    });
    await this.queueOrderCancelledMessage(tx, cancelled);
    await this.queueShipmentCancellation(tx, cancelled.id, cancelled.shipment);
    return cancelled;
  }

  async adminRetriggerNotification(orderId: string, input: AdminRetriggerNotificationInput) {
    const order = await this.fastify.prisma.order.findUnique({
      where: { id: orderId },
      select: {
        id: true,
        orderNumber: true,
        status: true,
        deliveryEnabled: true,
        selectedShippingProvider: true,
        user: {
          select: {
            email: true,
            phone: true
          }
        },
        shipment: {
          select: {
            awbNumber: true,
            trackingUrl: true
          }
        }
      }
    });

    if (!order) {
      throw new AppError(ERROR_CODES.NOT_FOUND, 'Order not found', 404);
    }
    const isLocalDeliveryOrder =
      ((order as Record<string, unknown>)['selectedShippingProvider'] as string | null) === 'LOCAL';

    // No explicit template → derive it from the order's CURRENT status, so
    // "Resend notification" always tells the customer where the order stands
    // right now (not a stale OrderConfirmed for an already-shipped order).
    const statusToTemplate: Record<string, NonNullable<AdminRetriggerNotificationInput['template']>> = {
      CONFIRMED: 'OrderConfirmed',
      PROCESSING: 'OrderConfirmed',
      // Local orders swap to the courier-free variant below.
      SHIPPED: 'OrderShipped',
      OUT_FOR_DELIVERY: 'OutForDelivery',
      DELIVERED: 'OrderDelivered',
      CANCELLED: 'OrderCancelled',
      PAYMENT_FAILED: 'PaymentFailed'
    };
    let template = input.template ?? statusToTemplate[order.status];
    if (!template) {
      throw new AppError(
        ERROR_CODES.CONFLICT,
        `No message fits an order in status ${order.status}, so nothing was sent.`,
        409
      );
    }
    if (
      template === 'OrderShipped' ||
      template === 'OutForDelivery' ||
      template === 'LocalOrderOutForDelivery' ||
      template === 'OrderDelivered'
    ) {
      this.assertOrderHasDelivery(
        order,
        'This order was placed without delivery, so no shipping or delivery message can be sent for it.'
      );
    }
    if (isLocalDeliveryOrder && (template === 'OrderShipped' || template === 'OutForDelivery')) {
      // Merchant-fulfilled local delivery: no courier, no AWB, no tracking link —
      // use the local wording instead of the courier templates.
      template = 'LocalOrderOutForDelivery';
    }

    // Shipped/OFD templates render AWB + tracking link when available.
    const notificationData: Record<string, string | boolean> = {
      orderId: order.id,
      orderNumber: order.orderNumber,
      // Selects the order-confirmed wording that promises no dispatch or tracking.
      ...(orderHasDelivery(order) ? {} : { deliveryEnabled: false }),
      ...(order.shipment?.awbNumber ? { awb: order.shipment.awbNumber } : {}),
      ...(order.shipment?.trackingUrl ? { trackingUrl: order.shipment.trackingUrl } : {})
    };

    const email = order.user?.email ?? null;
    const phone = order.user?.phone ?? null;
    // "Resend" is an explicit, operator-initiated action that must ALWAYS deliver —
    // even if the same status template already went out automatically. A status-scoped
    // jobId (`notifications:email:<id>:<template>`) would be deduped by BullMQ against
    // the earlier send and silently no-op. Append a per-invocation token so every
    // resend is a fresh job. Accidental double-clicks are still absorbed upstream by
    // the route's idempotency-key preHandler.
    const resendToken = `resend-${Date.now().toString(36)}`;

    const { channels } = input;
    if (!channels) {
      // The channels the store chose for this message. The worker skips one the customer has no
      // address for, so say it now when none is left.
      if (!email && !phone) {
        throw new AppError(ERROR_CODES.VALIDATION_ERROR, 'This customer has no email address or phone number', 400);
      }
      const unreachable = await whyMessageCannotReachCustomer(this.fastify.prisma, template, { email, phone });
      if (unreachable) {
        throw new AppError(ERROR_CODES.CONFLICT, unreachable, 409);
      }
      await this.enqueueOutboxMessage(
        'notifications',
        'send-primary',
        { ...(email ? { email } : {}), ...(phone ? { phone } : {}), template, data: notificationData },
        `notifications:primary:${order.id}:${template}:${resendToken}`
      );
      return { orderId: order.id, template, channels: [], queuedJobs: 1 };
    }

    const notificationFlags = await this.settingsService.resolveNotificationFlags();
    let queuedJobs = 0;

    if (channels.includes('EMAIL')) {
      if (!email) {
        throw new AppError(
          ERROR_CODES.VALIDATION_ERROR,
          'Customer email is required for EMAIL channel',
          400
        );
      }
      await this.enqueueOutboxMessage(
        'notifications',
        'send-email',
        {
          to: email,
          template,
          data: notificationData
        },
        `notifications:email:${order.id}:${template}:${resendToken}`
      );
      queuedJobs += 1;
    }

    if (channels.includes('SMS')) {
      if (!phone) {
        throw new AppError(
          ERROR_CODES.VALIDATION_ERROR,
          'Customer phone is required for SMS channel',
          400
        );
      }
      await this.enqueueOutboxMessage(
        'notifications',
        'send-sms',
        {
          phone,
          template,
          data: notificationData
        },
        `notifications:sms:${order.id}:${template}:${resendToken}`
      );
      queuedJobs += 1;
    }

    if (channels.includes('WHATSAPP')) {
      if (!notificationFlags.whatsappEnabled) {
        throw new AppError(
          ERROR_CODES.VALIDATION_ERROR,
          'WhatsApp notifications are disabled',
          400
        );
      }
      if (!phone) {
        throw new AppError(
          ERROR_CODES.VALIDATION_ERROR,
          'Customer phone is required for WHATSAPP channel',
          400
        );
      }
      await this.enqueueOutboxMessage(
        'notifications',
        'send-whatsapp',
        {
          phone,
          template,
          data: notificationData
        },
        `notifications:whatsapp:${order.id}:${template}:${resendToken}`
      );
      queuedJobs += 1;
    }

    return {
      orderId: order.id,
      template,
      channels,
      queuedJobs
    };
  }

  private async enqueueOrderCancelledNotifications(
    orderId: string,
    email: string | null,
    phone: string | null
  ) {
    try {
      if (!email && !phone) {
        return;
      }
      const order = await this.fastify.prisma.order.findUnique({
        where: { id: orderId },
        select: { orderNumber: true }
      });
      await this.enqueueOutboxMessage(
        'notifications',
        'send-primary',
        {
          email,
          phone,
          template: 'OrderCancelled',
          // orderNumber → human-readable ref in the message body (not the UUID).
          data: { orderId, orderNumber: order?.orderNumber ?? orderId }
        },
        `notifications:primary:${orderId}:OrderCancelled`
      );
    } catch (error) {
      await sendTechnicalFailureAlert({
        prisma: this.fastify.prisma,
        template: 'OrderCancelled',
        channel: 'UNKNOWN',
        recipient: email ?? phone ?? 'customer-contact-missing',
        errorMessage: error instanceof Error ? error.message : 'Unknown notification enqueue error',
        failureStage: 'QUEUE_ENQUEUE',
        domain: 'orders',
        component: 'enqueue-order-cancelled-notifications',
        queueName: 'notifications',
        jobName: 'send-primary'
      });
      this.fastify.log.error(
        {
          orderId,
          error: error instanceof Error ? error.message : 'Unknown notification enqueue error'
        },
        'Failed to enqueue order cancellation notifications'
      );
    }
  }

  /**
   * The coupon a checkout actually uses. A FREE_SHIPPING coupon left on the cart from before
   * the delivery switch went off is ignored: it is worth nothing with no delivery charge, and
   * it must neither block the checkout nor burn one of the customer's uses.
   */
  private resolveCheckoutCoupon(
    coupon: Coupon | null,
    couponsEnabled: boolean,
    deliveryEnabled: boolean
  ): Coupon | null {
    if (!couponsEnabled || (!deliveryEnabled && coupon?.type === CouponType.FREE_SHIPPING)) {
      return null;
    }
    return coupon;
  }

  private async validateOrderCoupon(
    coupon: Coupon,
    subtotal: number,
    userId: string,
    items: Array<{
      priceSnapshot: number;
      quantity: number;
      variant: { productId: string; product: { categoryId: string } };
    }>,
    client: CouponLimitClient = this.fastify.prisma
  ) {
    if (!coupon.isActive) {
      throw new AppError(ERROR_CODES.NOT_FOUND, 'Coupon not found', 404);
    }

    if (coupon.type === CouponType.BUY_X_GET_Y) {
      throw new AppError(
        ERROR_CODES.VALIDATION_ERROR,
        'Coupon type BUY_X_GET_Y is deferred and not supported in this release',
        400
      );
    }

    const now = new Date();
    if (coupon.validFrom > now || (coupon.validUntil && coupon.validUntil < now)) {
      throw new AppError(ERROR_CODES.COUPON_EXPIRED, 'Coupon has expired', 400);
    }
    if (subtotal < coupon.minOrderPaise) {
      throw new AppError(
        ERROR_CODES.VALIDATION_ERROR,
        'Cart total does not meet coupon minimum order value',
        400
      );
    }

    const scopedSubtotal = this.resolveCouponEligibleSubtotal(coupon, items);
    if (this.hasCouponScope(coupon) && scopedSubtotal <= 0) {
      throw new AppError(
        ERROR_CODES.VALIDATION_ERROR,
        'Coupon is not applicable to cart items',
        400
      );
    }

    await assertCouponWithinUsageLimits(client, coupon, userId);
  }

  private calculateOrderDiscount(
    subtotal: number,
    coupon: Coupon | null,
    items: Array<{
      priceSnapshot: number;
      quantity: number;
      variant: { productId: string; product: { categoryId: string } };
    }>
  ): number {
    if (!coupon) {
      return 0;
    }

    const eligibleSubtotal = this.resolveCouponEligibleSubtotal(coupon, items);
    const baseSubtotal = this.hasCouponScope(coupon) ? eligibleSubtotal : subtotal;
    if (baseSubtotal <= 0) {
      return 0;
    }

    if (coupon.type === 'PERCENTAGE_OFF') {
      // Defensive: write-side validation (coupons.service assertCouponValueWithinTypeBounds)
      // cannot repair rows a client database already holds. A stored percentage above the cap
      // — typically a paise amount typed into the percent field — would otherwise clamp to the
      // whole subtotal and give the order away. Clamp, and shout about it: a silently corrected
      // discount is how this stays unnoticed for months.
      //
      // This is the SECOND apply site: cart.service.calculateDiscount previews the discount,
      // this one writes the order total. Both clamp through the same shared helper so the two
      // can never drift apart on the number.
      const { percentage, clamped } = clampStoredCouponPercentage(coupon.value);
      if (clamped) {
        this.fastify.log?.error(
          {
            couponId: coupon.id,
            couponCode: coupon.code,
            storedValue: coupon.value,
            appliedPercentage: percentage,
            maxPercentage: MAX_COUPON_PERCENTAGE
          },
          'calculateOrderDiscount: PERCENTAGE_OFF coupon has a stored value above the percentage cap — clamped. Fix the coupon: a percentage value is 0-99, a fixed amount needs type FLAT_AMOUNT_OFF.'
        );
      }
      return Math.min(Math.floor((baseSubtotal * percentage) / 100), baseSubtotal);
    }

    if (coupon.type === 'FLAT_AMOUNT_OFF') {
      return Math.min(coupon.value, baseSubtotal);
    }

    return 0;
  }

  private resolveCouponEligibleSubtotal(
    coupon: Coupon,
    items: Array<{
      priceSnapshot: number;
      quantity: number;
      variant: { productId: string; product: { categoryId: string } };
    }>
  ) {
    const scope = parseCouponScope(coupon.applicableTo);
    return items.reduce((sum, item) => {
      const covered = couponScopeCoversLine(scope, {
        productId: item.variant.productId,
        categoryId: item.variant.product.categoryId
      });
      return covered ? sum + item.priceSnapshot * item.quantity : sum;
    }, 0);
  }

  private hasCouponScope(coupon: Coupon) {
    return parseCouponScope(coupon.applicableTo) !== null;
  }

  private async enqueueAnalyticsEvent(
    eventType: AnalyticsEventType,
    sessionId: string,
    userId: string,
    payload: Record<string, unknown>
  ) {
    try {
      await this.enqueueOutboxMessage(
        'analytics',
        'record-event',
        {
          eventType,
          sessionId,
          userId,
          payload,
          occurredAt: new Date().toISOString()
        },
        `analytics:${eventType}:${sessionId}`
      );
    } catch (error) {
      await sendTechnicalFailureAlert({
        prisma: this.fastify.prisma,
        template: eventType,
        channel: 'UNKNOWN',
        recipient: sessionId,
        errorMessage: error instanceof Error ? error.message : 'Unknown analytics enqueue error',
        failureStage: 'QUEUE_ENQUEUE',
        domain: 'analytics',
        component: 'orders-service',
        queueName: 'analytics',
        jobName: 'record-event'
      });
      this.fastify.log.error(
        {
          eventType,
          sessionFingerprint: this.fingerprintIdentifier(sessionId),
          userFingerprint: this.fingerprintIdentifier(userId),
          error: error instanceof Error ? error.message : 'Unknown analytics enqueue error'
        },
        'Failed to enqueue analytics event'
      );
    }
  }

  /** The customer's message about a cancelled order, saved together with the cancellation. */
  private async queueOrderCancelledMessage(
    tx: Prisma.TransactionClient,
    order: { id: string; orderNumber: string; user: { email: string | null; phone: string | null } | null }
  ): Promise<void> {
    const email = order.user?.email ?? null;
    const phone = order.user?.phone ?? null;
    if (!email && !phone) {
      return;
    }
    await this.writeOutboxMessage(
      tx,
      'notifications',
      'send-primary',
      {
        email,
        phone,
        template: 'OrderCancelled',
        // orderNumber → human-readable ref in the message body (not the UUID).
        data: { orderId: order.id, orderNumber: order.orderNumber }
      },
      `notifications:primary:${order.id}:OrderCancelled`
    );
  }

  /** Asks the courier to stop the parcel of a cancelled order, saved together with the cancellation. */
  private async queueShipmentCancellation(
    tx: Prisma.TransactionClient,
    orderId: string,
    shipment: { awbNumber: string | null; status: string } | null | undefined
  ): Promise<void> {
    const awbNumber = shipment?.awbNumber?.trim();
    if (!awbNumber) {
      return;
    }
    // Nothing left to cancel at the courier. The RTO cases matter: "parcel came back, cancel the
    // order to refund it" is the normal way to close them, and the courier would only refuse.
    if (['CANCELLED', 'DELIVERED', 'RTO_INITIATED', 'RTO_DELIVERED'].includes(shipment?.status ?? '')) {
      return;
    }
    // No fixed job id: BullMQ drops a second add with the id of a completed (24 h) or failed
    // (7 d) job, so a cancel after an earlier failure, or of a re-shipped parcel, never
    // reached the courier. The worker skips an AWB that is already cancelled.
    await this.writeOutboxMessage(tx, 'shipping', 'cancel-shipment', { orderId, awbNumber });
  }

  /**
   * Writes a job's outbox row in the caller's transaction, so the change and its jobs are saved
   * together or not at all. An error is the caller's: nothing may be read or sent in between.
   */
  private async writeOutboxMessage(
    tx: Pick<Prisma.TransactionClient, 'outboxMessage'>,
    queueName: OutboxQueueName,
    jobName: string,
    payload: Record<string, unknown>,
    jobId?: string
  ): Promise<void> {
    await tx.outboxMessage.create({
      data: {
        queueName,
        jobName,
        payload: payload as Prisma.InputJsonValue,
        // BullMQ does not allow colons in jobIds. Sanitize by replacing with hyphens.
        ...(jobId ? { jobId: jobId.replace(/:/g, '-') } : {})
      }
    });
  }

  private async enqueueOutboxMessage(
    queueName: OutboxQueueName,
    jobName: string,
    payload: Record<string, unknown>,
    jobId?: string
  ): Promise<void> {
    try {
      // BullMQ does not allow colons in jobIds. Sanitize by replacing with hyphens.
      const sanitizedJobId = jobId ? jobId.replace(/:/g, '-') : undefined;

      const outboxDelegate = (this.fastify as { prisma?: PrismaClient }).prisma?.outboxMessage;
      if (outboxDelegate) {
        await outboxDelegate.create({
          data: {
            queueName,
            jobName,
            payload: payload as Prisma.InputJsonValue,
            ...(sanitizedJobId ? { jobId: sanitizedJobId } : {})
          }
        });
        return;
      }

      const queue = this.fastify.queues[queueName];
      await queue.add(jobName, payload, sanitizedJobId ? { jobId: sanitizedJobId } : undefined);
    } catch (error) {
      if (queueName === 'notifications') {
        await sendNotificationFailureAlert({
          prisma: this.fastify.prisma,
          template: this.resolveNotificationTemplateName(payload),
          channel: this.resolveNotificationFailureChannel(jobName),
          recipient: this.resolveNotificationRecipient(payload),
          errorMessage:
            error instanceof Error ? error.message : 'Unknown notification enqueue error',
          failureStage: 'QUEUE_ENQUEUE',
          queueName,
          jobName,
          ...(jobId ? { jobId } : {})
        });
      } else {
        await sendTechnicalFailureAlert({
          prisma: this.fastify.prisma,
          template: jobName,
          channel: 'UNKNOWN',
          recipient:
            (typeof payload['orderId'] === 'string' ? payload['orderId'] : undefined) ??
            (typeof payload['userId'] === 'string' ? payload['userId'] : undefined) ??
            (typeof payload['sessionId'] === 'string' ? payload['sessionId'] : undefined) ??
            'system-enqueue',
          errorMessage: error instanceof Error ? error.message : 'Unknown queue enqueue error',
          failureStage: 'QUEUE_ENQUEUE',
          domain: queueName,
          component: 'orders-enqueue-outbox',
          queueName,
          jobName,
          ...(jobId ? { jobId } : {})
        });
      }
      throw error;
    }
  }

  private resolveNotificationFailureChannel(jobName: string): NotificationFailureChannel {
    if (jobName === 'send-email') {
      return 'EMAIL';
    }
    if (jobName === 'send-sms') {
      return 'SMS';
    }
    if (jobName === 'send-whatsapp') {
      return 'WHATSAPP';
    }
    return 'UNKNOWN';
  }

  private resolveNotificationTemplateName(payload: Record<string, unknown>): string {
    const template = payload.template;
    if (typeof template === 'string' && template.trim().length > 0) {
      return template;
    }
    return 'UnknownTemplate';
  }

  private resolveNotificationRecipient(payload: Record<string, unknown>): string {
    const to = payload.to;
    if (typeof to === 'string' && to.trim().length > 0) {
      return to;
    }
    const email = payload.email;
    if (typeof email === 'string' && email.trim().length > 0) {
      return email;
    }
    const phone = payload.phone;
    if (typeof phone === 'string' && phone.trim().length > 0) {
      return phone;
    }
    return 'unknown-recipient';
  }

  private async isRecordedUnderAnotherKey(
    provider: 'razorpay',
    eventKey: string,
    payloadHash: string
  ): Promise<boolean> {
    const recorded = await (this.fastify as { prisma?: PrismaClient }).prisma?.webhookInboxEvent?.findFirst({
      where: { provider, payloadHash, eventKey: { not: eventKey }, status: { not: 'FAILED' } },
      select: { id: true }
    });
    return Boolean(recorded);
  }

  private async claimWebhookInboxEvent(
    provider: 'razorpay' | 'delhivery' | 'shiprocket',
    eventKey: string,
    payloadHash: string,
    eventName: string,
    redriveSpec: WebhookInboxRedriveSpec
  ): Promise<'claimed' | 'duplicate'> {
    const inboxDelegate = (this.fastify as { prisma?: PrismaClient }).prisma?.webhookInboxEvent;
    if (!inboxDelegate) {
      return 'claimed';
    }

    // Atomic path 1: try to create (succeeds if no existing record)
    try {
      await inboxDelegate.create({
        data: {
          provider,
          eventKey,
          payloadHash,
          eventName,
          status: 'PROCESSING',
          redriveSpec: redriveSpec as unknown as Prisma.InputJsonValue,
          reclaimAttempts: 0
        }
      });
      return 'claimed';
    } catch (error) {
      // If not a unique constraint violation, rethrow
      const isUniqueViolation =
        error instanceof Error &&
        (error.message.includes('Unique constraint failed') ||
          error.message.includes('P2002') ||
          (error as unknown as Record<string, unknown>).code === 'P2002');
      if (!isUniqueViolation) {
        throw error;
      }
    }

    // Record exists (created concurrently). Atomic path 2: try to claim a FAILED record.
    const updateResult = await inboxDelegate.updateMany({
      where: {
        provider,
        eventKey,
        status: 'FAILED'
      },
      data: {
        status: 'PROCESSING',
        lastError: null,
        // A fresh delivery of a FAILED event: refresh what the sweep would re-drive
        // and give it a full set of reclaim attempts.
        redriveSpec: redriveSpec as unknown as Prisma.InputJsonValue,
        reclaimAttempts: 0
      }
    });

    if (updateResult.count > 0) {
      return 'claimed';
    }

    // Not FAILED - verify payload hash matches, then return duplicate
    const existing = await inboxDelegate.findUnique({
      where: {
        provider_eventKey: {
          provider,
          eventKey
        }
      }
    });

    if (existing && existing.payloadHash !== payloadHash) {
      throw new AppError(ERROR_CODES.CONFLICT, 'Webhook payload mismatch for dedupe key', 409);
    }

    return 'duplicate';
  }

  private async markWebhookInboxEvent(
    provider: 'razorpay' | 'delhivery' | 'shiprocket',
    eventKey: string,
    status: 'ENQUEUED' | 'PROCESSED' | 'FAILED',
    lastError?: string
  ): Promise<void> {
    const inboxDelegate = (this.fastify as { prisma?: PrismaClient }).prisma?.webhookInboxEvent;
    if (!inboxDelegate) {
      return;
    }

    await inboxDelegate.update({
      where: {
        provider_eventKey: {
          provider,
          eventKey
        }
      },
      data: {
        status,
        ...(status === 'ENQUEUED' ? { enqueuedAt: new Date() } : {}),
        ...(status === 'PROCESSED' ? { processedAt: new Date() } : {}),
        ...(lastError ? { lastError } : {})
      }
    });
  }

  async retryPayment(userId: string, orderId: string, opts?: { clientIp?: string }) {
    const order = await this.fastify.prisma.order.findFirst({
      where: { id: orderId, userId },
      include: { payment: true }
    });
    if (!order) {
      throw new AppError(ERROR_CODES.NOT_FOUND, 'Order not found', 404);
    }
    if (
      order.status !== OrderStatus.PAYMENT_FAILED &&
      order.status !== OrderStatus.PENDING_PAYMENT
    ) {
      throw new AppError(
        ERROR_CODES.INVALID_STATUS_TRANSITION,
        'Payment retry is only allowed for failed or pending payment orders',
        409
      );
    }
    if ((order as Record<string, unknown>)['paymentMode'] === 'COD') {
      throw new AppError(
        ERROR_CODES.VALIDATION_ERROR,
        'COD orders do not require payment retry',
        400
      );
    }
    this.assertNotPaidYet(order.payment);

    // Before anything changes: an order that can no longer be fulfilled must not be paid for,
    // only to be cancelled and refunded after capture.
    await this.restoreCheckoutReservationsForOrder(userId, orderId);

    if (order.status === OrderStatus.PAYMENT_FAILED) {
      await this.fastify.prisma.$transaction(async (tx) => {
        const transitioned = await tx.order.updateMany({
          where: {
            id: orderId,
            userId,
            status: OrderStatus.PAYMENT_FAILED
          },
          data: {
            status: OrderStatus.PENDING_PAYMENT
          }
        });
        if (transitioned.count === 0) {
          throw new AppError(
            ERROR_CODES.INVALID_STATUS_TRANSITION,
            'Order is no longer eligible for payment retry',
            409
          );
        }
        await tx.orderStatusHistory.create({
          data: {
            orderId,
            fromStatus: OrderStatus.PAYMENT_FAILED,
            toStatus: OrderStatus.PENDING_PAYMENT,
            triggeredBy: 'CUSTOMER',
            note: 'Payment retry requested'
          }
        });
      });
    } else {
      // The hourly check cancels an unpaid order 30 minutes after its last change; this is one.
      await this.fastify.prisma.order.updateMany({
        where: { id: orderId, userId, status: OrderStatus.PENDING_PAYMENT },
        data: { updatedAt: new Date() }
      });
    }

    return this.initiatePayment(userId, { orderId }, opts);
  }

  /**
   * Hold the stock of an unpaid order again, on top of whatever the customer's cart holds now.
   * Refuses when the stock or the coupon is gone, before the customer pays.
   */
  private async restoreCheckoutReservationsForOrder(userId: string, orderId: string): Promise<void> {
    const order = await this.fastify.prisma.order.findFirst({
      where: { id: orderId, userId },
      select: {
        coupons: { select: { id: true, usesCount: true, maxUsesTotal: true, maxUsesPerUser: true } },
        items: { select: { variantId: true, quantity: true } }
      }
    });
    if (!order || order.items.length === 0) {
      return;
    }
    for (const coupon of order.coupons) {
      await assertCouponWithinUsageLimits(this.fastify.prisma, coupon, userId, orderId);
    }

    const cart = await this.fastify.prisma.cart.findFirst({
      where: { userId },
      select: { id: true, items: { select: { variantId: true, quantity: true } } }
    });
    if (!cart) {
      return;
    }

    const orderedByVariant = new Map<string, number>();
    for (const item of order.items) {
      orderedByVariant.set(item.variantId, (orderedByVariant.get(item.variantId) ?? 0) + item.quantity);
    }
    await this.holdStockForCheckout(
      cart.id,
      [...orderedByVariant].map(([variantId, ordered]) => ({
        variantId,
        needed: ordered,
        // One row holds both the order and the units still in the cart, so replacing the cart's
        // hold with the order quantity alone would put the shopper's own cart units back on sale.
        quantity: ordered + (cart.items.find((item) => item.variantId === variantId)?.quantity ?? 0)
      }))
    );
  }

  /**
   * Hold stock on a cart for the 30 minutes a checkout session or payment retry stays payable.
   * Holds up to `quantity` and refuses when fewer than `needed` are free. The stock rows stay
   * locked from the check to the hold, so two checkouts cannot both hold the last unit.
   */
  private async holdStockForCheckout(
    cartId: string,
    holds: Array<{ variantId: string; needed: number; quantity: number }>
  ): Promise<void> {
    await this.fastify.prisma.$transaction(async (tx) => {
      await lockInventoryRows(tx, holds.map(({ variantId }) => variantId));
      const expiresAt = new Date(Date.now() + 30 * 60 * 1000);
      for (const { variantId, needed, quantity } of holds) {
        const inventory = await tx.inventory.findUnique({ where: { variantId }, select: { quantity: true } });
        const heldElsewhere = await tx.cartReservation.aggregate({
          where: { variantId, cartId: { not: cartId }, expiresAt: { gt: new Date() } },
          _sum: { quantity: true }
        });
        const available = (inventory?.quantity ?? 0) - (heldElsewhere._sum.quantity ?? 0);
        if (available < needed) {
          throw new AppError(ERROR_CODES.INSUFFICIENT_STOCK, `Insufficient stock for variant ${variantId}`, 422);
        }
        const held = Math.min(quantity, available);
        await tx.cartReservation.upsert({
          where: { cartId_variantId: { cartId, variantId } },
          create: { cartId, variantId, quantity: held, expiresAt },
          update: { quantity: held, expiresAt }
        });
      }
    }, STOCK_LOCK_TRANSACTION);
  }

  async createReturnRequest(
    userId: string,
    orderId: string,
    input: {
      items: Array<{ orderItemId: string; quantity: number; reason?: string }>;
      reason: string;
    }
  ) {
    // Merchant kill-switch (Admin → Settings → Store Policies). Checked server-side so a stale
    // or hand-crafted client can never open returns while the merchant has them off.
    const returnSettings = await this.fastify.prisma.storeSettings.findUnique({
      where: { singletonKey: 'default' },
      select: { returnsEnabled: true }
    });
    if (returnSettings && returnSettings.returnsEnabled === false) {
      throw new AppError(
        ERROR_CODES.VALIDATION_ERROR,
        'Returns are currently not accepted by this store. Please contact support for help with your order.',
        400
      );
    }

    const returnRequest = await this.fastify.prisma.$transaction(async (tx) => {
      // One at a time per order: two simultaneous requests would both see no earlier return.
      await lockOrderRow(tx, orderId);
      const order = await tx.order.findFirst({
        where: { id: orderId, userId },
        include: { items: true, payment: true }
      });
      if (!order) {
        throw new AppError(ERROR_CODES.NOT_FOUND, 'Order not found', 404);
      }
      this.assertOrderHasDelivery(
        order,
        'Return requests are not available for this order. Please contact the store for help.'
      );
      if (order.status !== OrderStatus.DELIVERED) {
        throw new AppError(
          ERROR_CODES.INVALID_STATUS_TRANSITION,
          'Return requests can only be created for delivered orders',
          409
        );
      }

      // One open return per order: block a new request while an earlier one is still in flight
      // (REQUESTED/APPROVED/PICKED_UP). A REJECTED request may be retried; REFUNDED is settled —
      // a second return for other items is legitimate only after the first fully closes.
      const openReturn = await tx.returnRequest.findFirst({
        where: { orderId, status: { in: ['REQUESTED', 'APPROVED', 'PICKED_UP'] } },
        select: { id: true, status: true }
      });
      if (openReturn) {
        throw new AppError(
          ERROR_CODES.CONFLICT,
          'A return request for this order is already in progress. You can track it from the order page.',
          409
        );
      }

      // Units that already came back and were refunded cannot be returned a second time.
      const settledReturns = await tx.returnRequest.findMany({
        where: { orderId, status: 'REFUNDED' },
        select: { items: true }
      });
      const returnable = returnableQuantities(order.items, settledReturns);

      for (const reqItem of input.items) {
        const orderItem = order.items.find((oi) => oi.id === reqItem.orderItemId);
        if (!orderItem) {
          throw new AppError(
            ERROR_CODES.NOT_FOUND,
            `Order item ${reqItem.orderItemId} not found`,
            404
          );
        }
        const canReturn = returnable.get(orderItem.id) ?? 0;
        const left = canReturn - reqItem.quantity;
        returnable.set(orderItem.id, left);
        if (reqItem.quantity <= 0 || left < 0) {
          throw new AppError(
            ERROR_CODES.VALIDATION_ERROR,
            `You cannot return ${reqItem.quantity} of ${orderItem.productName}. ${
              canReturn > 0 ? `${canReturn} can still be returned.` : 'It was already returned.'
            }`,
            400
          );
        }
      }

      return (await tx.returnRequest.create({
        data: {
          orderId,
          userId,
          items: input.items,
          reason: input.reason,
          status: 'REQUESTED'
        }
      })) as { id: string; orderId: string; status: string; reason: string; createdAt: Date };
    });

    return {
      id: returnRequest.id,
      orderId: returnRequest.orderId,
      status: returnRequest.status,
      reason: returnRequest.reason,
      createdAt: returnRequest.createdAt.toISOString()
    };
  }

  /**
   * Valid return-request lifecycle. REJECTED and REFUNDED are terminal; the forward path is
   * REQUESTED → APPROVED → PICKED_UP → REFUNDED, with REJECTED available until pickup.
   */
  private static readonly RETURN_STATUS_TRANSITIONS: Record<string, string[]> = {
    REQUESTED: ['APPROVED', 'REJECTED'],
    APPROVED: ['PICKED_UP', 'REJECTED'],
    PICKED_UP: ['REFUNDED'],
    REJECTED: [],
    REFUNDED: []
  };

  /**
   * The lifecycle stage at which returned goods go back on the shelf.
   *
   * `PICKED_UP` only means the courier collected the parcel from the customer — the units
   * are in transit and not yet inspected, so advertising them as sellable would oversell.
   * `REFUNDED` is reached by the merchant once the goods are back and accepted (the
   * customer-facing copy for `PICKED_UP` says the refund follows "once they are checked"),
   * and it is terminal, so exactly one transition enters it.
   */
  private static readonly RETURN_RESTOCK_STATUS: ReturnRequestStatus = 'REFUNDED';

  /**
   * Resolve a return request's `items` JSON into per-variant restock quantities.
   *
   * Returns are line-level with partial quantities (`{ orderItemId, quantity }`), so only the
   * quantities actually returned go back on the shelf. Quantities are clamped to the ordered
   * quantity and summed per variant, because two order lines can point at the same variant
   * and one movement key per variant is what keeps the restock idempotent.
   */
  private async resolveReturnRestockQuantities(
    tx: Prisma.TransactionClient,
    rawItems: unknown
  ): Promise<Map<string, number>> {
    const lines = Array.isArray(rawItems) ? rawItems : [];
    const requested = new Map<string, number>();
    for (const line of lines) {
      if (!line || typeof line !== 'object') {
        continue;
      }
      const { orderItemId, quantity } = line as { orderItemId?: unknown; quantity?: unknown };
      if (typeof orderItemId !== 'string' || typeof quantity !== 'number' || !Number.isFinite(quantity)) {
        continue;
      }
      const qty = Math.trunc(quantity);
      if (qty <= 0) {
        continue;
      }
      requested.set(orderItemId, (requested.get(orderItemId) ?? 0) + qty);
    }

    const perVariant = new Map<string, number>();
    if (requested.size === 0) {
      return perVariant;
    }

    const orderItems = await tx.orderItem.findMany({
      where: { id: { in: [...requested.keys()] } },
      select: { id: true, variantId: true, quantity: true }
    });

    for (const orderItem of orderItems) {
      const capped = Math.min(requested.get(orderItem.id) ?? 0, orderItem.quantity);
      if (capped <= 0) {
        continue;
      }
      perVariant.set(orderItem.variantId, (perVariant.get(orderItem.variantId) ?? 0) + capped);
    }

    return perVariant;
  }

  /** Best-effort human label for the acting admin, denormalised into the stock ledger. */
  private async resolveAdminActorLabel(adminUserId: string): Promise<string> {
    try {
      const admin = await this.fastify.prisma.user?.findUnique({
        where: { id: adminUserId },
        select: { email: true }
      });
      if (admin?.email) {
        return admin.email;
      }
    } catch (error) {
      this.fastify.log?.warn({ err: error, adminUserId }, 'Failed to resolve admin label for stock ledger');
    }
    return `admin:${adminUserId}`;
  }

  async adminUpdateReturnRequest(
    adminUserId: string,
    returnRequestId: string,
    input: UpdateReturnRequestInput
  ) {
    const returnRequest = await this.fastify.prisma.returnRequest.findUnique({
      where: { id: returnRequestId }
    });
    if (!returnRequest) {
      throw new AppError(ERROR_CODES.NOT_FOUND, 'Return request not found', 404);
    }

    // Both writes below also require the status read here, so nothing can move it in between.
    const changedMeanwhile = () =>
      new AppError(ERROR_CODES.CONFLICT, 'This return was changed meanwhile. Reload the page.', 409);
    if (input.expectedStatus !== undefined && input.expectedStatus !== returnRequest.status) {
      throw changedMeanwhile();
    }

    const allowedNext = OrdersService.RETURN_STATUS_TRANSITIONS[returnRequest.status] ?? [];
    if (input.status !== returnRequest.status && !allowedNext.includes(input.status)) {
      throw new AppError(
        ERROR_CODES.INVALID_STATUS_TRANSITION,
        `Cannot move a return request from ${returnRequest.status} to ${input.status}`,
        409
      );
    }

    type UpdatedReturnRequest = {
      id: string;
      orderId: string;
      status: string;
      adminNote: string | null;
      updatedAt: Date;
    };

    // A note that is left out stays, an empty one clears it. The form may send the stored note back,
    // tag included: keep one tag, of whoever saved last.
    const noteText = (input.adminNote ?? returnRequest.adminNote)?.replace(/(?:\s*\[admin:[^\]]*\])+\s*$/i, '').trim();
    const adminNote = `${noteText || RETURN_WITHOUT_NOTE} [admin:${adminUserId}]`;

    // The goods are only back on the shelf at the restock stage, and only on a real
    // transition into it — a no-op re-save of an already-REFUNDED return must not restock
    // again (the ledger key would refuse it anyway, but there is no reason to try).
    const shouldRestock =
      input.status === OrdersService.RETURN_RESTOCK_STATUS && input.status !== returnRequest.status;

    // --- Refund plan for the terminal REFUNDED step -------------------------------------
    // PICKED_UP → REFUNDED is where the money goes back. Until core 0.6.1 this step only
    // restocked the goods and emailed "refund processed", so the merchant kept the cash AND
    // gave the stock back. The plan is computed on the SAME condition as the restock (a real
    // transition only), so a no-op re-save of an already-REFUNDED return plans nothing.
    type ReturnRefundPlan =
      | { kind: 'PROVIDER'; amountPaise: number }
      | { kind: 'MANUAL'; amountPaise: number; reason: string }
      /** All the money is already refunded or already owed: this return adds nothing to pay. */
      | { kind: 'COVERED'; amountPaise: number }
      /** The discount made the returned items free, so the customer paid nothing for them. */
      | { kind: 'FREE'; amountPaise: number };
    let refundPlan: ReturnRefundPlan | null = null;
    let pricedItems: PricedReturnItem[] = [];

    if (shouldRestock) {
      const orderForRefund = await this.fastify.prisma.order.findUnique({
        where: { id: returnRequest.orderId },
        select: {
          ...RETURN_PRICING_SELECT,
          status: true,
          paymentMode: true,
          payment: {
            select: {
              status: true,
              providerPaymentId: true,
              amount: true,
              refundedAmountPaise: true,
              refundPendingAmountPaise: true
            }
          }
        }
      });

      if (orderForRefund) {
        // Clamped below to what the payment can still give back.
        pricedItems = priceReturn(orderForRefund, returnRequestId, returnRequest.items);
        const amountPaise = pricedItems.reduce((total, item) => total + item.refundPaise, 0);
        const payment = orderForRefund.payment;
        const refundable = payment
          ? Math.max(payment.amount - payment.refundedAmountPaise - payment.refundPendingAmountPaise, 0)
          : 0;
        const providerRefundable = Boolean(
          payment &&
            payment.providerPaymentId &&
            (payment.status === PaymentStatus.CAPTURED ||
              payment.status === PaymentStatus.PARTIALLY_REFUNDED)
        );

        if (
          amountPaise <= 0 &&
          pricedItems.length > 0 &&
          pricedItems.length === readReturnedQuantities(returnRequest.items).size
        ) {
          refundPlan = { kind: 'FREE', amountPaise: 0 };
        } else if (amountPaise <= 0) {
          // The items JSON could not be priced (empty, or unmatched line ids).
          // Never guess an amount — make it an admin task instead of a silent no-op.
          refundPlan = {
            kind: 'MANUAL',
            amountPaise: 0,
            reason:
              'the returned lines could not be priced automatically — review the return and refund manually'
          };
        } else if (!providerRefundable) {
          // COD (and any order whose payment was never captured through a provider) has no
          // captured provider payment to reverse: `providerPaymentId` is null and every refund
          // entry point rejects on it. A silent no-op is what caused this defect, so the
          // outcome is instead an explicit, admin-visible "refund owed" recorded on the order
          // timeline — and the customer is told a human will arrange it, not that money is
          // already on its way.
          refundPlan = {
            kind: 'MANUAL',
            amountPaise,
            reason:
              orderForRefund.paymentMode === 'COD'
                ? 'collect-on-delivery order — there is no captured online payment to reverse'
                : 'no captured provider payment is available to refund'
          };
        } else if (refundable <= 0) {
          refundPlan = {
            kind: 'MANUAL',
            amountPaise,
            reason: 'the payment has no refundable balance left'
          };
        } else {
          refundPlan = { kind: 'PROVIDER', amountPaise: Math.min(amountPaise, refundable) };
        }
      }
    }

    // The customer hears about every decision (real transitions only — not no-op re-saves). Routed
    // via `send-primary` so it honours the merchant's per-template channel toggles (email +
    // WhatsApp `return_request_update` Meta template + SMS). Written with the decision, so neither
    // a crash nor a Redis outage can lose it. The contact is read before the transactions below.
    const orderForNotify =
      input.status !== returnRequest.status
        ? await this.fastify.prisma.order.findUnique({
            where: { id: returnRequest.orderId },
            select: { orderNumber: true, user: { select: { email: true, phone: true } } }
          })
        : null;
    const writeDecisionMessage = async (tx: Pick<Prisma.TransactionClient, 'outboxMessage'>): Promise<void> => {
      const email = orderForNotify?.user?.email?.trim() || null;
      const phone = orderForNotify?.user?.phone?.trim() || null;
      if (!email && !phone) return;
      // One human-readable line per lifecycle stage — fills WhatsApp {{3}} / SMS
      // {{returnStatusLine}} so a single approved Meta template covers every status.
      const statusLines: Record<string, string> = {
        APPROVED: 'approved — our team will arrange the pickup of your items',
        REJECTED: 'declined — please contact support if you have questions',
        PICKED_UP: 'items picked up — your refund follows once they are checked'
      };
      // Tell the truth about what actually happened to the money. A provider refund is
      // genuinely on its way; a COD / unpriceable return needs a human, and the customer
      // must be told that rather than be left waiting 5-7 days for nothing.
      if (input.status === OrdersService.RETURN_RESTOCK_STATUS) {
        statusLines[input.status] =
          refundPlan?.kind === 'PROVIDER'
            ? 'refund approved and sent to your bank — it may take 5-7 business days to reflect'
            : refundPlan?.kind === 'COVERED'
              ? 'return completed — it is covered by the refund already recorded for this order'
              : refundPlan?.kind === 'FREE'
                ? 'return completed — there is nothing to refund, because the discount made these items free'
                : 'return accepted — our team will contact you shortly to arrange your refund';
      }
      const customerNote = this.customerReturnNote(adminNote);
      await this.writeOutboxMessage(
        tx,
        'notifications',
        'send-primary',
        {
          email,
          phone,
          template: 'ReturnRequestUpdate',
          data: {
            orderNumber: orderForNotify?.orderNumber ?? returnRequest.orderId,
            orderId: orderForNotify?.orderNumber ?? returnRequest.orderId,
            returnStatus: input.status,
            returnStatusLine: statusLines[input.status] ?? `status updated to ${input.status}`,
            // The note as it is stored now, whether or not this request changed it.
            ...(customerNote ? { note: customerNote } : {})
          }
        },
        `return-request-update-${returnRequestId}-${input.status}-${Date.now()}`
      );
    };

    let updated: UpdatedReturnRequest;

    if (shouldRestock) {
      const actorLabel = await this.resolveAdminActorLabel(adminUserId);
      const fromStatus = returnRequest.status;
      updated = await this.fastify.prisma.$transaction(async (tx) => {
        // Compare-and-set the return status so two concurrent PATCHes cannot both run the
        // restock side of this transition.
        const claimed = await tx.returnRequest.updateMany({
          where: { id: returnRequestId, status: fromStatus },
          data: {
            status: input.status,
            adminNote,
            // The price of each line stays with the return: its credit note credits exactly these.
            ...(pricedItems.length > 0 ? { items: withReturnRefunds(returnRequest.items, pricedItems) } : {})
          }
        });
        if (claimed.count === 0) {
          throw changedMeanwhile();
        }

        // Record the exact debt with the decision. It stays on the payment until the money
        // has really moved, so a refund that never completes (or a COD one that nobody
        // pays) is listed as owed instead of being forgotten.
        if (refundPlan && refundPlan.amountPaise > 0) {
          const recorded = await recordRefundOwed(tx, returnRequest.orderId, refundPlan.amountPaise);
          if (recorded === null) {
            throw new AppError(
              ERROR_CODES.CONFLICT,
              'Another refund on this order changed at the same time. Please try again.',
              409
            );
          }
          if (recorded > 0) {
            refundPlan = { ...refundPlan, amountPaise: recorded };
          } else {
            // Nothing was added. Either the money was never collected, or all of it is already
            // refunded or owed — then asking for another manual refund would pay it twice.
            const payment = await tx.payment.findUnique({
              where: { orderId: returnRequest.orderId },
              select: { status: true }
            });
            if (
              payment?.status === PaymentStatus.CAPTURED ||
              payment?.status === PaymentStatus.PARTIALLY_REFUNDED ||
              payment?.status === PaymentStatus.REFUNDED
            ) {
              refundPlan = { kind: 'COVERED', amountPaise: 0 };
            }
          }
        }

        // Saved together with the claim and the debt. One job per return: the claim above lets
        // one request through, and the job id is the return's own.
        if (refundPlan?.kind === 'PROVIDER') {
          await this.writeOutboxMessage(
            tx,
            'refunds',
            'initiate-razorpay-refund',
            {
              orderId: returnRequest.orderId,
              reason: buildReturnRefundReason(returnRequestId),
              refundAmountPaise: refundPlan.amountPaise,
              initiatedBy: 'ADMIN',
              recordedOwed: true
            },
            `initiate-razorpay-refund:return:${returnRequestId}`
          );
        }

        const perVariant = await this.resolveReturnRestockQuantities(tx, returnRequest.items);
        const movements: StockMovementInput[] = [...perVariant.entries()].map(([variantId, quantity]) => ({
          variantId,
          delta: quantity,
          type: 'RETURN',
          idempotencyKey: buildStockIdempotencyKey('return', returnRequestId, variantId),
          reason: `Restocked by return request ${returnRequestId}`,
          actor: { type: 'ADMIN', adminUserId, label: actorLabel },
          returnRequestId
        }));

        if (movements.length > 0) {
          try {
            await applyStockMovements(tx, movements);
          } catch (stockError) {
            if (stockError instanceof MissingInventoryRowError) {
              throw new AppError(
                ERROR_CODES.CONFLICT,
                `Cannot restock returned variant ${stockError.variantId}: no inventory record exists`,
                409
              );
            }
            throw stockError;
          }
        }

        // Audit the money decision on the ORDER's timeline, as every other refund path
        // does, and in the same transaction as the status claim — so the record and the
        // claim stand or fall together. A refund event is not a status change: from == to.
        if (refundPlan && tx.orderStatusHistory) {
          const orderNow = await tx.order?.findUnique({
            where: { id: returnRequest.orderId },
            select: { status: true }
          });
          const orderStatus = orderNow?.status ?? OrderStatus.DELIVERED;
          await tx.orderStatusHistory.create({
            data: {
              orderId: returnRequest.orderId,
              fromStatus: orderStatus,
              toStatus: orderStatus,
              triggeredBy: 'ADMIN',
              note:
                refundPlan.kind === 'PROVIDER'
                  ? `Return refund requested for return request ${returnRequestId} (${refundPlan.amountPaise} paise) [admin:${adminUserId}]`
                  : refundPlan.kind === 'COVERED'
                    ? `Return completed for return request ${returnRequestId} — nothing more to refund: the whole payment is already refunded or being refunded. [admin:${adminUserId}]`
                    : refundPlan.kind === 'FREE'
                      ? `Return completed for return request ${returnRequestId} — nothing to refund: the discount made these items free. [admin:${adminUserId}]`
                    : `${REFUND_NOTE.stillOwed} (${refundPlan.amountPaise} paise) for return request ${returnRequestId} — ${refundPlan.reason}. Refund the customer manually. [admin:${adminUserId}]`
            }
          });
        }

        await writeDecisionMessage(tx);
        return (await tx.returnRequest.findUniqueOrThrow({
          where: { id: returnRequestId }
        })) as unknown as UpdatedReturnRequest;
      });

      if (refundPlan?.kind === 'MANUAL') {
        this.fastify.log.warn(
          {
            returnRequestId,
            orderId: returnRequest.orderId,
            amountPaise: refundPlan.amountPaise,
            reason: refundPlan.reason
          },
          'Return marked REFUNDED but no automatic refund is possible — manual refund owed'
        );
      }

      await this.invalidateProductsListCacheAfterCommit({
        returnRequestId,
        cause: 'return-restock'
      });
    } else {
      // Only while the return still has the status this decision was made on: another admin may
      // have refunded or rejected it since it was read.
      updated = await this.fastify.prisma.$transaction(async (tx) => {
        const saved = await tx.returnRequest.updateMany({
          where: { id: returnRequestId, status: returnRequest.status },
          data: {
            status: input.status,
            adminNote
          }
        });
        if (saved.count === 0) {
          throw changedMeanwhile();
        }
        await writeDecisionMessage(tx);
        return tx.returnRequest.findUniqueOrThrow({ where: { id: returnRequestId } });
      });
    }

    return {
      id: updated.id,
      orderId: updated.orderId,
      status: updated.status,
      adminNote: updated.adminNote,
      updatedAt: updated.updatedAt.toISOString()
    };
  }

  async adminListReturnRequests(query: {
    status?: ReturnRequestStatus;
    orderId?: string;
    page?: number;
    limit?: number;
  }) {
    const page = Math.max(1, query.page ?? 1);
    const limit = Math.min(100, Math.max(1, query.limit ?? 20));
    const skip = (page - 1) * limit;

    const where: Record<string, unknown> = {};
    if (query.status) where.status = query.status;
    if (query.orderId) where.orderId = query.orderId;
    const [items, total] = await Promise.all([
      this.fastify.prisma.returnRequest.findMany({
        where,
        skip,
        take: limit,
        orderBy: { createdAt: 'desc' },
        include: {
          order: { select: { orderNumber: true } },
          user: { select: { email: true, phone: true, firstName: true, lastName: true } }
        }
      }),
      this.fastify.prisma.returnRequest.count({ where })
    ]);

    return {
      items: (
        items as Array<
          Record<string, unknown> & {
            order: { orderNumber: string };
            user: { email: string | null; phone: string | null; firstName: string | null; lastName: string | null };
            createdAt: Date;
          }
        >
      ).map((r) => ({
        id: r.id,
        orderId: r.orderId,
        orderNumber: r.order.orderNumber,
        userId: r.userId,
        customerEmail: r.user.email,
        customerName: adminCustomerName(r.user),
        status: r.status,
        reason: r.reason,
        createdAt: r.createdAt.toISOString()
      })),
      total,
      page,
      limit
    };
  }

  private serializeOrder(
    order: {
      id: string;
      orderNumber: string;
      userId: string;
      status: OrderStatus;
      deliveryEnabled?: boolean | null;
      shippingAddress: unknown;
      subtotal: number;
      shippingCharge: number;
      discountAmount: number;
      total: number;
      notes: string | null;
      createdAt: Date;
      updatedAt: Date;
      items: Array<{
        id: string;
        variantId: string;
        productName: string;
        variantName: string;
        sku: string;
        quantity: number;
        unitPrice: number;
        totalPrice: number;
      }>;
      statusHistory: Array<{
        id: string;
        fromStatus: OrderStatus | null;
        toStatus: OrderStatus;
        triggeredBy: string;
        note: string | null;
        createdAt: Date;
      }>;
      payment: {
        id: string;
        provider: string;
        providerOrderId: string;
        providerPaymentId: string | null;
        amount: number;
        status: string;
        method: string | null;
        capturedAt: Date | null;
        refundPendingAmountPaise: number;
        refundedAmountPaise: number;
        refundOwedPaise: number;
        refundOwedSince: Date | null;
      } | null;
      invoice: {
        invoiceNumber: string;
        pdfUrl: string | null;
        issuedAt: Date;
      } | null;
      creditNotes: Array<{
        creditNoteNumber: string;
        amountPaise: number;
        reason: string;
        issuedAt: Date;
        invoice: { invoiceNumber: string };
      }>;
      shipment: {
        id: string;
        provider: string;
        status: string;
        awbNumber: string | null;
        trackingUrl: string | null;
        shiprocketShipmentId?: string | null;
        labelUrl?: string | null;
        pickupScheduledDate?: Date | null;
        /** Read for the state of the booking only; never part of the answer. */
        webhookPayload?: unknown;
        events?: Array<{
          id: string;
          shipmentId: string;
          status: string;
          location: string | null;
          description: string;
          occurredAt: Date;
        }>;
      } | null;
      couponUsages?: Array<{
        coupon: {
          id?: string;
          code: string;
          type?: string;
          value?: number;
          minOrderPaise?: number;
          maxUsesTotal?: number | null;
          usesCount?: number;
        };
      }>;
      user?: {
        firstName?: string | null;
        lastName?: string | null;
        email: string | null;
        phone: string | null;
      };
    },
    options?: {
      exposeProviderReferences?: boolean;
      exposeInternalReferences?: boolean;
    }
  ) {
    const exposeProviderReferences = options?.exposeProviderReferences ?? true;
    const exposeInternalReferences = options?.exposeInternalReferences ?? true;
    const selectedShippingProviderValue =
      ((order as Record<string, unknown>)['selectedShippingProvider'] as string | null | undefined) ?? null;
    const deliveryEnabled = orderHasDelivery(order);
    const shipActionState = this.resolveShipActionState({
      status: order.status,
      paymentMode:
        ((order as Record<string, unknown>)['paymentMode'] as string | undefined) ?? 'PREPAID',
      payment: order.payment,
      shipmentStatus: order.shipment?.status ?? null,
      awbNumber: order.shipment?.awbNumber ?? null,
      bookingRefused: isBookingRefused(order.shipment),
      hasCompleteShippingAddress: this.hasCompleteShippingAddress(order.shippingAddress),
      hasItems: order.items.length > 0,
      selectedShippingProvider: selectedShippingProviderValue,
      deliveryEnabled
    });
    return {
      ...shipActionState,
      // false = placed while the delivery switch was off; the UIs hide everything about
      // shipping for this order. Follows the order, never the live switch.
      deliveryEnabled,
      // Merchant-fulfilled local delivery flag — admin + storefront UIs branch on this.
      isLocalDelivery: selectedShippingProviderValue === 'LOCAL',
      shippingMode: 'MANUAL',
      ...(exposeInternalReferences ? { userId: order.userId } : {}),
      id: order.id,
      orderNumber: order.orderNumber,
      status: order.status,
      paymentMode: (order as Record<string, unknown>)['paymentMode'] ?? 'PREPAID',
      shippingAddress: order.shippingAddress as Record<string, unknown>,
      subtotal: order.subtotal,
      shippingCharge: order.shippingCharge,
      ...((order as Record<string, unknown>)['shippingChargeQuotedPaise'] != null
        ? { shippingChargeQuotedPaise: (order as Record<string, unknown>)['shippingChargeQuotedPaise'] as number }
        : {}),
      ...((order as Record<string, unknown>)['selectedShippingProvider'] != null
        ? { selectedShippingProvider: (order as Record<string, unknown>)['selectedShippingProvider'] as string }
        : {}),
      // Why the last "Ship order" produced no AWB. Booking is asynchronous, so this is the
      // merchant's only visibility into a courier rejection — it otherwise reaches only
      // the worker log and an ops email. Admin-only.
      ...(exposeInternalReferences
        ? {
            shipmentBookingError:
              ((order as Record<string, unknown>)['shipmentBookingError'] as string | null) ?? null,
            shipmentBookingFailedAt:
              ((order as Record<string, unknown>)['shipmentBookingFailedAt'] as Date | null)?.toISOString() ??
              null
          }
        : {}),
      discountAmount: order.discountAmount,
      ...(order.couponUsages && order.couponUsages.length > 0 && order.couponUsages[0]?.coupon
        ? { coupon: order.couponUsages[0].coupon }
        : { coupon: null }),
      // Flat code for surfaces that only need the label (customer order page shows the chip).
      couponCode: order.couponUsages?.[0]?.coupon?.code ?? null,
      total: order.total,
      notes: order.notes,
      createdAt: order.createdAt.toISOString(),
      updatedAt: order.updatedAt.toISOString(),
      // When the caller loaded the variant→product relation (customer order detail), enrich each
      // line with the PDP slug + a thumbnail so the UI can render images and deep-link back to the
      // product. Callers that load `items: true` (admin paths) keep the exact legacy shape.
      items: order.items.map((item) => {
        const variantRelation = (
          item as {
            variant?: {
              isActive: boolean;
              product: { slug: string; isActive: boolean; images: Array<{ url: string }> };
            };
          }
        ).variant;
        return {
          id: item.id,
          variantId: item.variantId,
          productName: item.productName,
          variantName: item.variantName,
          sku: item.sku,
          quantity: item.quantity,
          unitPrice: item.unitPrice,
          totalPrice: item.totalPrice,
          ...(variantRelation?.product
            ? {
                productSlug: variantRelation.product.slug,
                imageUrl: variantRelation.product.images[0]?.url ?? null,
                // Only offer "view product" when both variant and product are still live.
                isPurchasable: variantRelation.isActive && variantRelation.product.isActive
              }
            : {})
        };
      }),
      statusHistory: order.statusHistory
        .filter(
          (history) =>
            exposeInternalReferences ||
            (!isMerchantOnlyRefundNote(history.note) &&
              !isMerchantOnlyShipmentNote(history.note) &&
              !history.note?.startsWith(OrdersService.legacyCreditNotePrefix))
        )
        .map((history) => ({
        ...history,
        // Older item edits stored the admin's id here.
        triggeredBy:
          !exposeInternalReferences && /^admin:/.test(history.triggeredBy) ? 'ADMIN' : history.triggeredBy,
        note: exposeInternalReferences ? history.note : this.customerHistoryNote(history),
        createdAt: history.createdAt.toISOString()
      })),
      creditNotes: (order.creditNotes ?? []).map((note) => ({
        creditNoteNumber: note.creditNoteNumber,
        originalInvoiceNumber: note.invoice.invoiceNumber,
        reason: note.reason,
        amountPaise: note.amountPaise,
        issuedAt: note.issuedAt.toISOString()
      })),
      payment: order.payment
        ? {
            ...(exposeInternalReferences ? { id: order.payment.id } : {}),
            provider: order.payment.provider,
            ...(exposeProviderReferences ? { providerOrderId: order.payment.providerOrderId } : {}),
            ...(exposeProviderReferences
              ? { providerPaymentId: order.payment.providerPaymentId }
              : {}),
            amount: order.payment.amount,
            status: order.payment.status,
            method: order.payment.method,
            capturedAt: order.payment.capturedAt ? order.payment.capturedAt.toISOString() : null,
            refundPendingAmountPaise: order.payment.refundPendingAmountPaise,
            refundedAmountPaise: order.payment.refundedAmountPaise
          }
        : null,
      // Admin-only: money that must go back and has not (refund-owed.ts).
      ...(exposeInternalReferences ? { refundOwed: buildRefundOwed(order) } : {}),
      // The invoice CTA is gated on the invoice RECORD existing — a record is only ever
      // created when invoicing was effectively enabled at generation time (worker gate),
      // and existing invoices stay downloadable even if the merchant later toggles it off.
      invoice: order.invoice
        ? {
            invoiceNumber: order.invoice.invoiceNumber,
            hasPdf: Boolean(order.invoice.pdfUrl),
            issuedAt: order.invoice.issuedAt.toISOString()
          }
        : null,
      shipment: order.shipment
        ? {
            ...(exposeInternalReferences ? { id: order.shipment.id } : {}),
            provider: order.shipment.provider,
            status: order.shipment.status,
            awb: order.shipment.awbNumber,
            trackingUrl: order.shipment.trackingUrl,
            ...(exposeInternalReferences
              ? { shipmentLabelUrl: this.resolveShipmentLabelUrl(order.shipment) }
              : {}),
            ...(exposeInternalReferences && order.shipment.shiprocketShipmentId != null
              ? { shiprocketShipmentId: order.shipment.shiprocketShipmentId }
              : {}),
            ...(exposeInternalReferences && order.shipment.labelUrl != null
              ? { labelUrl: order.shipment.labelUrl }
              : {}),
            ...(exposeInternalReferences
              ? { pickupScheduledDate: order.shipment.pickupScheduledDate?.toISOString() ?? null }
              : {}),
            events: (exposeInternalReferences
              ? (order.shipment.events ?? [])
              : this.scansOfCurrentParcel(
                  order.shipment.events ?? [],
                  order.statusHistory,
                  order.shipment.awbNumber
                )
            ).map((event) => ({
              id: event.id,
              ...(exposeInternalReferences ? { shipmentId: event.shipmentId } : {}),
              status: event.status,
              location: event.location,
              description: event.description,
              occurredAt: event.occurredAt.toISOString()
            }))
          }
        : null,
      customer: order.user
        ? {
            name: `${order.user.firstName ?? ''} ${order.user.lastName ?? ''}`.trim(),
            email: order.user.email,
            phone: order.user.phone
          }
        : {
            name: '',
            email: '',
            phone: null
          }
    };
  }

  private async resolvePickupPincode(): Promise<string | null> {
    return resolvePickupPincode(this.fastify.prisma);
  }

  private fingerprintIdentifier(value: string): string {
    return createHash('sha256').update(value).digest('hex').slice(0, 12);
  }

  /**
   * The history note a customer may read. When an admin moves the order, the note is what the
   * admin typed, so only the wording this service writes itself is passed on.
   */
  private customerHistoryNote(history: {
    fromStatus: string | null;
    toStatus: string;
    triggeredBy: string;
    note: string | null;
  }): string | null {
    const movedByAdmin = /^admin(:|$)/i.test(history.triggeredBy) && history.fromStatus !== history.toStatus;
    if (movedByAdmin && !history.note?.startsWith(REFUND_NOTE.paidOutside)) {
      return history.toStatus === OrderStatus.CANCELLED ? CANCELLED_BY_ADMIN_NOTE : null;
    }
    return this.sanitizeCustomerVisibleNote(history.note);
  }

  /** The store's note on a return, or null when the admin wrote none. */
  private customerReturnNote(adminNote: string | null): string | null {
    const note = this.sanitizeCustomerVisibleNote(adminNote);
    return note === RETURN_WITHOUT_NOTE ? null : note;
  }

  private sanitizeCustomerVisibleNote(note: string | null): string | null {
    if (!note) {
      return null;
    }
    const sanitized = note.replace(/\s*\[admin:[^\]]+\]\s*/gi, ' ').trim();
    return sanitized.length > 0 ? sanitized : null;
  }

  async adminListShipments(query: AdminShipmentListQuery) {
    const page = query.page ?? 1;
    const limit = Math.min(query.limit ?? 20, 100);
    const skip = (page - 1) * limit;

    const where: Prisma.ShipmentWhereInput = {
      ...(query.status ? { status: query.status as import('@prisma/client').ShipmentStatus } : {}),
      ...(query.awbNumber ? { awbNumber: { contains: query.awbNumber, mode: 'insensitive' } } : {}),
      ...(query.orderId ? { orderId: query.orderId } : {}),
      ...matchEveryWord<Prisma.ShipmentWhereInput>(query.search, (word) => [
        { awbNumber: { contains: word, mode: 'insensitive' } },
        { order: { orderNumber: { contains: word, mode: 'insensitive' } } },
        { order: { user: { firstName: { contains: word, mode: 'insensitive' } } } },
        { order: { user: { lastName: { contains: word, mode: 'insensitive' } } } },
        { order: { user: { phone: { contains: word } } } },
        // The list shows the name on the parcel, which can differ from the account's.
        { order: { shippingAddress: { path: ['fullName'], string_contains: word, mode: 'insensitive' } } },
        { order: { shippingAddress: { path: ['phone'], string_contains: word } } }
      ]),
      ...(query.from || query.to
        ? {
            createdAt: {
              ...(query.from ? { gte: new Date(query.from) } : {}),
              ...(query.to ? { lte: new Date(query.to) } : {})
            }
          }
        : {})
    };

    const [items, total] = await this.fastify.prisma.$transaction([
      this.fastify.prisma.shipment.findMany({
        where,
        skip,
        take: limit,
        orderBy: { createdAt: 'desc' },
        select: {
          id: true,
          orderId: true,
          provider: true,
          status: true,
          awbNumber: true,
          trackingUrl: true,
          shiprocketShipmentId: true,
          labelUrl: true,
          pickupScheduledDate: true,
          createdAt: true,
          updatedAt: true,
          order: {
            select: {
              orderNumber: true,
              userId: true,
              shippingAddress: true,
              user: {
                select: { firstName: true, lastName: true }
              }
            }
          }
        }
      }),
      this.fastify.prisma.shipment.count({ where })
    ]);

    return {
      items: items.map((item) => ({
        id: item.id,
        orderId: item.orderId,
        orderNumber: item.order.orderNumber,
        customerName: this.resolveShipmentCustomerName(item.order),
        provider: item.provider,
        status: item.status,
        awbNumber: item.awbNumber,
        trackingUrl: item.trackingUrl,
        shiprocketShipmentId: item.shiprocketShipmentId,
        labelUrl: item.labelUrl,
        pickupScheduledDate: item.pickupScheduledDate?.toISOString() ?? null,
        createdAt: item.createdAt.toISOString(),
        updatedAt: item.updatedAt.toISOString()
      })),
      meta: { page, limit, total, totalPages: Math.ceil(total / limit) }
    };
  }

  /** All payments, latest first; date range and order go by `capturedAt`, else `createdAt`. */
  async adminListPayments(query: AdminPaymentListQuery) {
    const page = query.page ?? 1;
    const limit = Math.min(query.limit ?? 20, 100);
    const skip = (page - 1) * limit;

    const filters: Prisma.PaymentWhereInput = {
      ...(query.status ? { status: query.status as PaymentStatus } : {}),
      ...(query.method ? { method: query.method } : {}),
      ...(query.orderId ? { orderId: query.orderId } : {}),
      ...matchEveryWord<Prisma.PaymentWhereInput>(query.search, (word) => [
        { providerPaymentId: { contains: word, mode: 'insensitive' } },
        { order: { orderNumber: { contains: word, mode: 'insensitive' } } },
        { order: { user: { firstName: { contains: word, mode: 'insensitive' } } } },
        { order: { user: { lastName: { contains: word, mode: 'insensitive' } } } },
        { order: { user: { email: { contains: word, mode: 'insensitive' } } } }
      ])
    };
    const range = {
      ...(query.from ? { gte: new Date(query.from) } : {}),
      ...(query.to ? { lte: new Date(query.to) } : {})
    };
    // A payment counts on the day its money came in, or on the day it was created while none has.
    // Prisma cannot sort by one column or else the other, so both groups are read and merged.
    const received = { ...filters, capturedAt: { not: null, ...range } };
    const notReceived = { ...filters, capturedAt: null, createdAt: range };
    const upToThisPage = { take: skip + limit, select: { id: true, capturedAt: true, createdAt: true } };

    const [receivedDates, notReceivedDates, receivedTotal, notReceivedTotal] = await this.fastify.prisma.$transaction([
      this.fastify.prisma.payment.findMany({
        where: received,
        orderBy: [{ capturedAt: 'desc' }, { id: 'desc' }],
        ...upToThisPage
      }),
      this.fastify.prisma.payment.findMany({
        where: notReceived,
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        ...upToThisPage
      }),
      this.fastify.prisma.payment.count({ where: received }),
      this.fastify.prisma.payment.count({ where: notReceived })
    ]);
    const total = receivedTotal + notReceivedTotal;
    const pageIds = [...receivedDates, ...notReceivedDates]
      .map(({ id, capturedAt, createdAt }) => ({ id, time: (capturedAt ?? createdAt).getTime() }))
      .sort((a, b) => b.time - a.time)
      .slice(skip, skip + limit)
      .map(({ id }) => id);
    const payments = await this.fastify.prisma.payment.findMany({
      where: { id: { in: pageIds } },
      include: {
        order: {
          select: {
            orderNumber: true,
            user: {
              select: { firstName: true, lastName: true, email: true, phone: true }
            }
          }
        }
      }
    });
    const items = payments.sort((a, b) => pageIds.indexOf(a.id) - pageIds.indexOf(b.id));

    return {
      items: items.map((item) => ({
        id: item.id,
        orderId: item.orderId,
        orderNumber: item.order.orderNumber,
        customerName: adminCustomerName(item.order.user),
        customerEmail: item.order.user.email ?? null,
        provider: item.provider,
        method: item.method,
        status: item.status,
        amount: item.amount,
        currency: item.currency,
        providerPaymentId: item.providerPaymentId,
        providerOrderId: item.providerOrderId,
        capturedAt: item.capturedAt?.toISOString() ?? null,
        refundPendingAmountPaise: item.refundPendingAmountPaise,
        refundedAmountPaise: item.refundedAmountPaise,
        createdAt: item.createdAt.toISOString(),
        updatedAt: item.updatedAt.toISOString()
      })),
      meta: { page, limit, total, totalPages: Math.ceil(total / limit) }
    };
  }

  /**
   * Get a single return request by ID with full details.
   * @param returnRequestId - The return request UUID
   */
  async adminGetReturnRequest(returnRequestId: string) {
    const returnRequest = (await this.fastify.prisma.returnRequest.findUnique({
      where: { id: returnRequestId },
      include: {
        order: { select: { orderNumber: true } },
        user: { select: { email: true, phone: true, firstName: true, lastName: true } }
      }
    })) as
      | (Record<string, unknown> & {
          id: string;
          orderId: string;
          userId: string;
          order: { orderNumber: string };
          user: { email: string | null; phone: string | null; firstName: string | null; lastName: string | null };
          status: string;
          reason: string;
          adminNote: string | null;
          items: Array<{ orderItemId: string; quantity: number; reason?: string }>;
          createdAt: Date;
          updatedAt: Date;
        })
      | null;

    if (!returnRequest) {
      throw new AppError(ERROR_CODES.NOT_FOUND, 'Return request not found', 404);
    }

    // Enrich items with product/variant info from OrderItem records
    const rawItems = Array.isArray(returnRequest.items) ? returnRequest.items : [];
    const orderItemIds = rawItems.map((i) => i.orderItemId).filter(Boolean);

    type OrderItemRow = { id: string; productName: string; variantName: string; sku: string; unitPrice: number; quantity: number };
    const orderItems: OrderItemRow[] = orderItemIds.length > 0
      ? await this.fastify.prisma.orderItem.findMany({
          where: { id: { in: orderItemIds } },
          select: { id: true, productName: true, variantName: true, sku: true, unitPrice: true, quantity: true }
        })
      : [];

    const orderItemMap = new Map(orderItems.map((oi) => [oi.id, oi]));

    const enrichedItems = rawItems.map((item) => {
      const oi = orderItemMap.get(item.orderItemId);
      return {
        orderItemId: item.orderItemId,
        quantity: item.quantity,
        reason: item.reason ?? null,
        productName: oi?.productName ?? null,
        variantName: oi?.variantName ?? null,
        sku: oi?.sku ?? null,
        unitPrice: oi?.unitPrice ?? null,
        orderedQuantity: oi?.quantity ?? null,
      };
    });

    return {
      id: returnRequest.id,
      orderId: returnRequest.orderId,
      orderNumber: returnRequest.order.orderNumber,
      userId: returnRequest.userId,
      customerEmail: returnRequest.user.email,
      customerName: adminCustomerName(returnRequest.user),
      status: returnRequest.status,
      reason: returnRequest.reason,
      adminNote: returnRequest.adminNote,
      items: enrichedItems,
      createdAt: returnRequest.createdAt.toISOString(),
      updatedAt: returnRequest.updatedAt.toISOString()
    };
  }

  /**
   * Update order line item quantities for PENDING or CONFIRMED orders.
   * Recalculates subtotal and total after applying changes.
   * @param adminUserId - The admin performing the update
   * @param orderId - The order UUID
   * @param updates - Array of { orderItemId, quantity } changes
   * @param requestIdempotencyKey - The caller's HTTP `idempotency-key`, when it sent one.
   *   It scopes the stock-movement keys so a retry of THIS edit is a no-op while a later,
   *   genuinely different edit of the same line still moves stock.
   */
  async adminUpdateOrderItems(
    adminUserId: string,
    orderId: string,
    updates: Array<{ orderItemId: string; quantity: number }>,
    requestIdempotencyKey?: string | null
  ) {
    const order = await this.fastify.prisma.order.findUnique({
      where: { id: orderId },
      include: {
        items: {
          select: {
            id: true,
            variantId: true,
            quantity: true,
            unitPrice: true,
            totalPrice: true
          }
        },
        payment: { select: { id: true, status: true, amount: true } }
      }
    });

    if (!order) {
      throw new AppError(ERROR_CODES.NOT_FOUND, 'Order not found', 404);
    }

    if (order.status !== OrderStatus.PENDING_PAYMENT && order.status !== OrderStatus.CONFIRMED) {
      throw new AppError(
        ERROR_CODES.CONFLICT,
        `Cannot update items on an order with status ${order.status}. Only PENDING_PAYMENT or CONFIRMED orders can be modified.`,
        409
      );
    }

    // --- Captured-money gate (core 0.6.1) ------------------------------------------------
    // `CONFIRMED` is reachable with the prepaid payment already CAPTURED for the OLD total.
    // Rewriting `subtotal`/`total` there moved no money in either direction: a reduction
    // silently kept the difference, an increase left the order under-collected, and because
    // every downstream amount check compares against `payment.amount`, neither showed up
    // anywhere. Editing lines is therefore refused once money has been captured.
    //
    // Why refuse rather than auto-refund the difference: an invoice has already been issued
    // for the captured figure and it is never rewritten, so an edited order would disagree
    // with its own legal record. Refusing produces no wrong refund at all, and the
    // correct operation already exists and is well tested: cancel (full refund)
    // and re-place. An increase has no top-up mechanism in the codebase at all.
    //
    // The gate is on CAPTURED MONEY, not on the status: a COD order sits at CONFIRMED with a
    // payment row that is still CREATED, nothing has been collected, and the courier collects
    // whatever `order.total` says at delivery. That edit stays allowed — it is the case an
    // admin actually needs ("the customer wants one jar fewer, it hasn't shipped") — and the
    // transaction below re-stamps `payment.amount` so the two can never drift apart. An unpaid
    // online order gets a new Razorpay order for its new total when the customer next pays.
    const capturedStatuses: PaymentStatus[] = [
      PaymentStatus.CAPTURED,
      PaymentStatus.PARTIALLY_REFUNDED,
      PaymentStatus.REFUNDED
    ];
    if (order.payment && capturedStatuses.includes(order.payment.status)) {
      throw new AppError(
        ERROR_CODES.ORDER_PAYMENT_CAPTURED,
        'This order has already been paid, so its items can no longer be changed. Cancel the order, which refunds it in full, then place a corrected order.',
        409
      );
    }

    const updateMap = new Map(updates.map((u) => [u.orderItemId, u.quantity]));
    const itemsToUpdate = order.items.filter((item) => updateMap.has(item.id));

    if (itemsToUpdate.length === 0) {
      throw new AppError(
        ERROR_CODES.VALIDATION_ERROR,
        'No matching order items found for the provided IDs',
        400
      );
    }

    for (const [, quantity] of updateMap) {
      if (!Number.isInteger(quantity) || quantity <= 0) {
        throw new AppError(ERROR_CODES.VALIDATION_ERROR, 'Quantity must be a positive integer', 400);
      }
    }

    // Stock-movement scope for this edit. A line edit may legitimately repeat for the same
    // order and variant, so `order-item:<orderId>` alone would silently swallow the second
    // edit. The reference therefore carries an edit token: the caller's HTTP
    // `idempotency-key` when one was sent (the admin UI reuses it on a retry and mints a
    // fresh one per user action — exactly the semantics we need), otherwise a hash of the
    // edit itself INCLUDING the pre-edit quantities. That fallback is self-correcting: a
    // retry after a committed edit reads the new quantities, computes `delta === 0` and
    // never reaches the ledger at all.
    const editToken =
      requestIdempotencyKey?.trim() ||
      `auto:${createHash('sha256')
        .update(
          JSON.stringify(
            itemsToUpdate
              .map((item) => [item.id, item.quantity, updateMap.get(item.id)])
              .sort((left, right) => String(left[0]).localeCompare(String(right[0])))
          )
        )
        .digest('hex')
        .slice(0, 32)}`;
    const editReference = `${orderId}:${editToken}`;
    const actorLabel = await this.resolveAdminActorLabel(adminUserId);

    const result = await this.fastify.prisma.$transaction(async (tx) => {
      // Everything above was checked on a read without a lock. From here on neither the
      // side-effect job, a status change nor another edit can touch the order; if one got in
      // between, the admin decided on an order that no longer looks like that.
      await lockOrderRow(tx, orderId);
      const current = await tx.order.findUnique({
        where: { id: orderId },
        select: {
          status: true,
          items: { select: { id: true, quantity: true } },
          payment: { select: { status: true } },
          shipment: { select: { status: true } }
        }
      });
      // The courier was already told the items and the cash to collect. The booking job takes the
      // same row lock before it records its intent, so it cannot start behind this check.
      if (current?.shipment && current.shipment.status !== ShipmentStatus.CANCELLED) {
        throw new AppError(
          ERROR_CODES.CONFLICT,
          'A courier shipment has already been started for this order, so its items can no longer be changed. Cancel the order and place a corrected one.',
          409
        );
      }
      const currentQuantities = new Map(current?.items.map((item) => [item.id, item.quantity]));
      if (
        !current ||
        current.status !== order.status ||
        current.payment?.status !== order.payment?.status ||
        order.items.some((item) => currentQuantities.get(item.id) !== item.quantity)
      ) {
        throw new AppError(
          ERROR_CODES.CONFLICT,
          'This order changed while you were editing it. Reload it and try again.',
          409
        );
      }

      // A born-confirmed order gives up its stock in a job that may not have run yet. That job
      // deducts the quantities it finds, so until then an edit must not move stock as well.
      const stockDeducted =
        order.status === OrderStatus.CONFIRMED &&
        (await hasOrderStockBeenDeducted(tx, { id: orderId, paymentMode: order.paymentMode }));
      if (stockDeducted) {
        // The lines below move stock one by one, in the order they were bought.
        await lockInventoryRows(tx, itemsToUpdate.map((item) => item.variantId));
      }

      const updatedItems: Array<{
        id: string;
        quantity: number;
        unitPrice: number;
        totalPrice: number;
      }> = [];

      for (const item of itemsToUpdate) {
        const newQty = updateMap.get(item.id)!;
        const delta = newQty - item.quantity;

        if (order.status === OrderStatus.CONFIRMED && !stockDeducted && delta > 0) {
          // Refuse now what the job could not deduct: it would cancel the whole order.
          const shelf = await tx.inventory.findUnique({
            where: { variantId: item.variantId },
            select: { quantity: true }
          });
          if (!shelf || shelf.quantity < newQty) {
            throw new AppError(
              ERROR_CODES.INSUFFICIENT_STOCK,
              `Insufficient stock for variant ${item.variantId}`,
              422
            );
          }
        }

        if (stockDeducted && delta !== 0) {
          // A larger line takes more stock off the shelf (negative movement) and a smaller
          // line puts it back. Guard semantics are unchanged; the ledger row is the new part.
          try {
            await applyStockMovements(tx, [
              {
                variantId: item.variantId,
                delta: -delta,
                type: 'ORDER_ITEM_EDIT',
                idempotencyKey: buildStockIdempotencyKey('order-item', editReference, item.variantId),
                reason: `Order ${orderId} line ${item.id} changed from ${item.quantity} to ${newQty} by admin`,
                actor: { type: 'ADMIN', adminUserId, label: actorLabel },
                orderId
              }
            ]);
          } catch (stockError) {
            if (stockError instanceof InsufficientStockError) {
              throw new AppError(
                ERROR_CODES.INSUFFICIENT_STOCK,
                `Insufficient stock for variant ${item.variantId}`,
                422
              );
            }
            if (stockError instanceof MissingInventoryRowError) {
              throw new AppError(
                ERROR_CODES.INSUFFICIENT_STOCK,
                `Insufficient stock for variant ${item.variantId}`,
                422
              );
            }
            throw stockError;
          }
        }

        const newTotal = newQty * item.unitPrice;
        const updated = await tx.orderItem.update({
          where: { id: item.id },
          data: { quantity: newQty, totalPrice: newTotal }
        });
        updatedItems.push(updated);
      }

      const unchangedSubtotal = order.items
        .filter((item) => !updateMap.has(item.id))
        .reduce((sum, item) => sum + item.totalPrice, 0);
      const newSubtotal =
        unchangedSubtotal + updatedItems.reduce((sum, item) => sum + item.totalPrice, 0);
      const newTotal = Math.max(newSubtotal + order.shippingCharge - order.discountAmount, 0);

      await tx.order.update({
        where: { id: orderId },
        data: { subtotal: newSubtotal, total: newTotal }
      });

      // Keep the cash the courier collects in step with the order. Reaching here means nothing has
      // been captured (the gate above refused every captured state). An online payment keeps the
      // amount its Razorpay order was made for: initiatePayment then sees that it no longer
      // matches the order total and creates a new Razorpay order for the new one.
      if (order.paymentMode === 'COD' && order.payment && newTotal !== order.payment.amount && tx.payment?.updateMany) {
        await tx.payment.updateMany({
          where: { id: order.payment.id, status: { notIn: capturedStatuses } },
          data: { amount: newTotal }
        });
      }

      await tx.orderStatusHistory.create({
        data: {
          orderId,
          fromStatus: order.status,
          toStatus: order.status,
          triggeredBy: 'ADMIN',
          note: `Items updated by admin — order total ${formatRupees(order.total)} → ${formatRupees(newTotal)} [admin:${adminUserId}]`
        }
      });

      // The invoice issued at confirmation bills the old items. This replaces it.
      if (
        order.status === OrderStatus.CONFIRMED &&
        itemsToUpdate.some((item) => updateMap.get(item.id) !== item.quantity)
      ) {
        await tx.outboxMessage.create({
          data: {
            queueName: 'orderProcessing',
            jobName: 'generate-invoice',
            payload: { orderId, orderEdited: true, editedAt: new Date().toISOString() }
          }
        });
      }

      return {
        orderId,
        subtotal: newSubtotal,
        total: newTotal,
        updatedItems: updatedItems.map((item) => ({
          orderItemId: item.id,
          quantity: item.quantity,
          unitPrice: item.unitPrice,
          totalPrice: item.totalPrice
        }))
      };
    });

    if (order.status === OrderStatus.CONFIRMED) {
      await this.invalidateProductsListCacheAfterCommit({ orderId, cause: 'admin-order-item-edit' });
    }

    return result;
  }

  /**
   * Get a single shipment by ID with full details.
   * @param shipmentId - The shipment UUID
   */
  async adminGetShipmentById(shipmentId: string) {
    const shipment = await this.fastify.prisma.shipment.findUnique({
      where: { id: shipmentId },
      include: {
        order: {
          select: { orderNumber: true, userId: true }
        }
      }
    });

    if (!shipment) {
      throw new AppError(ERROR_CODES.NOT_FOUND, 'Shipment not found', 404);
    }

    return {
      id: shipment.id,
      orderId: shipment.orderId,
      orderNumber: shipment.order.orderNumber,
      userId: shipment.order.userId,
      provider: shipment.provider,
      status: shipment.status,
      awbNumber: shipment.awbNumber,
      trackingUrl: shipment.trackingUrl,
      shiprocketShipmentId: shipment.shiprocketShipmentId,
      labelUrl: shipment.labelUrl,
      pickupScheduledDate: shipment.pickupScheduledDate?.toISOString() ?? null,
      createdAt: shipment.createdAt.toISOString(),
      updatedAt: shipment.updatedAt.toISOString()
    };
  }

  /**
   * Compare-and-set on the order status that reports a lost race instead of throwing, for
   * callers that must keep what they already wrote in the same transaction.
   */
  private async tryClaimOrderStatus(
    tx: Prisma.TransactionClient,
    orderId: string,
    fromStatus: OrderStatus,
    toStatus: OrderStatus
  ): Promise<boolean> {
    try {
      await this.updateOrderStatusWithCas({ tx, orderId, fromStatus, toStatus });
      return true;
    } catch (error) {
      if (error instanceof AppError && error.code === ERROR_CODES.CONFLICT) {
        this.fastify.log?.warn(
          { orderId, fromStatus, toStatus },
          'courier sync lost the order-status race; skipping its side-effects'
        );
        return false;
      }
      throw error;
    }
  }

  /**
   * Pull the latest status directly from the shipping provider and update our DB.
   * Used when a webhook was missed (e.g. configured after a status change already occurred).
   */
  async adminSyncShipmentStatus(shipmentId: string) {
    const shipment = await this.fastify.prisma.shipment.findUnique({
      where: { id: shipmentId },
      include: {
        order: {
          select: {
            id: true,
            orderNumber: true,
            status: true,
            paymentMode: true,
            deliveryEnabled: true,
            user: { select: { email: true, phone: true } },
            payment: { select: { status: true, providerPaymentId: true, amount: true } },
            items: { select: { variantId: true, quantity: true } },
            statusHistory: { select: { triggeredBy: true, note: true } }
          }
        }
      }
    });

    if (!shipment) {
      throw new AppError(ERROR_CODES.NOT_FOUND, 'Shipment not found', 404);
    }
    this.assertOrderHasDelivery(
      shipment.order,
      'Cannot check the courier: this order was placed without delivery.'
    );
    if (!shipment.awbNumber) {
      throw new AppError(ERROR_CODES.VALIDATION_ERROR, 'Shipment has no AWB number — cannot sync', 400);
    }

    // Use the provider that created this shipment — never fall back to a different provider.
    const syncAdapterKey: 'delhivery' | 'shiprocket' | null =
      shipment.provider === 'SHIPROCKET' ? 'shiprocket' :
      shipment.provider === 'DELHIVERY' ? 'delhivery' : null;

    let provider: ReturnType<typeof createShippingAdapterForProvider>;
    if (syncAdapterKey != null) {
      provider = createShippingAdapterForProvider(syncAdapterKey);
      if (!provider) {
        throw new AppError(
          ERROR_CODES.CONFIG_NOT_READY,
          `Shipment belongs to ${shipment.provider} but the ${shipment.provider} adapter is not configured — cannot sync`,
          503
        );
      }
    } else {
      provider = createShippingAdapterForProvider('shiprocket') ?? createShippingAdapterForProvider('delhivery');
      if (!provider) {
        throw new AppError(ERROR_CODES.CONFIG_NOT_READY, 'No shipping provider configured', 503);
      }
    }
    const awbNumber = shipment.awbNumber;
    const tracking = await provider.trackShipment(awbNumber);

    const latestStatus = tracking.status;
    const nextShipmentStatus = mapShipmentWebhookStatus(latestStatus);

    // Reports a person has to decide on (partial delivery, lost, returned): shown on the order
    // timeline and emailed to the store. They never move money or stock.
    const review = resolveShipmentReview({
      statusText: latestStatus,
      mappedStatus: nextShipmentStatus,
      orderStatus: shipment.order.status,
      awb: shipment.awbNumber
    });
    const newReview =
      review && !shipment.order.statusHistory.some((entry) => entry.note === review.note) ? review : null;

    if (!nextShipmentStatus && !newReview) {
      return {
        synced: false,
        message: `Provider status "${latestStatus}" has no mapped internal status`,
        shipmentStatus: shipment.status,
        orderStatus: shipment.order.status
      };
    }

    const nextOrderStatus = nextShipmentStatus ? mapShipmentStatusToOrderStatus(nextShipmentStatus) : null;
    const shipmentChanged = nextShipmentStatus !== null && nextShipmentStatus !== shipment.status;
    // The order can lag behind the shipment (e.g. the DELIVERED webhook arrived while
    // a direct transition was disallowed) — sync must repair that even when the
    // shipment status itself is already up to date.
    const orderLagging =
      nextOrderStatus != null &&
      shipment.order.status !== nextOrderStatus &&
      canTransitionOrder(shipment.order.status, nextOrderStatus) &&
      // Already reported for this parcel, and the merchant was told to ship again or cancel.
      !(
        nextOrderStatus === OrderStatus.CANCELLED &&
        isCourierCancellationLeftToMerchant(shipment.order.statusHistory, shipment.awbNumber)
      );

    // The order can also have run AHEAD of the shipment — e.g. an operator set
    // OUT_FOR_DELIVERY by hand before the courier ever collected the parcel.
    // On this deliberate "check courier" action the courier's own tracking is
    // the authority, so walk the order back to the stage the shipment is
    // actually at. Narrow by design (see ORDER_COURIER_CORRECTIONS) and never
    // reachable from a webhook, which can arrive out of order.
    // A parcel that is lost or on its way back is not out for delivery either; back at
    // SHIPPED the merchant can cancel and refund it, which OUT_FOR_DELIVERY does not allow.
    const courierStage: OrderStatus | null = isParcelOffRoute(review)
      ? OrderStatus.SHIPPED
      : nextShipmentStatus
        ? mapShipmentStatusToCourierOrderStage(nextShipmentStatus)
        : null;
    const orderAhead =
      !orderLagging &&
      courierStage != null &&
      shipment.order.status !== courierStage &&
      canCorrectOrderFromCourierEvidence(shipment.order.status, courierStage);

    if (!shipmentChanged && !orderLagging && !orderAhead && !newReview) {
      return {
        synced: false,
        message: `Status already up to date: ${shipment.status}`,
        shipmentStatus: shipment.status,
        orderStatus: shipment.order.status
      };
    }

    // What THIS call changed. A webhook, the background poll or a second click may be applying
    // the same courier status at the same time; whoever claims a transition owns everything
    // that follows from it (refund, restock, COD, notifications), the others do nothing.
    const orderMoved = new Error('order moved while its courier status was read');
    const orderStatusAfter = (statusClaimed: boolean, correctionClaimed: boolean): OrderStatus =>
      statusClaimed && nextOrderStatus
        ? nextOrderStatus
        : correctionClaimed && courierStage
          ? courierStage
          : shipment.order.status;
    const outcome = await this.fastify.prisma.$transaction(async (tx) => {
      let statusClaimed = false;
      let correctionClaimed = false;

      if (nextShipmentStatus && shipmentChanged) {
        const claimed = await tx.shipment.updateMany({
          where: { id: shipment.id, status: shipment.status, awbNumber: shipment.awbNumber },
          data: { status: nextShipmentStatus }
        });
        if (claimed.count === 0) {
          return { shipmentCurrent: false, statusClaimed, correctionClaimed };
        }
      }

      await recordNewShipmentScans(tx, shipment.id, tracking.events);

      if (orderAhead && courierStage) {
        correctionClaimed = await this.tryClaimOrderStatus(tx, shipment.order.id, shipment.order.status, courierStage);
        if (correctionClaimed) {
          await tx.orderStatusHistory.create({
            data: {
              orderId: shipment.order.id,
              fromStatus: shipment.order.status,
              toStatus: courierStage,
              triggeredBy: 'COURIER_SYNC_CORRECTION',
              note:
                `Corrected from ${shipment.provider} tracking: courier reports ${latestStatus}, ` +
                `so the order was ahead of the shipment`
            }
          });
        }
      }

      if (nextOrderStatus && orderLagging) {
        statusClaimed = await this.tryClaimOrderStatus(tx, shipment.order.id, shipment.order.status, nextOrderStatus);
        // Cancelled or moved on since it was read: everything below was decided for the old status.
        // Undo the shipment change too, so the next check decides again from what is true then.
        if (!statusClaimed) throw orderMoved;

        await tx.orderStatusHistory.create({
          data: {
            orderId: shipment.order.id,
            fromStatus: shipment.order.status,
            toStatus: nextOrderStatus,
            triggeredBy: 'SHIPPING_WEBHOOK',
            note: `Manual sync from ${shipment.provider}: provider reports ${latestStatus}`
          }
        });

        // Courier-driven cancellation surfaced via manual sync: run the SAME
        // side-effects as the webhook/poll paths — restore inventory, release
        // coupon usage, refund captured prepaid. Without this, a sync-detected
        // cancel flipped the order silently and stranded the customer's money.
        if (statusClaimed && nextOrderStatus === OrderStatus.CANCELLED) {
          if (
            shipment.order.status === OrderStatus.CONFIRMED ||
            shipment.order.status === OrderStatus.PROCESSING ||
            shipment.order.status === OrderStatus.SHIPPED ||
            shipment.order.status === OrderStatus.OUT_FOR_DELIVERY
          ) {
            await restoreOrderInventoryOnCancel(
              tx,
              {
                id: shipment.order.id,
                paymentMode: shipment.order.paymentMode,
                items: shipment.order.items,
                statusHistory: shipment.order.statusHistory
              },
              {
                actor: { type: 'SYSTEM', label: `courier-sync:${shipment.provider}` },
                reason: `Restocked by courier-reported cancellation of order ${shipment.order.id}`
              }
            );
            await releaseCouponUsageForOrder(tx, shipment.order.id);
          }
          // The outbox jobIds of this function match the worker's, so whichever path runs first
          // wins and the other dedups — no double notification/refund.
          const payment = shipment.order.payment;
          if (
            payment?.providerPaymentId &&
            (payment.status === PaymentStatus.CAPTURED || payment.status === PaymentStatus.PARTIALLY_REFUNDED)
          ) {
            await this.writeOutboxMessage(
              tx,
              'refunds',
              'initiate-razorpay-refund',
              {
                orderId: shipment.order.id,
                reason: 'Order cancelled by courier — automatic customer refund',
                initiatedBy: 'SHIPPING_WEBHOOK',
                sourceStatus: shipment.order.status
              },
              `initiate-razorpay-refund:${shipment.order.id}:full:courier-cancel`
            );
          }
        }

        // COD collected on delivery — capture the payment (idempotent), matching
        // the webhook/poll behaviour.
        if (
          statusClaimed &&
          nextOrderStatus === OrderStatus.DELIVERED &&
          shipment.order.paymentMode === 'COD' &&
          shipment.order.payment
        ) {
          await tx.payment.updateMany({
            where: {
              orderId: shipment.order.id,
              // Only a payment that never held money: a sync must not undo a refund.
              status: { in: [PaymentStatus.CREATED, PaymentStatus.FAILED] }
            },
            data: { status: PaymentStatus.CAPTURED, capturedAt: new Date() }
          });
        }
      }

      if (newReview) {
        const statusNow = correctionClaimed && courierStage ? courierStage : shipment.order.status;
        await tx.orderStatusHistory.create({
          data: {
            orderId: shipment.order.id,
            fromStatus: statusNow,
            toStatus: statusNow,
            triggeredBy: 'SHIPPING_WEBHOOK',
            note: newReview.note
          }
        });
      }

      // Customer message for the transition, from the same builder and with the same dedup id as
      // the webhook and the poll. Once this call has moved the shipment, those two see "no
      // change" and stay silent, so every status has to be announced from here as well.
      if (nextShipmentStatus && (shipmentChanged || statusClaimed)) {
        const notification = buildShipmentStatusNotification(
          {
            id: shipment.order.id,
            orderNumber: shipment.order.orderNumber,
            status: orderStatusAfter(statusClaimed, correctionClaimed),
            previousStatus: shipment.order.status,
            email: shipment.order.user?.email ?? null,
            phone: shipment.order.user?.phone ?? null,
            estimatedDelivery: shipment.estimatedDelivery,
            trackingUrl: shipment.trackingUrl
          },
          nextShipmentStatus,
          awbNumber,
          latestStatus,
          shipment.status,
          nextShipmentStatus === 'IN_TRANSIT' && (await wasShipmentAnnounced(tx, shipment.order.id, awbNumber))
        );
        if (notification) {
          await this.writeOutboxMessage(tx, 'notifications', 'send-primary', notification.payload, notification.jobId);
        }
      }
      if (newReview?.email) {
        const settings = await tx.storeSettings.findUnique({
          where: { singletonKey: 'default' },
          select: { contactEmail: true }
        });
        if (settings?.contactEmail) {
          await this.writeOutboxMessage(
            tx,
            'notifications',
            'send-email',
            {
              to: settings.contactEmail,
              template: 'AdminShipmentReview',
              data: {
                orderId: shipment.order.id,
                orderNumber: shipment.order.orderNumber ?? shipment.order.id,
                awb: awbNumber,
                headline: newReview.headline,
                detail: newReview.detail
              }
            },
            shipmentReviewJobId(shipment.order.id, awbNumber, newReview.kind)
          );
        }
      }

      return { shipmentCurrent: true, statusClaimed, correctionClaimed };
    }).catch((error: unknown) => {
      if (error !== orderMoved) throw error;
      return { shipmentCurrent: false, statusClaimed: false, correctionClaimed: false };
    });

    if (!outcome.shipmentCurrent) {
      return {
        synced: false,
        message: 'This shipment was updated at the same moment. Refresh the page to see its latest status.',
        shipmentStatus: shipment.status,
        orderStatus: shipment.order.status
      };
    }

    const orderStatusNow = orderStatusAfter(outcome.statusClaimed, outcome.correctionClaimed);

    return {
      synced: true,
      message: newReview
        ? `${newReview.headline}. ${newReview.detail}`
        : shipmentChanged
          ? `Synced: ${shipment.status} → ${nextShipmentStatus}`
          : outcome.correctionClaimed
            ? `Order status corrected to match the courier: ${shipment.order.status} → ${orderStatusNow}`
            : outcome.statusClaimed
              ? `Order status repaired: ${shipment.order.status} → ${orderStatusNow}`
              : 'This order was updated at the same moment. Refresh the page to see its latest status.',
      shipmentStatus: nextShipmentStatus ?? shipment.status,
      orderStatus: orderStatusNow
    };
  }

  /**
   * Get a single payment by ID with full details.
   * @param paymentId - The payment UUID
   */
  async adminGetPaymentById(paymentId: string) {
    const payment = await this.fastify.prisma.payment.findUnique({
      where: { id: paymentId },
      include: {
        order: {
          select: { orderNumber: true }
        }
      }
    });

    if (!payment) {
      throw new AppError(ERROR_CODES.NOT_FOUND, 'Payment not found', 404);
    }

    return {
      id: payment.id,
      orderId: payment.orderId,
      orderNumber: payment.order.orderNumber,
      provider: payment.provider,
      method: payment.method,
      status: payment.status,
      amount: payment.amount,
      currency: payment.currency,
      providerPaymentId: payment.providerPaymentId,
      providerOrderId: payment.providerOrderId,
      capturedAt: payment.capturedAt?.toISOString() ?? null,
      refundPendingAmountPaise: payment.refundPendingAmountPaise,
      refundedAmountPaise: payment.refundedAmountPaise,
      createdAt: payment.createdAt.toISOString(),
      updatedAt: payment.updatedAt.toISOString()
    };
  }

  /**
   * Get the status transition timeline for a specific order.
   * @param orderId - The order UUID
   */
  async adminGetOrderTimeline(orderId: string) {
    const order = await this.fastify.prisma.order.findUnique({
      where: { id: orderId },
      select: {
        id: true,
        orderNumber: true,
        status: true,
        statusHistory: {
          orderBy: { createdAt: 'asc' }
        }
      }
    });

    if (!order) {
      throw new AppError(ERROR_CODES.NOT_FOUND, 'Order not found', 404);
    }

    return {
      orderId: order.id,
      orderNumber: order.orderNumber,
      currentStatus: order.status,
      timeline: order.statusHistory.map((entry) => ({
        id: entry.id,
        fromStatus: entry.fromStatus,
        toStatus: entry.toStatus,
        triggeredBy: entry.triggeredBy,
        note: entry.note ?? null,
        createdAt: entry.createdAt.toISOString()
      }))
    };
  }

  private resolveShipmentLabelUrl(shipment: {
    trackingUrl: string | null;
    labelUrl?: string | null;
  }): string | null {
    if (shipment.labelUrl) {
      return shipment.labelUrl;
    }
    const trackingUrl = shipment.trackingUrl;
    if (!trackingUrl) {
      return null;
    }
    const normalized = trackingUrl.toLowerCase();
    if (normalized.includes('label') || normalized.endsWith('.pdf')) {
      return trackingUrl;
    }
    return null;
  }
}
