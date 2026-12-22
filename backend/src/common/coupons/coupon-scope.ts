/** Products and categories a coupon is limited to (`Coupon.applicableTo`). */
export type CouponScope = {
  productIds?: string[];
  categoryIds?: string[];
};

function readIds(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((id): id is string => typeof id === 'string' && id.length > 0)
    : [];
}

/** Read a stored coupon scope. Null means the coupon covers the whole cart. */
export function parseCouponScope(value: unknown): CouponScope | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return null;
  }
  const record = value as Record<string, unknown>;
  const productIds = readIds(record.productIds);
  const categoryIds = readIds(record.categoryIds);
  if (productIds.length === 0 && categoryIds.length === 0) {
    return null;
  }
  return {
    ...(productIds.length > 0 ? { productIds } : {}),
    ...(categoryIds.length > 0 ? { categoryIds } : {})
  };
}

/** Whether a line may be discounted by a coupon with this scope. */
export function couponScopeCoversLine(
  scope: CouponScope | null,
  line: { productId?: string | null | undefined; categoryId?: string | null | undefined }
): boolean {
  if (!scope) {
    return true;
  }
  return (
    (line.productId ? (scope.productIds ?? []).includes(line.productId) : false) ||
    (line.categoryId ? (scope.categoryIds ?? []).includes(line.categoryId) : false)
  );
}
