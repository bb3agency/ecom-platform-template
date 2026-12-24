import { beforeEach, describe, expect, it, vi } from "vitest";

import { mount } from "./test/mini-dom";
import { AdminReturnDetailPanel } from "@/components/admin/AdminReturnDetailPanel";
import { AdminReturnsList } from "@/components/admin/AdminReturnsList";
import { ApiError } from "@/lib/api";

const { api } = vi.hoisted(() => ({ api: vi.fn() }));
vi.mock("next/navigation", () => ({ useRouter: () => ({ push: vi.fn(), back: vi.fn() }), useSearchParams: () => new URLSearchParams() }));
vi.mock("next/link", () => ({ default: () => null }));
vi.mock("@/hooks/use-authenticated-api", () => ({ useAuthenticatedApi: () => api }));
vi.mock("@/contexts/admin-auth-context", () => ({
  useAdminAuth: () => ({ adminUser: { role: "ADMIN", permissions: ["orders:read", "orders:write"] } }),
}));

beforeEach(() => api.mockReset());

const NOTE = "Note to the customer";

function returnRequest(adminNote: string | null) {
  return {
    id: "r1",
    orderId: "o1",
    orderNumber: "ORD-1",
    customerName: "Asha",
    customerEmail: "asha@example.com",
    status: "REQUESTED",
    reason: "Damaged",
    adminNote,
    items: [],
    createdAt: "2026-12-01T10:00:00.000Z",
    updatedAt: "2026-12-01T10:00:00.000Z",
  };
}

describe("return request note", () => {
  it.each([
    ["ok [admin:a1]", "ok"],
    ["ok [admin:a1] [admin:a2]", "ok"],
    ["Updated by admin [admin:a1]", ""],
    [null, ""],
  ])("shows and sends %j without what the server added", async (stored, note) => {
    api.mockImplementation(async () => returnRequest(stored));
    const page = await mount(AdminReturnDetailPanel, { returnId: "r1" });
    expect(page.text()).not.toContain("[admin:");
    expect(page.text()).not.toContain("Updated by admin");
    expect(page.field(NOTE).props.value).toBe(note);
    await page.type(NOTE, `${note} thanks`);
    await page.click("Approved");
    await page.click("Save");
    const patch = api.mock.calls.find(([, init]) => init?.method === "PATCH");
    expect(JSON.parse(patch![1].body).adminNote).toBe(`${note} thanks`.trim());
  });
});

describe("clearing a saved note", () => {
  it("can be saved with an empty box and no new status", async () => {
    api.mockImplementation(async () => returnRequest("ok [admin:a1]"));
    const page = await mount(AdminReturnDetailPanel, { returnId: "r1" });
    expect(page.button("Save Changes").props.disabled).toBe(true); // nothing changed yet
    await page.type("Note to the customer", "");
    await page.click("Save Changes");
    const patch = api.mock.calls.find(([, init]) => init?.method === "PATCH");
    // Sent as an empty text: a note that is left out stays as it is stored.
    expect(JSON.parse(patch![1].body)).toEqual({ status: "REQUESTED", expectedStatus: "REQUESTED", adminNote: "" });
  });
});

describe("the note is for the customer (B5-2)", () => {
  it("says so at the field, and nowhere calls it internal", async () => {
    api.mockImplementation(async () => returnRequest("ok [admin:a1]"));
    const page = await mount(AdminReturnDetailPanel, { returnId: "r1" });
    expect(page.text()).toContain("Shown to the customer in the email and on the order page.");
    expect(String(page.field("Note to the customer").props.placeholder)).not.toMatch(/internal/i);
    expect(page.text()).not.toMatch(/admin note|internal/i);
  });
});

describe("a return page left open while another admin decides (B5-5)", () => {
  const REFUSED = "This return was changed meanwhile. Reload the page.";
  const CHANGED = "This return was changed meanwhile. This is how it stands now.";

  it("sends the status it showed, and shows the new state and the reason when the server refuses", async () => {
    let stored = returnRequest(null);
    api.mockImplementation(async (url: string, init?: { method?: string; body?: string }) => {
      if (init?.method !== "PATCH") return stored;
      const body = JSON.parse(init.body!) as { expectedStatus?: string };
      if (body.expectedStatus !== stored.status) throw new ApiError("CONFLICT", REFUSED, 409);
      return stored;
    });
    const page = await mount(AdminReturnDetailPanel, { returnId: "r1" });
    stored = { ...stored, status: "APPROVED", adminNote: "Pickup on Friday [admin:a1]" };
    await page.click("Rejected");
    await page.click("Save Changes");
    expect(page.text()).toContain(CHANGED);
    expect(page.text()).not.toContain("Reload the page"); // It was just loaded again.
    expect(page.field("Note to the customer").props.value).toBe("Pickup on Friday");
    expect(page.button("Approved").props["aria-pressed"]).toBe(true);
    expect(page.text()).not.toContain("updated successfully");
  });

  it.each([
    "Another refund on this order changed at the same time. Please try again.",
    "Cannot restock returned variant v1: no inventory record exists",
  ])("gives the server's reason when the return itself has not changed: %s (W8-6)", async (reason) => {
    api.mockImplementation(async (url: string, init?: { method?: string }) => {
      if (init?.method === "PATCH") throw new ApiError("CONFLICT", reason, 409);
      return { ...returnRequest(null), status: "PICKED_UP" };
    });
    const page = await mount(AdminReturnDetailPanel, { returnId: "r1" });
    await page.click("Refunded");
    await page.click("Save Changes");
    expect(page.text()).toContain(reason);
    expect(page.text()).not.toContain("changed meanwhile");
  });

  /** Tab 1 is open; then another admin approves the return and writes a note. */
  async function approvedMeanwhile(typed: string) {
    let stored = returnRequest(null);
    let reachable = true;
    const sent: unknown[] = [];
    api.mockImplementation(async (url: string, init?: { method?: string; body?: string }) => {
      if (init?.method !== "PATCH") {
        if (!reachable) throw new TypeError("Failed to fetch");
        return stored;
      }
      const body = JSON.parse(init.body!) as { expectedStatus?: string };
      sent.push(body);
      if (body.expectedStatus !== stored.status) throw new ApiError("CONFLICT", REFUSED, 409);
      return stored;
    });
    const page = await mount(AdminReturnDetailPanel, { returnId: "r1" });
    await page.type(NOTE, typed);
    await page.click("Rejected");
    stored = { ...stored, status: "APPROVED", adminNote: "Pickup on Friday [admin:a1]" };
    return { page, sent, connect: (on: boolean) => void (reachable = on) };
  }

  it("keeps the typed note when the server refuses, and sends it with the next save (F7-2)", async () => {
    const { page, sent } = await approvedMeanwhile("A long reason");
    await page.click("Save Changes");
    expect(page.text()).toContain(CHANGED);
    expect(page.text()).toContain("Pickup on Friday"); // The other admin's note, above the form.
    expect(page.field(NOTE).props.value).toBe("A long reason");
    await page.click("Save Changes");
    expect(sent.at(-1)).toEqual({ status: "APPROVED", expectedStatus: "APPROVED", adminNote: "A long reason" });
    expect(page.field(NOTE).props.value).toBe("Pickup on Friday"); // Saved: the box shows the stored note again.
  });

  it("keeps the typed note when the return cannot be read again at once (F7-2)", async () => {
    const { page, connect } = await approvedMeanwhile("A long reason");
    connect(false);
    await page.click("Save Changes");
    expect(page.text()).toContain("Failed to load return request");
    expect(page.text()).not.toContain("This is how it stands now");
    connect(true);
    await page.click("Try again");
    expect(page.field(NOTE).props.value).toBe("A long reason");
  });

  it("does not send a note that was not edited here, also after typing and undoing it (F7-3)", async () => {
    api.mockImplementation(async () => ({ ...returnRequest("Old note [admin:a1]"), status: "APPROVED" }));
    const page = await mount(AdminReturnDetailPanel, { returnId: "r1" });
    await page.type(NOTE, "Old note!");
    await page.type(NOTE, "Old note");
    await page.click("Picked Up");
    await page.click("Save Changes");
    const patch = api.mock.calls.find(([, init]) => init?.method === "PATCH");
    expect(JSON.parse(patch![1].body)).toEqual({ status: "PICKED_UP", expectedStatus: "APPROVED" });
  });

  it("leaves out a note that was neither stored nor typed, so one stored meanwhile stays", async () => {
    api.mockImplementation(async () => returnRequest(null));
    const page = await mount(AdminReturnDetailPanel, { returnId: "r1" });
    await page.click("Approved");
    await page.click("Save Changes");
    const patch = api.mock.calls.find(([, init]) => init?.method === "PATCH");
    expect(JSON.parse(patch![1].body)).toEqual({ status: "APPROVED", expectedStatus: "REQUESTED" });
  });
});

describe("money of a return (JADM-20)", () => {
  const payment = {
    providerPaymentId: "pay_1",
    amount: 73500,
    status: "CAPTURED",
    refundPendingAmountPaise: 0,
    refundedAmountPaise: 0,
  };
  const owed = { amountPaise: 60000, channel: "MANUAL", autoRetrying: false, lastError: null, lastFailedAt: null };

  async function open(status: string, order: object | null) {
    let current = status;
    api.mockImplementation(async (url: string, init?: { method?: string; body?: string }) => {
      if (url === "/admin/orders/o1") {
        if (!order) throw new Error("Failed to fetch");
        return { ...order, refundOwed: current === "REFUNDED" ? (order as { refundOwed?: object }).refundOwed : null };
      }
      if (init?.method === "PATCH") current = JSON.parse(init.body!).status;
      return { ...returnRequest(null), status: current };
    });
    return mount(AdminReturnDetailPanel, { returnId: "r1" });
  }
  const cash = { paymentMode: "COD", payment: { ...payment, providerPaymentId: null }, refundOwed: owed };

  it("says that a cash order must be paid by hand, before and after saving", async () => {
    const page = await open("PICKED_UP", cash);
    expect(page.text()).not.toContain("You owe the customer");
    await page.click("Refunded");
    expect(page.text()).toContain("No money is sent when you save this");
    await page.click("Save Changes");
    expect(page.text()).toContain("You owe the customer ₹600");
    expect(page.text()).toContain("The customer still has to be paid by hand.");
    expect(page.text()).not.toContain("updated successfully");
  });

  it("says it when such a return is opened later, and not once it is paid", async () => {
    expect((await open("REFUNDED", cash)).text()).toContain("You owe the customer ₹600");
    expect((await open("REFUNDED", { ...cash, refundOwed: null })).text()).not.toContain("You owe");
  });

  it("says before saving that a prepaid return sends the money", async () => {
    const page = await open("PICKED_UP", { paymentMode: "PREPAID", payment, refundOwed: null });
    expect(page.text()).not.toContain("sends the refund");
    await page.click("Refunded");
    expect(page.text()).toContain("Saving this sends the refund for the returned items to the customer straight away.");
  });

  it("does not promise money when the whole payment is already refunded", async () => {
    const page = await open("PICKED_UP", { paymentMode: "PREPAID", payment: { ...payment, refundedAmountPaise: 73500 } });
    await page.click("Refunded");
    expect(page.text()).toContain("sends no more money");
  });

  it("still opens, and names both cases, when the order cannot be read", async () => {
    const page = await open("PICKED_UP", null);
    await page.click("Refunded");
    expect(page.text()).toContain("If the order was paid online");
  });
});

describe("AdminReturnsList", () => {
  it("counts every return, not only those on the page", async () => {
    const totals: Record<string, number> = { "": 60, REQUESTED: 45, APPROVED: 9, REJECTED: 4, REFUNDED: 2 };
    api.mockImplementation(async (url: string) => {
      const query = new URL(url, "http://localhost").searchParams;
      const total = totals[query.get("status") ?? ""] ?? 0;
      const items = Array.from({ length: Math.min(total, Number(query.get("limit"))) }, (_, i) => ({
        ...returnRequest(null),
        id: `r${i}`,
      }));
      return { items, page: 1, limit: 20, total, totalPages: 3 };
    });
    const page = await mount(AdminReturnsList, {});
    expect(page.text()).toContain("60Total45Requested9Approved4Rejected2Refunded");
  });
});
