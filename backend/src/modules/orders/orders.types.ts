import { ManualRefundMethod, OrderStatus, ReturnRequestStatus } from '@prisma/client';

export type { ReturnRequestStatus };

export type AdminOrderListQuery = {
  page?: number;
  limit?: number;
  status?: OrderStatus;
  from?: string;
  to?: string;
  search?: string;
  paymentMode?: 'PREPAID' | 'COD';
  sort?: 'newest' | 'oldest';
  /** 'owed' = cancelled orders whose refund never completed (refund-owed.ts). */
  refund?: 'owed';
  /** false = only orders placed while the delivery switch was off. */
  deliveryEnabled?: boolean;
};

export type AdminOrderExportQuery = {
  from: string;
  to: string;
  status?: OrderStatus;
  search?: string;
  paymentMode?: 'PREPAID' | 'COD';
  refund?: 'owed';
  deliveryEnabled?: boolean;
};

export type UpdateOrderStatusInput = {
  status: OrderStatus;
  note?: string;
  refundAmountPaise?: number;
};

export type CreateOrderInput = {
  addressId?: string;
  shippingAddress?: {
    fullName: string;
    phone: string;
    line1: string;
    line2?: string;
    city: string;
    state: string;
    pincode: string;
  };
  notes?: string;
  paymentMode?: 'PREPAID' | 'COD';
  selectedShippingProvider?: 'DELHIVERY' | 'SHIPROCKET' | 'LOCAL';
  /** Rate shown to the customer by getDeliveryRates (paise). Used as-is if within ±30% of re-computed rate. */
  shippingChargePaise?: number;
  /** Shiprocket courier company ID from the rate quote — stored on order and passed to AWB assignment. */
  courierCompanyId?: number;
};

export type RetryPaymentInput = {
  orderId: string;
};

export type CreateReturnRequestInput = {
  items: Array<{
    orderItemId: string;
    quantity: number;
    reason?: string;
  }>;
  reason: string;
};

export type UpdateReturnRequestInput = {
  status: ReturnRequestStatus;
  /** The status the admin saw. Refused when the return has moved on since. */
  expectedStatus?: ReturnRequestStatus;
  adminNote?: string;
};

export type InitiatePaymentInput = {
  orderId: string;
};

export type VerifyPaymentInput = {
  orderId: string;
  razorpayPaymentId: string;
  razorpaySignature: string;
};

export type PrepareCheckoutInput = {
  addressId?: string;
  shippingAddress?: {
    fullName: string;
    phone: string;
    line1: string;
    line2?: string;
    city: string;
    state: string;
    pincode: string;
  };
  notes?: string;
  selectedShippingProvider?: 'DELHIVERY' | 'SHIPROCKET' | 'LOCAL';
  /** Rate shown to the customer by getDeliveryRates (paise). Used as-is if within ±30% of re-computed rate. */
  shippingChargePaise?: number;
  /** Shiprocket courier company ID from the rate quote — stored on order and passed to AWB assignment. */
  courierCompanyId?: number;
};

export type ConfirmPrepaidInput = {
  checkoutSessionId: string;
  razorpayOrderId: string;
  razorpayPaymentId: string;
  razorpaySignature: string;
};

export type RecordManualRefundInput = {
  amountPaise: number;
  method: ManualRefundMethod;
  reference: string;
};

export type CancelOrderInput = {
  reason?: string;
};

export type ShippingTrackParams = {
  awb: string;
};

export type AdminShipmentListQuery = {
  page?: number;
  limit?: number;
  status?: string;
  awbNumber?: string;
  orderId?: string;
  /** Every word must match the AWB, the order number, or the customer's name or phone. */
  search?: string;
  from?: string;
  to?: string;
};

export type AdminPaymentListQuery = {
  page?: number;
  limit?: number;
  status?: string;
  method?: string;
  orderId?: string;
  /** Matches order number, provider payment ID, or customer name */
  search?: string;
  /** Range of the day the money came in, or of the day of creation while none has. */
  from?: string;
  to?: string;
};

export type AdminRetriggerNotificationInput = {
  /** Omitted → derived from the order's current status at send time. */
  template?: 'OrderConfirmed' | 'PaymentFailed' | 'OrderShipped' | 'OutForDelivery' | 'LocalOrderOutForDelivery' | 'OrderDelivered' | 'OrderCancelled';
  channels?: Array<'EMAIL' | 'SMS' | 'WHATSAPP'>;
};

