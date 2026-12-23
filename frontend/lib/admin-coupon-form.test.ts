import { beforeEach, describe, expect, it, vi } from "vitest";

import { mount } from "./test/mini-dom";
import { AdminCouponForm } from "@/components/admin/AdminCouponForm";
import type { AdminCouponListItem } from "@/lib/admin-api";
import { couponUpdateLimits, couponValueError, usageLimitError } from "@/lib/admin-coupon-form";

const { api, toast } = vi.hoisted(() => ({
  api: vi.fn(),
  toast: { success: vi.fn(), error: vi.fn(), info: vi.fn(), warning: vi.fn() },
}));
vi.mock("@/lib/toast", () => ({ toast }));
vi.mock("@/hooks/use-authenticated-api", () => ({ useAuthenticatedApi: () => api }));
vi.mock("@/contexts/admin-auth-context", () => ({
  useAdminAuth: () => ({ adminUser: { role: "ADMIN", permissions: ["coupons:read", "coupons:write"] } }),
}));
vi.mock("@/contexts/admin-delivery-context", () => ({ useAdminDelivery: () => ({ deliveryEnabled: true }) }));

describe("coupon form", () => {
  it.each(["1", "20", "99"])("accepts %s percent", (value) => {
    expect(couponValueError("PERCENTAGE_OFF", value)).toBeUndefined();
  });

  it.each(["100", "0", "12.5", "-5", "abc", ""])("refuses %s percent, as the server does", (value) => {
    expect(couponValueError("PERCENTAGE_OFF", value)).toBeTruthy();
  });

  it("limits only percentages: a fixed amount may be over 99 and have paise", () => {
    expect(couponValueError("FLAT_AMOUNT_OFF", "150.50")).toBeUndefined();
    expect(couponValueError("FLAT_AMOUNT_OFF", "0")).toBeTruthy();
    expect(couponValueError("FREE_SHIPPING", "")).toBeUndefined();
  });

  it("takes whole numbers or blank as a usage limit", () => {
    expect(usageLimitError("")).toBeUndefined();
    expect(usageLimitError("5")).toBeUndefined();
    for (const value of ["0", "1.5", "abc"]) expect(usageLimitError(value)).toBeTruthy();
  });

  it("sends null for every limit and end date left blank, so the saved value is cleared", () => {
    expect(couponUpdateLimits({ maxUsesTotal: " ", maxUsesPerUser: "", validUntil: "" })).toEqual({
      maxUsesTotal: null,
      maxUsesPerUser: null,
      validUntil: null,
    });
    expect(
      couponUpdateLimits({ maxUsesTotal: "100", maxUsesPerUser: "2", validUntil: "2026-12-31T18:30:00.000Z" }),
    ).toEqual({ maxUsesTotal: 100, maxUsesPerUser: 2, validUntil: "2026-12-31T18:30:00.000Z" });
  });
});

describe("AdminCouponForm", () => {
  const coupon: AdminCouponListItem = {
    id: "k1",
    code: "SAVE10",
    type: "PERCENTAGE_OFF",
    value: 10,
    minOrderPaise: 50000,
    maxUsesTotal: null,
    maxUsesPerUser: 2,
    usesCount: 3,
    isActive: true,
    // Seconds are not shown in the date boxes.
    validFrom: "2026-12-01T10:15:42.000Z",
    validUntil: "2027-12-31T18:29:59.000Z",
    status: "active",
    createdAt: "2026-12-01T10:15:42.000Z",
    updatedAt: "2026-12-01T10:15:42.000Z",
  };
  const props = { open: true, onSaved: () => undefined, onClose: () => undefined };
  const requests = () => api.mock.calls.map(([, init]) => init as { idempotencyKey: string; body: string });
  const bodies = () => requests().map(({ body }) => JSON.parse(body) as Record<string, unknown>);
  const edit = (fields: Partial<AdminCouponListItem> = {}) =>
    mount(AdminCouponForm, { ...props, coupon: { ...coupon, ...fields } });

  beforeEach(() => {
    api.mockReset();
    api.mockResolvedValue({ id: "k1" });
    toast.info.mockClear();
  });

  it("ties every visible label to its box", async () => {
    const page = await edit();
    expect(page.field("Coupon Code").props.value).toBe("SAVE10");
    expect(page.field("Discount Percentage").props.value).toBe("10");
    expect(page.field("Min Order Amount").props.value).toBe("500");
    expect(page.field("Max Uses Total").props.value).toBe("");
    expect(page.field("Max Uses Per User").props.value).toBe("2");
    expect(page.field("Start Date & Time").props.type).toBe("datetime-local");
    expect(page.field("End Date & Time").props.type).toBe("datetime-local");
  });

  it("sends only what was changed, so a pause and a limit set meanwhile stay (AX-2)", async () => {
    const page = await edit();
    await page.type("0", "600"); // the minimum order
    await page.click("Update Coupon");
    expect(bodies()).toEqual([{ minOrderPaise: 60000 }]);
  });

  it("sends the type along with a changed value, because the type says what the number means (AX-2)", async () => {
    const page = await edit();
    await page.type("e.g. 20", "12");
    await page.click("Update Coupon");
    expect(bodies()).toEqual([{ type: "PERCENTAGE_OFF", value: 12 }]);
  });

  it("sends the value along with a changed type, also when the number is the same (AX-2)", async () => {
    const page = await edit({ value: 50 });
    await page.click("Flat Amount");
    await page.type("e.g. 100", "0.5");
    await page.click("Update Coupon");
    expect(bodies()).toEqual([{ type: "FLAT_AMOUNT_OFF", value: 50 }]);
  });

  it("sends null for a limit that was emptied, and nothing for one that was blank before (AX-2)", async () => {
    const page = await edit({ maxUsesTotal: 50 });
    await page.type("∞", "");
    await page.click("Update Coupon");
    expect(bodies()).toEqual([{ maxUsesTotal: null }]);
  });

  it("sends nothing when nothing changed, and says so (AX-2)", async () => {
    const page = await edit();
    await page.type("0", "500.00");
    await page.click("Update Coupon");
    expect(api).not.toHaveBeenCalled();
    expect(toast.info).toHaveBeenCalledWith("No changes to save.");
    expect(page.hasButton("Update Coupon")).toBe(true);
  });

  it("repeats a create with the same key after a lost answer, and with a new one after a change (AX-6)", async () => {
    const page = await mount(AdminCouponForm, { ...props, coupon: null });
    await page.type("e.g. SUMMER20", "NEW10");
    await page.type("e.g. 20", "10");
    api.mockRejectedValueOnce(new TypeError("Failed to fetch"));
    await page.click("Create Coupon");
    api.mockRejectedValueOnce(new TypeError("Failed to fetch"));
    await page.click("Create Coupon");
    await page.type("e.g. 20", "15");
    await page.click("Create Coupon");
    const [first, second, third] = requests().map((request) => request.idempotencyKey);
    expect(second).toBe(first);
    expect(third).not.toBe(first);
    expect(bodies()[2]).toMatchObject({ code: "NEW10", value: 15 });
  });

  it("does not take a minimum or a limit it cannot read as left blank (N6-1)", async () => {
    const page = await mount(AdminCouponForm, { ...props, coupon: null });
    await page.type("e.g. SUMMER20", "NEW20");
    await page.type("e.g. 20", "20");
    await page.type("Min Order Amount", "5-00");
    await page.type("Max Uses Total", "100-");
    await page.type("Max Uses Per User", "1-");
    await page.click("Create Coupon");
    expect(api).not.toHaveBeenCalled();
    expect(page.text()).toContain("Enter an amount in rupees, without commas");
    expect(page.text().match(/Enter a whole number ≥ 1/g)).toHaveLength(2);

    await page.type("Min Order Amount", "500.50");
    await page.type("Max Uses Total", "100");
    await page.type("Max Uses Per User", "");
    await page.click("Create Coupon");
    expect(bodies()).toHaveLength(1);
    expect(bodies()[0]).toMatchObject({ minOrderPaise: 50050, maxUsesTotal: 100 });
    expect(bodies()[0]).not.toHaveProperty("maxUsesPerUser");
  });
});
