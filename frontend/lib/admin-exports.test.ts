import { beforeEach, describe, expect, it, vi } from "vitest";

import { mount, settle } from "./test/mini-dom";
import { addressBar } from "./test/address-bar";
import AdminPaymentsPage from "@/app/(admin)/admin/payments/page";
import AdminCouponsPage from "@/app/(admin)/admin/coupons/page";
import { AdminOrdersList } from "@/components/admin/AdminOrdersList";
import { csvCell } from "@/lib/csv";

const { api, toast, shell, files } = vi.hoisted(() => ({
  api: vi.fn(),
  toast: { success: vi.fn(), error: vi.fn(), info: vi.fn(), warning: vi.fn() },
  shell: { exportNow: () => {} },
  files: { fetch: vi.fn() },
}));
vi.mock("@/lib/toast", () => ({ toast }));
vi.mock("next/navigation", async () => (await import("./test/address-bar")).navigation);
vi.mock("next/link", () => ({ default: () => null }));
vi.mock("@/hooks/use-authenticated-api", () => ({
  useAuthenticatedApi: () => api,
  useFileDownloader: () => files,
}));
vi.mock("@/components/admin/AdminCouponsList", () => ({ AdminCouponsPageContent: () => null }));
vi.mock("@/lib/authenticated-download", () => ({ saveFile: vi.fn() }));
vi.mock("@/components/admin/AdminPageHeader", () => ({ AdminPageHeader: () => null }));
vi.mock("@/contexts/admin-auth-context", () => ({
  useAdminAuth: () => ({ adminUser: { role: "ADMIN", permissions: ["orders:read", "orders:export"] } }),
}));
vi.mock("@/contexts/admin-delivery-context", () => ({ useAdminDelivery: () => ({ deliveryEnabled: true }) }));
vi.mock("@/contexts/admin-shell-context", () => {
  const registerExportHandler = (run: () => void) => {
    shell.exportNow = run;
    return () => undefined;
  };
  return { useAdminShell: () => ({ registerExportHandler }) };
});

const page = (items: object[], total = items.length) => ({
  items,
  meta: { page: 1, limit: 100, total, totalPages: Math.ceil(total / 100) },
});
const payment = {
  id: "pay_1",
  orderNumber: "ORD-1",
  customerName: "=SUM(A1)",
  provider: "razorpay",
  method: "upi",
  status: "FAILED",
  amount: 12345,
  createdAt: "2026-12-01T10:00:00.000Z",
};

beforeEach(() => {
  vi.clearAllMocks();
  addressBar.open("/admin");
});

describe("csvCell", () => {
  it.each([
    ["=1+1", `"'=1+1"`],
    ["+91 98765", `"'+91 98765"`],
    ["@name", `"'@name"`],
    ["-1500", `"-1500"`],
    [`Asha "A" Rao`, `"Asha ""A"" Rao"`],
  ])("writes %s as text", (value, cell) => expect(csvCell(value)).toBe(cell));
});

describe("orders export", () => {
  it("keeps the delivery filter of the list", async () => {
    addressBar.open("/admin/orders?deliveryEnabled=false");
    api.mockResolvedValue(page([]));
    files.fetch.mockResolvedValue({});
    await mount(AdminOrdersList, {});
    shell.exportNow();
    await settle();
    expect(files.fetch.mock.calls[0]![0]).toContain("deliveryEnabled=false");
  });
});

describe("payment totals", () => {
  const byStatus = (rows: Record<string, object>) =>
    api.mockImplementation(async (url: string) => rows[new URLSearchParams(url.split("?")[1]).get("status") ?? ""] ?? page([]));

  it("counts a partly refunded payment, less what was refunded", async () => {
    byStatus({
      CAPTURED: page([{ ...payment, status: "CAPTURED", amount: 100000, refundedAmountPaise: 0 }]),
      PARTIALLY_REFUNDED: page([{ ...payment, status: "PARTIALLY_REFUNDED", amount: 500000, refundedAmountPaise: 10000 }]),
    });
    const screen = await mount(AdminPaymentsPage, {});
    expect(screen.text()).toContain("Captured Amount₹5,900.00");
    expect(screen.text()).toContain("Successful Payments2");
    expect(screen.text()).not.toContain("Choose a shorter date range");
  });

  it("says when there are more payments than the amount adds up", async () => {
    byStatus({ CAPTURED: page([{ ...payment, status: "CAPTURED", refundedAmountPaise: 0 }], 12000) });
    const screen = await mount(AdminPaymentsPage, {});
    for (let i = 0; i < 80; i += 1) await settle();
    expect(screen.text()).toContain("Successful Payments12,000");
    expect(screen.text()).toContain("Choose a shorter date range");
  });
});

describe("times in an export", () => {
  const exported = async (Page: typeof AdminPaymentsPage) => {
    const saved = vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:x");
    await mount(Page, {});
    saved.mockClear();
    shell.exportNow();
    await settle();
    const file = saved.mock.calls[0]![0] as Blob;
    firstBytes = [...new Uint8Array(await file.arrayBuffer())].slice(0, 3);
    return file.text();
  };
  let firstBytes: number[] = [];

  it.each([AdminPaymentsPage, AdminCouponsPage])("starts with a byte order mark, so Excel reads it as UTF-8 (N6-2)", async (Page) => {
    api.mockResolvedValue(page([]));
    await exported(Page);
    expect(firstBytes).toEqual([0xef, 0xbb, 0xbf]);
  });

  it("are Indian time for payments", async () => {
    api.mockResolvedValue(page([{ ...payment, createdAt: "2026-03-31T19:15:00.000Z" }]));
    expect(await exported(AdminPaymentsPage)).toContain(`"2026-04-01 00:45"`);
  });

  it("give a payment the date the list shows: when the cash came in, else when it was created (M8-2)", async () => {
    api.mockResolvedValue(
      page([
        { ...payment, createdAt: "2027-03-31T18:15:00.000Z", capturedAt: "2027-04-04T06:30:00.000Z" },
        { ...payment, createdAt: "2027-03-28T05:00:00.000Z", capturedAt: null },
      ]),
    );
    const [header, ...rows] = (await exported(AdminPaymentsPage)).split("\n");
    expect(header).toMatch(/,date$/);
    expect(rows.map((row) => row.slice(row.lastIndexOf(",") + 1))).toEqual([`"2027-04-04 12:00"`, `"2027-03-28 10:30"`]);
  });

  it("are Indian time for coupons, and blank without an end date", async () => {
    const coupon = { code: "NEW10", type: "PERCENTAGE_OFF", value: 10, usesCount: 0, status: "active" };
    api.mockImplementation(async (url: string) =>
      page(
        url.includes("analytics")
          ? []
          : [
              { ...coupon, validFrom: "2026-03-31T18:30:00.000Z", validUntil: "2026-04-30T18:29:59.999Z" },
              { ...coupon, code: "OPEN", validFrom: "2026-03-31T18:30:00.000Z", validUntil: null },
            ],
      ),
    );
    const csv = await exported(AdminCouponsPage);
    expect(csv).toContain("active,2026-04-01 00:00,2026-04-30 23:59\n");
    expect(csv).toMatch(/active,2026-04-01 00:00,$/);
  });
});

describe("payments export", () => {
  it("exports what the list is filtered to, with customer text as text", async () => {
    addressBar.open("/admin/payments?status=FAILED&method=upi");
    api.mockResolvedValue(page([payment]));
    const saved = vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:x");
    await mount(AdminPaymentsPage, {});
    api.mockClear();
    saved.mockClear();
    shell.exportNow();
    await settle();
    expect(await (saved.mock.calls[0]![0] as Blob).text()).toContain(`"'=SUM(A1)"`);
    expect(api.mock.calls[0]![0]).toMatch(/status=FAILED&method=upi/);
    expect(toast.warning).not.toHaveBeenCalled();
  });

  it("follows the search box and the dates edited inside the list", async () => {
    api.mockResolvedValue(page([payment]));
    vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:x");
    const screen = await mount(AdminPaymentsPage, {});
    await screen.click("Clear");
    await screen.type("Search by transaction ID, order ID…", "rao");
    api.mockClear();
    shell.exportNow();
    await settle();
    const url = api.mock.calls[0]![0] as string;
    expect(url).toContain("search=rao");
    expect(url).not.toContain("from=");
  });

  it("says when the file does not hold every payment", async () => {
    api.mockResolvedValue(page([payment], 12000));
    vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:x");
    await mount(AdminPaymentsPage, {});
    shell.exportNow();
    for (let i = 0; i < 60; i += 1) await settle();
    expect(toast.warning).toHaveBeenCalledWith(expect.stringContaining("12,000"));
  });

  it("shows why an export failed", async () => {
    api.mockResolvedValue(page([]));
    await mount(AdminPaymentsPage, {});
    api.mockRejectedValue(new TypeError("Failed to fetch"));
    shell.exportNow();
    await settle();
    expect(toast.error).toHaveBeenCalled();
  });
});
