import { act } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { mount } from "./test/mini-dom";
import AdminPaymentsPage from "@/app/(admin)/admin/payments/page";
import { AdminOrderBoard } from "@/components/admin/AdminOrderBoard";
import { AdminOrderDetailPageClient } from "@/components/admin/AdminOrderDetailPageClient";
import { AdminOrderFulfillmentPanel } from "@/components/admin/AdminOrderFulfillmentPanel";
import { AdminOrderItemsPanel } from "@/components/admin/AdminOrderItemsPanel";
import { formatAdminDate } from "@/lib/admin-format";
import { ApiError } from "@/lib/api";
import { toast } from "@/lib/toast";
import { useAuthStore } from "@/stores/auth";
import type { User } from "@/types/user";

const { api, links, statusPanel, header, boxes } = vi.hoisted(() => ({
  api: vi.fn(),
  links: [] as string[],
  statusPanel: { onUpdated: () => undefined as void },
  header: { onChanged: () => undefined as void },
  boxes: [] as string[],
}));
const PERMISSIONS = ["orders:read", "orders:write", "orders:notify", "payments:read"];

vi.mock("next/navigation", () => ({ useRouter: () => ({ push: vi.fn(), back: vi.fn(), replace: vi.fn() }), useSearchParams: () => new URLSearchParams() }));
vi.mock("next/link", async () => {
  const React = await import("react");
  return {
    default: ({ children, href, className }: { children: React.ReactNode; href: string; className?: string }) => {
      links.push(href);
      return React.createElement("a", { href, className }, children);
    },
  };
});
vi.mock("@/hooks/use-authenticated-api", () => ({
  useAuthenticatedApi: () => api,
  useFileDownloader: () => ({ fetch: vi.fn() }),
}));
vi.mock("@/hooks/use-admin-data-refresh-effect", () => ({ useAdminDataRefreshEffect: () => undefined }));
vi.mock("@/contexts/admin-auth-context", () => ({
  useAdminAuth: () => ({ status: "ready", adminUser: { role: "ADMIN", permissions: PERMISSIONS } }),
}));
vi.mock("@/contexts/admin-delivery-context", () => ({
  useAdminDelivery: () => ({ showShipments: true, deliveryEnabled: true }),
}));
vi.mock("@/lib/toast", () => ({ toast: { success: vi.fn(), error: vi.fn(), info: vi.fn() } }));
const confirm = vi.hoisted(() => vi.fn());
vi.mock("@/components/ui/confirm-dialog", () => ({ useConfirm: () => ({ confirm, confirmDialog: null }) }));
vi.mock("@/contexts/admin-shell-context", () => ({
  useAdminShell: () => ({ registerExportHandler: () => () => undefined }),
}));
vi.mock("@/components/admin/AdminPageHeader", () => ({ AdminPageHeader: () => null }));
vi.mock("@/components/admin/AdminPaymentsList", async (original) => {
  const React = await import("react");
  return {
    ...(await original<object>()),
    AdminPaymentsList: () =>
      React.createElement("div", {
        ref: (node: { parentNode: { props: { className?: string } } } | null) => {
          if (node) boxes.push(String(node.parentNode.props.className));
        },
      }),
  };
});
// The order page's other panels are not under test; the status panel's callback is.
vi.mock("@/components/admin/AdminOrderStatusPanel", () => ({
  AdminOrderStatusPanel: ({ onUpdated }: { onUpdated: () => void }) => {
    statusPanel.onUpdated = onUpdated;
    return null;
  },
}));
vi.mock("@/components/admin/AdminOrderDetailPanel", async (original) => ({
  ...(await original<object>()),
  AdminOrderDetailHeader: ({ onChanged }: { onChanged: () => void }) => {
    header.onChanged = onChanged;
    return null;
  },
  AdminOrderContextColumn: () => null,
}));
vi.mock("@/components/admin/AdminOrderReturnRequestsPanel", () => ({ AdminOrderReturnRequestsPanel: () => null }));
vi.mock("@/components/admin/AdminOrderRefundOwedNotice", () => ({ AdminOrderRefundOwedNotice: () => null }));
vi.mock("@/components/admin/AdminOrderTimelinePanel", () => ({ AdminOrderTimelinePanel: () => null }));

const { HTMLElement: PageElement } = window as unknown as { HTMLElement: unknown };
Object.assign(globalThis, { Element: PageElement });
Object.assign(window, { setInterval, clearInterval, Element: PageElement });

function order(status: string, paymentMode: "COD" | "PREPAID", paymentStatus: string | null) {
  return {
    id: "o1",
    orderNumber: "ORD-1",
    status,
    paymentMode,
    subtotal: 30000,
    shippingCharge: 0,
    discountAmount: 0,
    total: 30000,
    shippingAddress: {},
    items: [{ id: "i1", productName: "Mango", variantName: "1 kg", sku: "M1", quantity: 2, unitPrice: 15000, totalPrice: 30000 }],
    payment: paymentStatus ? { status: paymentStatus } : null,
  };
}
const QUANTITY = "Quantity of Mango 1 kg";

beforeEach(() => {
  api.mockReset();
  links.length = 0;
  boxes.length = 0;
  useAuthStore.setState({ user: { id: "a1", role: "ADMIN", permissions: PERMISSIONS } as User });
});

describe("AdminOrderItemsPanel", () => {
  it.each(["CAPTURED", "PARTIALLY_REFUNDED", "REFUNDED"])(
    "offers no quantity change once the payment is %s, and says why (JCON-2)",
    async (paymentStatus) => {
      api.mockResolvedValue(order("CONFIRMED", "PREPAID", paymentStatus));
      const page = await mount(AdminOrderItemsPanel, { orderId: "o1" });
      expect(() => page.field(QUANTITY)).toThrow();
      expect(page.text()).toContain("already paid, so its quantities can't be changed");
      expect(page.text()).toContain("× 2");
    },
  );

  it.each([
    ["COD", "CONFIRMED", "CREATED"],
    ["PREPAID", "PENDING_PAYMENT", "CREATED"],
    ["COD", "CONFIRMED", null],
  ] as const)("still lets an unpaid %s order in %s be changed", async (mode, status, paymentStatus) => {
    api.mockResolvedValue(order(status, mode, paymentStatus));
    const page = await mount(AdminOrderItemsPanel, { orderId: "o1" });
    expect(page.field(QUANTITY).props.value).toBe("2");
    expect(page.text()).not.toContain("already paid");
  });

  it("answers a second press on Save without a real change again (AX-5)", async () => {
    api.mockResolvedValue(order("CONFIRMED", "COD", "CREATED"));
    const page = await mount(AdminOrderItemsPanel, { orderId: "o1" });
    vi.mocked(toast.error).mockClear();
    await page.type(QUANTITY, "02");
    await page.click("Save changes");
    await page.click("Save changes");
    expect(toast.error).toHaveBeenCalledTimes(2);
  });
});

describe("AdminOrderDetailPageClient", () => {
  it("takes the quantity boxes away when the order is marked as processing (JADM-4)", async () => {
    api.mockResolvedValue(order("CONFIRMED", "COD", "CREATED"));
    const page = await mount(AdminOrderDetailPageClient, { orderId: "o1" });
    expect(page.field(QUANTITY).props.value).toBe("2");

    api.mockResolvedValue(order("PROCESSING", "COD", "CREATED"));
    statusPanel.onUpdated();
    await page.rerender({ orderId: "o1" });
    expect(() => page.field(QUANTITY)).toThrow();
    expect(page.text()).toContain("× 2");
    await page.unmount();
  });
});

describe("AdminOrderFulfillmentPanel", () => {
  it("resends a notification on the store's own channels (JCON-7)", async () => {
    api.mockResolvedValue(order("CONFIRMED", "COD", "CREATED"));
    const page = await mount(AdminOrderFulfillmentPanel, { initialOrderId: "o1", hideOrderPicker: true });
    expect(String(page.button("Resend notification").props.title)).not.toContain("email");
    await page.click("Resend notification");
    const call = api.mock.calls.find(([url]) => String(url).endsWith("/notifications/retrigger"));
    expect(JSON.parse(call![1].body)).toEqual({});
  });
});

describe("the wait for a new AWB (F7)", () => {
  afterEach(() => vi.useRealTimers());

  it("ends with this attempt's own reason, and the order can be shipped again at once", async () => {
    vi.useFakeTimers();
    const failed = (reason: string, at: string) => ({
      ...order("CONFIRMED", "COD", "CREATED"),
      canShipNow: true,
      selectedShippingProvider: "DELHIVERY",
      shipment: null,
      invoice: { hasPdf: true }, // Without it the page also polls for the invoice.
      shipmentBookingError: reason,
      shipmentBookingFailedAt: at,
    });
    let shown = failed("No weight is saved for Mango", "2026-12-23T05:00:00.000Z");
    api.mockImplementation(async () => shown);
    const page = await mount(AdminOrderFulfillmentPanel, { initialOrderId: "o1", hideOrderPicker: true });
    const locked = () => Boolean(page.button("Ship order").props.disabled);
    const pass = (ms: number) => act(async () => void (await vi.advanceTimersByTimeAsync(ms)));
    vi.mocked(toast.error).mockClear();
    await page.click("Ship order");
    // The job has not started yet: the order still has the reason of the attempt before.
    await pass(6_000);
    expect(locked()).toBe(true);
    expect(toast.error).not.toHaveBeenCalled();

    shown = failed("The wallet balance is too low", "2026-12-23T05:10:00.000Z");
    await pass(5_000);
    expect(locked()).toBe(false);
    expect(toast.error).toHaveBeenCalledWith("The parcel was not booked. The wallet balance is too low");
    const requests = api.mock.calls.length;
    await pass(60_000);
    expect(api.mock.calls).toHaveLength(requests);
    expect(toast.error).toHaveBeenCalledOnce();
    await page.unmount();
  });
});

describe("fulfilment texts that match the order (JADM-21)", () => {
  const PICKUP = "2026-12-23T05:30:00.000Z";
  const open = async (fields: object) => {
    api.mockResolvedValue({ ...order("SHIPPED", "COD", "CREATED"), ...fields });
    return mount(AdminOrderFulfillmentPanel, { initialOrderId: "o1", hideOrderPicker: true });
  };

  it("shows the pickup time as a date people read", async () => {
    const page = await open({ shipment: { id: "s1", awb: "A1", status: "BOOKED", provider: "DELHIVERY", pickupScheduledDate: PICKUP } });
    expect(page.text()).toContain(formatAdminDate(PICKUP));
    expect(page.text()).not.toContain(PICKUP);
  });

  it("names the courier that carries the parcel beside the one chosen at checkout (S7-5)", async () => {
    const shipment = { id: "s1", awb: "A1", status: "BOOKED", provider: "DELHIVERY" };
    const other = await open({ selectedShippingProvider: "SHIPROCKET", shipment });
    expect(other.text()).toContain("Provider (locked at checkout)");
    expect(other.text()).toContain("Courier of the parcelDelhivery");

    const same = await open({ selectedShippingProvider: "DELHIVERY", shipment });
    expect(same.text()).not.toContain("Courier of the parcel");
    const unknown = await open({ selectedShippingProvider: null, shipment });
    expect(unknown.text()).toContain("Courier of the parcelDelhivery");
  });

  it("shows why shipping a cancelled parcel again failed (S7-4)", async () => {
    const page = await open({
      canShipNow: true,
      selectedShippingProvider: "DELHIVERY",
      shipmentBookingError: "No weight is saved for Mango",
      shipment: { id: "s1", awb: "A1", status: "CANCELLED", provider: "DELHIVERY" },
    });
    expect(page.text()).toContain("No weight is saved for Mango");
    expect(page.text()).toContain("Booking failed");
  });

  it("confirms a scheduled pickup the same way", async () => {
    const page = await open({ shipment: { id: "s1", awb: "A1", status: "BOOKED", provider: "DELHIVERY", pickupScheduledDate: null } });
    const shown = api.getMockImplementation()!;
    api.mockImplementation(async (url: string, init?: { method?: string }) =>
      init?.method === "POST" ? { scheduled: true, pickupScheduledDate: "2026-12-23T11:00:00+05:30" } : shown(url, init),
    );
    await page.click("Schedule pickup");
    expect(toast.success).toHaveBeenCalledWith(`Pickup scheduled for ${formatAdminDate(PICKUP)}.`);
  });

  it("gives the courier's reason when a pickup is refused, without a code for developers (K6-2)", async () => {
    const reason = "Cannot schedule pickup: the shipment for this order was cancelled.";
    const page = await open({ shipment: { id: "s1", awb: "A1", status: "BOOKED", provider: "DELHIVERY", pickupScheduledDate: null } });
    const shown = api.getMockImplementation()!;
    api.mockImplementation(async (url: string, init?: { method?: string }) => {
      if (init?.method === "POST") throw new ApiError("INVALID_STATUS_TRANSITION", reason, 409);
      return shown(url, init);
    });
    await page.click("Schedule pickup");
    expect(toast.error).toHaveBeenCalledWith(reason);
  });

  it.each([
    ["courier", { selectedShippingProvider: "DELHIVERY" }],
    ["local", { isLocalDelivery: true }],
  ])("says a partly refunded cash order was collected (%s delivery)", async (_name, fields) => {
    const page = await open({ status: "DELIVERED", payment: { status: "PARTIALLY_REFUNDED" }, ...fields });
    expect(page.text()).toContain("Cash collected");
    expect(page.text()).toContain("Part of it has been refunded to the customer.");
    expect(page.text()).not.toContain("Waiting for the cash");
  });
});

describe("attaching an AWB that is already on another order (JSHP-3)", () => {
  const attachPanel = async (conflict: ApiError | null, fields: object = {}) => {
    const shipped = { ...order("SHIPPED", "COD", "CREATED"), shipment: null, ...fields };
    api.mockImplementation(async (url: string, init?: { body?: string }) => {
      if (!url.endsWith("/attach-awb")) return shipped;
      if (conflict && !(JSON.parse(init!.body!) as { confirmDuplicateAwb?: boolean }).confirmDuplicateAwb) throw conflict;
      return { awbNumber: "SR1", customerNotified: true };
    });
    const page = await mount(AdminOrderFulfillmentPanel, { initialOrderId: "o1", hideOrderPicker: true });
    await page.click("Attach the AWB");
    await page.type("e.g. 1234567890123", "SR1");
    return page;
  };
  const attached = () => api.mock.calls.filter(([url]) => String(url).endsWith("/attach-awb")).map(([, init]) => init);
  const duplicate = () =>
    new ApiError("CONFLICT", "AWB SR1 is already on order ORD-2.", 409, { kind: "business_rule", hintKey: "awb_on_other_order" });

  beforeEach(() => confirm.mockReset());

  it("asks first, then sends the confirmed request with a new key", async () => {
    confirm.mockResolvedValue({ reason: "" });
    const page = await attachPanel(duplicate());
    await page.click("Attach AWB");
    expect(confirm.mock.calls[0]![0].description).toContain("ORD-2");
    const [first, second] = attached();
    expect(JSON.parse(first.body)).toEqual({ awbNumber: "SR1" });
    expect(JSON.parse(second.body)).toEqual({ awbNumber: "SR1", confirmDuplicateAwb: true });
    expect(second.idempotencyKey).not.toBe(first.idempotencyKey);
    expect(() => page.field("e.g. 1234567890123")).toThrow(); // done: the form is closed
  });

  it("sends nothing more when the merchant says no, and keeps the number", async () => {
    confirm.mockResolvedValue(false);
    const page = await attachPanel(duplicate());
    await page.click("Attach AWB");
    expect(attached()).toHaveLength(1);
    expect(page.field("e.g. 1234567890123").props.value).toBe("SR1");
  });

  it.each([
    [{ selectedShippingProvider: "DELHIVERY" }, "DELHIVERY"],
    [{ selectedShippingProvider: "SHIPROCKET" }, "SHIPROCKET"],
    [{ shipment: { id: "s1", awb: "OLD", status: "CANCELLED", provider: "DELHIVERY" }, canShipNow: true }, "DELHIVERY"],
    [
      {
        selectedShippingProvider: "SHIPROCKET",
        shipment: { id: "s1", awb: "OLD", status: "CANCELLED", provider: "DELHIVERY" },
        canShipNow: true,
      },
      "DELHIVERY",
    ],
    [{}, "SHIPROCKET"],
  ])("starts with the courier the server would take: %j (C6-2)", async (fields, courier) => {
    const page = await attachPanel(null, fields);
    expect(page.field("Courier that carries the parcel").props.value).toBe(courier);
  });

  it("sends the courier the merchant chose, and no Shiprocket ID for another courier (C6-2)", async () => {
    confirm.mockResolvedValue({ reason: "" });
    const page = await attachPanel(duplicate(), { selectedShippingProvider: "SHIPROCKET" });
    await page.type("e.g. 123456789", "77");
    await page.type("Courier that carries the parcel", "DELHIVERY");
    expect(() => page.field("e.g. 123456789")).toThrow();
    await page.click("Attach AWB");
    expect(attached().map(({ body }) => JSON.parse(body))).toEqual([
      { awbNumber: "SR1", provider: "DELHIVERY" },
      { awbNumber: "SR1", provider: "DELHIVERY", confirmDuplicateAwb: true },
    ]);
  });

  it("does not ask about any other conflict", async () => {
    const page = await attachPanel(new ApiError("CONFLICT", "Shipment booking is in progress.", 409));
    await page.click("Attach AWB");
    expect(confirm).not.toHaveBeenCalled();
    expect(attached()).toHaveLength(1);
    expect(page.field("e.g. 1234567890123").props.value).toBe("SR1");
  });
});

describe("AdminOrderBoard", () => {
  const card = {
    id: "o1",
    orderNumber: "ORD-1",
    customerName: "Asha",
    paymentMode: "COD",
    total: 30000,
    canShipNow: true,
    shipBlockReason: null,
    awbNumber: null,
    createdAt: "2026-12-01T10:00:00.000Z",
  };
  const columns = { CONFIRMED: [card], PROCESSING: [], SHIPPED: [], OUT_FOR_DELIVERY: [], DELIVERED: [], CANCELLED: [] };
  const totals = { CONFIRMED: 130, PROCESSING: 0, SHIPPED: 0, OUT_FOR_DELIVERY: 0, DELIVERED: 0, CANCELLED: 0 };

  it("counts every order, not only the cards sent, and links to the rest (JCON-5)", async () => {
    api.mockResolvedValue({ columns, totals });
    const page = await mount(AdminOrderBoard, {});
    expect(page.text()).toContain("130 orders · updated");
    expect(page.text()).toContain("Confirmed (130)");
    expect(page.button("Confirmed").textContent).toBe("Confirmed130");
    expect(page.text()).toContain("Showing 1 of 130");
    expect(links).toContain("/admin/orders?status=CONFIRMED&range=all");
    await page.unmount();
  });

  it("counts the cards when the server sends no totals, and mentions no more orders", async () => {
    api.mockResolvedValue({ columns });
    const page = await mount(AdminOrderBoard, {});
    expect(page.text()).toContain("Confirmed (1)");
    expect(page.text()).not.toContain("Showing");
    await page.unmount();
  });
});

describe("AdminOrderBoard cards that need no shipping (JADM small points)", () => {
  const open = async (fields: object) => {
    const card = {
      id: "o1",
      orderNumber: "ORD-1",
      customerName: "Asha",
      paymentMode: "COD",
      total: 30000,
      canShipNow: false,
      shipmentStatus: null,
      awbNumber: null,
      createdAt: "2026-12-01T10:00:00.000Z",
      ...(fields as { status: string }),
    };
    const columns = { CONFIRMED: [], PROCESSING: [], SHIPPED: [], OUT_FOR_DELIVERY: [], DELIVERED: [], CANCELLED: [] };
    api.mockResolvedValue({ columns: { ...columns, [card.status]: [card] } });
    return mount(AdminOrderBoard, {});
  };

  it.each([
    ["SHIPPED", "Order is already shipped."],
    ["OUT_FOR_DELIVERY", "Order is out for delivery."],
    ["DELIVERED", "Order has been delivered."],
  ])("shows the AWB of a card in %s, not a warning", async (status, shipBlockReason) => {
    const page = await open({ status, shipBlockReason, awbNumber: "AWB9", shipmentStatus: "IN_TRANSIT" });
    expect(page.text()).toContain("AWB9");
    expect(page.text()).not.toContain(shipBlockReason);
    await page.unmount();
  });

  it("shows no warning on a cancelled card", async () => {
    const page = await open({ status: "CANCELLED", shipBlockReason: "Order is cancelled." });
    expect(page.text()).not.toContain("Order is cancelled.");
    await page.unmount();
  });

  it.each([
    [{ status: "CONFIRMED" }, "Shipping address is incomplete."],
    [{ status: "SHIPPED", awbNumber: "AWB9", shipmentStatus: "CANCELLED" }, "All the money for this order is being refunded, so it must not be shipped."],
  ])("keeps the warning where the parcel still has to go out", async (fields, shipBlockReason) => {
    const page = await open({ ...fields, shipBlockReason });
    expect(page.text()).toContain(shipBlockReason);
    await page.unmount();
  });
});

describe("AdminPaymentsPage", () => {
  it("lets the list shrink to the screen, so its wide table scrolls inside itself (JADM-5)", async () => {
    api.mockResolvedValue({ items: [], meta: { page: 1, limit: 20, total: 0, totalPages: 1 } });
    await mount(AdminPaymentsPage, {});
    expect(boxes[0]!.split(" ")).toContain("min-w-0");
  });
});

describe("the invoice downloaded while a parcel is being booked (W8-5)", () => {
  afterEach(() => vi.useRealTimers());

  it("leaves the wait for the AWB running, and the refusal is still said", async () => {
    vi.useFakeTimers();
    const unbooked = {
      ...order("CONFIRMED", "COD", "CREATED"),
      canShipNow: true,
      selectedShippingProvider: "DELHIVERY",
      shipment: null,
      invoice: { hasPdf: false },
    };
    let shown: object = unbooked;
    api.mockImplementation(async () => shown);
    const page = await mount(AdminOrderDetailPageClient, { orderId: "o1" });
    const locked = () => Boolean(page.button("Ship order").props.disabled);
    vi.mocked(toast.error).mockClear();
    await page.click("Ship order");
    expect(locked()).toBe(true);

    // The first download has made the PDF; the header asks the page to show its number.
    shown = { ...unbooked, invoice: { hasPdf: true, invoiceNumber: "INV-1" } };
    await act(async () => header.onChanged());
    expect(locked()).toBe(true);

    shown = { ...shown, shipmentBookingError: "The wallet balance is too low", shipmentBookingFailedAt: "2026-12-23T05:10:00.000Z" };
    await act(async () => void (await vi.advanceTimersByTimeAsync(10_000)));
    expect(locked()).toBe(false);
    expect(toast.error).toHaveBeenCalledWith("The parcel was not booked. The wallet balance is too low");
    await page.unmount();
  });
});
