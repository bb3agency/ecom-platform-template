export type AdminPaymentMode = "PREPAID" | "COD";

export interface AdminOrderListItem {
  id: string;
  orderNumber: string;
  status: string;
  paymentMode: AdminPaymentMode;
  paymentStatus: string | null;
  canShipNow: boolean;
  /** Recorded when the order was placed. False: delivery happens outside this store. Missing = true. */
  deliveryEnabled?: boolean;
}

export interface AdminOrdersListResponse {
  items: AdminOrderListItem[];
  meta: {
    page: number;
    limit: number;
    total: number;
    totalPages: number;
  };
}

export type ShippingProviderEnum = "DELHIVERY" | "SHIPROCKET" | "LOCAL";

export interface AdminOrderShipment {
  id: string;
  provider: ShippingProviderEnum;
  status: string;
  awb: string | null;
  trackingUrl: string | null;
  shipmentLabelUrl?: string | null;
  /** Only present for Shiprocket shipments */
  shiprocketShipmentId?: string | null;
  labelUrl?: string | null;
  pickupScheduledDate?: string | null;
}

export interface AdminOrderDetail {
  id: string;
  orderNumber: string;
  status: string;
  paymentMode: AdminPaymentMode;
  canShipNow: boolean;
  shipBlockReason: string | null;
  shippingMode: "MANUAL";
  /** Provider locked at checkout — must be used for AWB assignment */
  selectedShippingProvider: ShippingProviderEnum | null;
  /** Shipping rate quoted to customer at checkout (paise). Immutable after creation. */
  shippingChargeQuotedPaise: number | null;
  /** Merchant-fulfilled local delivery order — no courier is ever booked. */
  isLocalDelivery?: boolean;
  /** Recorded when the order was placed. False: delivery happens outside this store. Missing = true. */
  deliveryEnabled?: boolean;
  /**
   * Why the last "Ship order" produced no AWB. Booking happens asynchronously in the
   * shipping worker, so without this the merchant sees an order sitting with no AWB and
   * no explanation — the reason otherwise reaches only the worker log and an ops email.
   */
  shipmentBookingError?: string | null;
  shipmentBookingFailedAt?: string | null;
  /** Delivery address snapshot — shown prominently for local delivery orders. */
  shippingAddress?: {
    fullName: string;
    phone: string;
    line1: string;
    line2?: string | null;
    city: string;
    state: string;
    pincode: string;
  };
  payment: {
    status: string;
    provider: string;
    capturedAt: string | null;
  } | null;
  shipment: AdminOrderShipment | null;
  invoice: {
    invoiceNumber: string;
    hasPdf: boolean;
  } | null;
}

export interface AdminPrintLabelResponse {
  /** Shiprocket: direct PDF URL */
  labelUrl?: string | null;
  /** Delhivery: self-contained HTML to render in a new tab */
  labelHtml?: string | null;
}

export interface AdminSchedulePickupResponse {
  scheduled?: boolean;
  /**
   * True when the courier pickup was already arranged for this warehouse and now
   * also covers this shipment — the action succeeded without creating a new slot.
   */
  alreadyScheduled?: boolean;
  pickupScheduledDate?: string;
  /** Provider pickup reference (Delhivery pickup_id / Shiprocket pickup token). */
  pickupTokenNumber?: string;
}
