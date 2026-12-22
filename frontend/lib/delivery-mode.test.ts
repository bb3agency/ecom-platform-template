import { describe, expect, it } from "vitest";

import { getAdminNavItems } from "@/components/admin/admin-nav-config";
import { getAdminSettingsLinks } from "@/components/admin/admin-settings-nav-config";
import {
  canRequestOrderReturn,
  canReviewOrder,
  deliveryOffOrderNotice,
  filterAdminNavForDelivery,
  deliveryTermsChangedMessage,
  isDeliveryOrder,
  isSelfDeliveredOrder,
  isProductWeightRequired,
  readDeliveryOrdersTotal,
  resolveOpenDeliveryOrders,
  shouldOfferFreeShippingCoupon,
  shouldShowShipments,
  showsDeliveryCharge,
} from "./delivery-mode";

describe("isDeliveryOrder", () => {
  it("treats a missing field (older backend) as a delivery order", () => {
    expect(isDeliveryOrder({})).toBe(true);
    expect(isDeliveryOrder({ deliveryEnabled: null })).toBe(true);
    expect(isDeliveryOrder(undefined)).toBe(true);
    expect(isDeliveryOrder({ deliveryEnabled: true })).toBe(true);
    expect(isDeliveryOrder({ deliveryEnabled: false })).toBe(false);
  });
});

describe("reviews and returns", () => {
  it("opens reviews at CONFIRMED only for a delivery-off order", () => {
    expect(canReviewOrder({ status: "CONFIRMED", deliveryEnabled: false })).toBe(true);
    expect(canReviewOrder({ status: "CONFIRMED", deliveryEnabled: true })).toBe(false);
    expect(canReviewOrder({ status: "CONFIRMED" })).toBe(false);
    expect(canReviewOrder({ status: "DELIVERED" })).toBe(true);
    expect(canReviewOrder({ status: "CANCELLED", deliveryEnabled: false })).toBe(false);
  });

  it("never offers a return for a delivery-off order", () => {
    const on = { returnsEnabled: true, deliveryEnabled: true };
    const switchedOff = { returnsEnabled: false, deliveryEnabled: false };
    expect(canRequestOrderReturn({ status: "DELIVERED" }, on)).toBe(true);
    expect(canRequestOrderReturn({ status: "CONFIRMED" }, on)).toBe(false);
    for (const settings of [on, switchedOff]) {
      expect(canRequestOrderReturn({ status: "DELIVERED", deliveryEnabled: false }, settings)).toBe(false);
      expect(canRequestOrderReturn({ status: "CONFIRMED", deliveryEnabled: false }, settings)).toBe(false);
    }
  });

  it("keeps returns for orders delivered before the switch, where returnsEnabled always reads false", () => {
    const order = { status: "DELIVERED", deliveryEnabled: true };
    expect(canRequestOrderReturn(order, { returnsEnabled: false, deliveryEnabled: false })).toBe(true);
    // Delivery on: the flag is the merchant's own choice again.
    expect(canRequestOrderReturn(order, { returnsEnabled: false, deliveryEnabled: true })).toBe(false);
  });
});

describe("the owner's own delivery charge", () => {
  it("shows a delivery row when it was charged, and none when it was not", () => {
    const off = { deliveryEnabled: false };
    expect(showsDeliveryCharge({ ...off, shippingCharge: 5_000 })).toBe(true);
    expect(showsDeliveryCharge({ ...off, shippingCharge: 0 })).toBe(false);
    expect(showsDeliveryCharge({ deliveryEnabled: true, shippingCharge: 0 })).toBe(true);
    expect(isSelfDeliveredOrder({ ...off, shippingCharge: 5_000 })).toBe(true);
    expect(isSelfDeliveredOrder({ deliveryEnabled: true, shippingCharge: 5_000 })).toBe(false);
  });

  it("tells the shopper what changed while checkout was open", () => {
    const off = (selfDeliveryChargePaise: number) => ({ deliveryEnabled: false, selfDeliveryChargePaise });
    const on = { deliveryEnabled: true, selfDeliveryChargePaise: 0 };
    expect(deliveryTermsChangedMessage(off(5_000), off(8_000))).toContain("now ₹80");
    expect(deliveryTermsChangedMessage(off(5_000), off(0))).toContain("no delivery charge any more");
    expect(deliveryTermsChangedMessage(on, off(5_000))).toContain("now ₹50");
    expect(deliveryTermsChangedMessage(on, off(0))).toContain("no delivery charge");
    expect(deliveryTermsChangedMessage(off(5_000), on)).toContain("now delivers");
  });
});

describe("deliveryOffOrderNotice", () => {
  it("says confirmed only when the order is confirmed", () => {
    expect(deliveryOffOrderNotice("CONFIRMED").title).toBe("Confirmed. Delivery is handled outside this store.");
    for (const status of ["PENDING_PAYMENT", "PAYMENT_FAILED", "CANCELLED", "REFUNDED"]) {
      expect(deliveryOffOrderNotice(status).title).not.toMatch(/confirmed/i);
    }
  });
});

describe("admin navigation", () => {
  const hasShipments = (show: boolean) =>
    filterAdminNavForDelivery(getAdminNavItems(), show).some((item) => item.href === "/admin/shipments");

  it("drops Shipments only when delivery is off and no delivery order is open", () => {
    expect(hasShipments(shouldShowShipments(true, false))).toBe(true);
    expect(hasShipments(shouldShowShipments(false, false))).toBe(false);
    expect(hasShipments(shouldShowShipments(false, true))).toBe(true);
  });

  it("keeps Shipments while it is unknown whether parcels are still open", () => {
    expect(hasShipments(shouldShowShipments(false, null))).toBe(true);
  });

  it("removes nothing else", () => {
    expect(filterAdminNavForDelivery(getAdminNavItems(), false)).toHaveLength(getAdminNavItems().length - 1);
  });
});

describe("open delivery orders", () => {
  it("does not trust a backend that ignored the deliveryEnabled filter", () => {
    expect(readDeliveryOrdersTotal({ items: [{ deliveryEnabled: false }], total: 40 })).toBeNull();
    expect(readDeliveryOrdersTotal({ items: [{ deliveryEnabled: true }], total: 3 })).toBe(3);
    expect(readDeliveryOrdersTotal({ items: [], total: 0 })).toBe(0);
  });

  it("answers yes on any open order, unknown on any failure, no only when all are zero", () => {
    expect(resolveOpenDeliveryOrders([0, 2, null, 0])).toBe(true);
    expect(resolveOpenDeliveryOrders([0, null, 0, 0])).toBeNull();
    expect(resolveOpenDeliveryOrders([0, 0, 0, 0])).toBe(false);
  });
});

describe("admin settings links", () => {
  const hrefs = (on: boolean) => getAdminSettingsLinks(on).map((link) => link.href);

  it("hides Local Delivery while delivery is off", () => {
    expect(hrefs(true)).toContain("/admin/settings/local-delivery");
    expect(hrefs(false)).not.toContain("/admin/settings/local-delivery");
  });

  it("keeps the GST pincode and minimum order reachable, without calling it Shipping", () => {
    const link = getAdminSettingsLinks(false).find((l) => l.href === "/admin/settings/shipping");
    expect(link?.label).toBe("Delivery charge & order rules");
    expect(getAdminSettingsLinks(false).map((l) => l.label).join(" ")).not.toMatch(/shipping|cash on delivery/i);
  });
});

describe("product and coupon forms", () => {
  it("requires a weight only for a new product of a store that delivers", () => {
    expect(isProductWeightRequired({ isCreate: true, deliveryEnabled: true })).toBe(true);
    expect(isProductWeightRequired({ isCreate: true, deliveryEnabled: false })).toBe(false);
    expect(isProductWeightRequired({ isCreate: false, deliveryEnabled: true })).toBe(false);
  });

  it("offers free shipping only with delivery on, or on a coupon that already is one", () => {
    const base = { selectedType: "PERCENTAGE_OFF" };
    expect(shouldOfferFreeShippingCoupon({ ...base, deliveryEnabled: true })).toBe(true);
    expect(shouldOfferFreeShippingCoupon({ ...base, deliveryEnabled: false })).toBe(false);
    expect(shouldOfferFreeShippingCoupon({ ...base, deliveryEnabled: false, savedType: "FREE_SHIPPING" })).toBe(true);
  });
});
