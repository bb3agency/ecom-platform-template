import { createHash } from 'crypto';

/**
 * The cart facts a shipping quote is a function of.
 *
 * A courier rate depends on the chargeable weight of the parcel (dead weight and the
 * volumetric weight of the box that fits the items), and a local-delivery rate depends
 * on the cart subtotal (free-delivery threshold) and on whether a FREE_SHIPPING coupon
 * is attached. Every input listed here moves the quoted rate; nothing else does.
 */
export type ShippingQuoteFingerprintItem = {
  variantId: string;
  quantity: number;
  priceSnapshot: number;
  weightGrams?: number | null;
  lengthCm?: number | null;
  widthCm?: number | null;
  heightCm?: number | null;
  keepUpright?: boolean | null;
};

const n = (v: number | null | undefined): string => (v == null ? '-' : String(v));

/**
 * Stable digest of everything a stored shipping quote was computed for.
 *
 * `Cart.userId` is `@unique`, so a signed-in customer's `cartId` is stable for the life
 * of the account: it does NOT change when items are added, removed or re-quantified.
 * Matching a cached quote on `cartId` alone therefore honours a quote for a cart that
 * no longer resembles the one it was priced against — a 200 g parcel quote charged on a
 * 20 kg order, with the merchant eating the courier's bill. This digest is what makes
 * "same cart" mean the same contents rather than the same row.
 *
 * Items are sorted by `variantId` so insertion order never changes the digest; a cart
 * whose contents are genuinely unchanged must keep hitting the cache, because the whole
 * point of the cache is the "shown rate == charged rate" guarantee.
 */
export function buildShippingQuoteFingerprint(input: {
  items: ShippingQuoteFingerprintItem[];
  /** Coupon attached to the cart, if any — FREE_SHIPPING changes the local rate. */
  couponId?: string | null;
  couponType?: string | null;
}): string {
  const lines = input.items
    .map(
      (it) =>
        [
          it.variantId,
          it.quantity,
          it.priceSnapshot,
          n(it.weightGrams),
          n(it.lengthCm),
          n(it.widthCm),
          n(it.heightCm),
          it.keepUpright === true ? '1' : '0'
        ].join(':')
    )
    .sort();

  const payload = [`coupon=${input.couponId ?? '-'}/${input.couponType ?? '-'}`, ...lines].join('|');
  return createHash('sha256').update(payload).digest('hex').slice(0, 32);
}
