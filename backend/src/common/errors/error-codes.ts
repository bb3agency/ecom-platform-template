export const ERROR_CODES = {
  VALIDATION_ERROR: 'VALIDATION_ERROR',
  INVALID_CREDENTIALS: 'INVALID_CREDENTIALS',
  TOKEN_EXPIRED: 'TOKEN_EXPIRED',
  UNAUTHORISED: 'UNAUTHORISED',
  FORBIDDEN: 'FORBIDDEN',
  NOT_FOUND: 'NOT_FOUND',
  CONFLICT: 'CONFLICT',
  INSUFFICIENT_STOCK: 'INSUFFICIENT_STOCK',
  PAYMENT_VERIFICATION_FAILED: 'PAYMENT_VERIFICATION_FAILED',
  INVALID_STATUS_TRANSITION: 'INVALID_STATUS_TRANSITION',
  COUPON_EXPIRED: 'COUPON_EXPIRED',
  COUPON_USAGE_EXCEEDED: 'COUPON_USAGE_EXCEEDED',
  // A cart line's add-time price no longer matches the live variant price. The cart has been
  // re-priced; error.details.items lists { variantId, previousPricePaise, currentPricePaise }.
  // The storefront should reload the cart and show the new total before the customer pays.
  PRICE_CHANGED: 'PRICE_CHANGED',
  PINCODE_NOT_SERVICEABLE: 'PINCODE_NOT_SERVICEABLE',
  // Cart holds local-delivery-only products that cannot reach the destination pincode.
  // error.details.products lists exactly what the customer has to remove to proceed.
  LOCAL_DELIVERY_ONLY_UNAVAILABLE: 'LOCAL_DELIVERY_ONLY_UNAVAILABLE',
  // An admin tried to change what an order contains after its payment was already captured.
  // Editing lines would rewrite `order.total` while `payment.amount` stayed at the collected
  // figure, with no money movement and an invoice already issued. The admin UI should branch
  // on this to point at the cancel/refund flow instead of retrying the edit.
  ORDER_PAYMENT_CAPTURED: 'ORDER_PAYMENT_CAPTURED',
  // The delivery layer does not apply: either the ops delivery switch is off (new checkout
  // asking for COD) or this order was placed while it was off (ship, AWB, pickup, label,
  // courier check, fulfilment status, return request). Never retryable as-is.
  DELIVERY_DISABLED: 'DELIVERY_DISABLED',
  RATE_LIMIT_EXCEEDED: 'RATE_LIMIT_EXCEEDED',
  CONFIG_NOT_READY: 'CONFIG_NOT_READY',
  INTERNAL_ERROR: 'INTERNAL_ERROR',
  SHIPPING_PROVIDER_LOCK_VIOLATION: 'SHIPPING_PROVIDER_LOCK_VIOLATION'
} as const;

export type ErrorCode = (typeof ERROR_CODES)[keyof typeof ERROR_CODES];

