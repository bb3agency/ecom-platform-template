import { act } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { mount } from "./test/mini-dom";
import { AdminBulkInventoryForm } from "@/components/admin/AdminBulkInventoryForm";
import { AdminInventoryList } from "@/components/admin/AdminInventoryList";

const { api } = vi.hoisted(() => ({ api: vi.fn() }));
vi.mock("@/hooks/use-authenticated-api", () => ({ useAuthenticatedApi: () => api }));
vi.mock("@/hooks/use-admin-data-refresh-effect", () => ({ useAdminDataRefreshEffect: () => undefined }));
vi.mock("@/contexts/admin-auth-context", () => ({
  useAdminAuth: () => ({ adminUser: { role: "ADMIN", permissions: ["inventory:read", "inventory:write"] } }),
}));

const { HTMLElement: PageElement } = window as unknown as { HTMLElement: unknown };
Object.assign(globalThis, { Element: PageElement });
Object.assign(window, { Element: PageElement });

const VARIANT_ID = "3f2b8c1e-5d4a-4b6f-9a7e-1c2d3e4f5a6b";
const ITEM = (row: number) => `SKU or variant ID, row ${row}`;
const sent = () => JSON.parse(api.mock.calls[0]![1].body as string) as { updates: object[] };

beforeEach(() => api.mockReset());

describe("AdminBulkInventoryForm (JADM-11)", () => {
  it("sends a SKU as sku and an id as variantId", async () => {
    api.mockResolvedValue({ updated: 2, failed: [], batchId: "b1" });
    const page = await mount(AdminBulkInventoryForm, {});
    await page.type(ITEM(1), " MANGO-1KG ");
    await page.type("Quantity, row 1", "4");
    await page.click("Add row");
    await page.type(ITEM(2), VARIANT_ID);
    await page.type("Low stock threshold, row 2", "3");
    await page.click("Apply bulk update");
    expect(sent().updates).toEqual([
      { sku: "MANGO-1KG", quantity: 4 },
      { variantId: VARIANT_ID, lowStockThreshold: 3 },
    ]);
    expect(page.text()).toContain("2 variants updated");
  });

  it("names the rows that were not found and does not call the update a success", async () => {
    api.mockResolvedValue({ updated: 1, failed: ["NOPE"], batchId: "b1" });
    const page = await mount(AdminBulkInventoryForm, {});
    await page.type(ITEM(1), "MANGO-1KG");
    await page.type("Quantity, row 1", "4");
    // Only the row that was not saved stays, under the number the message names (W8-3).
    await page.click("Add row");
    await page.click("Add row");
    await page.type(ITEM(3), "NOPE");
    await page.type("Quantity, row 3", "4");
    await page.click("Apply bulk update");
    expect(page.text()).toContain("1 variant updated, 1 row not updated");
    expect(page.text()).toContain("row 1 (NOPE)");
    expect(page.field(ITEM(1)).props).toMatchObject({ value: "NOPE", "aria-invalid": true });
    expect(() => page.field(ITEM(2))).toThrow();
  });

  it("does not send saved rows again: neither with a corrected row nor with the next one (W8-3)", async () => {
    api.mockResolvedValueOnce({ updated: 1, failed: ["NOPE"], batchId: "b1" });
    api.mockResolvedValue({ updated: 1, failed: [], batchId: "b2" });
    const lastSent = () => (JSON.parse(api.mock.calls.at(-1)![1].body as string) as { updates: object[] }).updates;
    const page = await mount(AdminBulkInventoryForm, {});
    await page.type(ITEM(1), "MANGO-1KG");
    await page.type("Quantity, row 1", "50");
    await page.click("Add row");
    await page.type(ITEM(2), "NOPE");
    await page.type("Quantity, row 2", "7");
    await page.click("Apply bulk update");

    await page.type(ITEM(1), "RICE-1KG");
    await page.click("Apply bulk update");
    expect(lastSent()).toEqual([{ sku: "RICE-1KG", quantity: 7 }]);
    expect(page.text()).toContain("1 variant updated.");

    expect(page.field(ITEM(1)).props.value).toBe("");
    await page.type(ITEM(1), "HONEY");
    await page.type("Quantity, row 1", "3");
    await page.click("Apply bulk update");
    expect(lastSent()).toEqual([{ sku: "HONEY", quantity: 3 }]);
  });

  it("keeps a row that was added or changed while the update was running (W8-3)", async () => {
    let answer: (result: unknown) => void = () => undefined;
    api.mockReturnValue(new Promise((resolve) => (answer = resolve)));
    const page = await mount(AdminBulkInventoryForm, {});
    await page.type(ITEM(1), "MANGO-1KG");
    await page.type("Quantity, row 1", "4");
    await page.click("Apply bulk update");
    await page.click("Add row");
    await page.type(ITEM(2), "RICE-1KG");
    await act(async () => answer({ updated: 1, failed: [], batchId: "b1" }));
    expect(page.field(ITEM(1)).props.value).toBe("RICE-1KG");
    expect(() => page.field(ITEM(2))).toThrow();
  });

  it("says that nothing was updated when every row failed", async () => {
    api.mockResolvedValue({ updated: 0, failed: ["NOPE"], batchId: "b1" });
    const page = await mount(AdminBulkInventoryForm, {});
    await page.type(ITEM(1), "NOPE");
    await page.type("Quantity, row 1", "4");
    await page.click("Apply bulk update");
    expect(page.text()).toContain("Nothing was updated");
    expect(page.text()).not.toContain("Batch ID");
  });

  it("asks for a SKU or id when a row has none", async () => {
    const page = await mount(AdminBulkInventoryForm, {});
    await page.type("Quantity, row 1", "4");
    await page.click("Apply bulk update");
    expect(page.text()).toContain("Enter a SKU or a variant ID.");
    expect(api).not.toHaveBeenCalled();
  });
});

describe("AdminBulkInventoryForm with a repeated row (JADM-11)", () => {
  const fill = async (first: string, second: string) => {
    api.mockResolvedValue({ updated: 2, failed: [], batchId: "b1" });
    const page = await mount(AdminBulkInventoryForm, {});
    await page.type(ITEM(1), first);
    await page.type("Quantity, row 1", "4");
    await page.click("Add row");
    await page.type(ITEM(2), second);
    await page.type("Quantity, row 2", "5");
    await page.click("Apply bulk update");
    return page;
  };

  it.each([
    ["SKU", "MANGO-1KG", "MANGO-1KG "],
    ["variant ID", VARIANT_ID, VARIANT_ID.toUpperCase()],
  ])("names the earlier row when a %s is entered twice, and sends nothing", async (_name, first, second) => {
    const page = await fill(first, second);
    expect(page.text()).toContain("Already entered in row 1.");
    expect(page.field(ITEM(2)).props["aria-invalid"]).toBe(true);
    expect(api).not.toHaveBeenCalled();
  });

  it("takes SKUs that differ only in capitals as two variants, as the server does", async () => {
    await fill("MANGO-1KG", "mango-1kg");
    expect(sent().updates).toHaveLength(2);
  });
});

describe("AdminInventoryList (JADM-11)", () => {
  it("gives the reason and note of the row being edited a line of their own across the table", async () => {
    api.mockResolvedValue({
      items: [
        {
          id: "inv1",
          variantId: VARIANT_ID,
          quantity: 4,
          lowStockThreshold: 2,
          variant: { sku: "MANGO-1KG", name: "1 kg", product: { name: "Mango" } },
        },
      ],
      meta: { page: 1, limit: 20, total: 1, totalPages: 1 },
    });
    const page = await mount(AdminInventoryList, { onViewHistory: () => undefined });
    await page.click("Adjust stock for MANGO-1KG");

    let cell = page.field("Adjustment note").parentNode!;
    while (cell.nodeName !== "TD") cell = cell.parentNode!;
    expect(cell.props.colSpan).toBe(7);
    expect(cell.all().includes(page.field("Adjustment reason"))).toBe(true);
    expect(cell.all().includes(page.field("On-hand quantity"))).toBe(false);

    await page.type("On-hand quantity", "9");
    await page.type("Adjustment note", "recount");
    await page.click("Save");
    await act(async () => undefined);
    const patch = api.mock.calls.find(([, init]) => init?.method === "PATCH")!;
    expect(JSON.parse(patch[1].body as string)).toMatchObject({ quantity: 9 });
  });
});
