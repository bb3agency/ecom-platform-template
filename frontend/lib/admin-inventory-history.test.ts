import { beforeEach, describe, expect, it, vi } from "vitest";

import { mount, settle } from "./test/mini-dom";
import { AdminInventoryHistoryPanel } from "@/components/admin/AdminInventoryHistoryPanel";
import { notifyAdminDataChanged } from "@/lib/admin-data-refresh";

const { api } = vi.hoisted(() => ({ api: vi.fn() }));
vi.mock("next/link", () => ({ default: () => null }));
vi.mock("@/hooks/use-authenticated-api", () => ({ useAuthenticatedApi: () => api }));

const history = (reason: string) => ({
  items: [
    {
      id: reason,
      type: "MANUAL_ADJUST",
      delta: 1,
      quantityBefore: 1,
      quantityAfter: 2,
      reason,
      createdAt: "2026-12-01T10:00:00.000Z",
    },
  ],
  page: 1,
  limit: 20,
  total: 1,
  totalPages: 1,
});

beforeEach(() => {
  api.mockReset();
  api.mockImplementation(async (url: string) => history(`stock of ${url.split(/[/?]/)[4]}`));
});

describe("AdminInventoryHistoryPanel", () => {
  it("asks for another variant only when Load history is pressed", async () => {
    const page = await mount(AdminInventoryHistoryPanel, { initialVariantId: "A" });
    await page.type("Variant ID", "C");
    expect(api).toHaveBeenCalledTimes(1);
    await page.click("Load history");
    expect(api).toHaveBeenCalledTimes(2);
    expect(page.text()).toContain("stock of C");
  });

  it("shows the variant asked for last, also when an earlier answer arrives later", async () => {
    let answerA: (value: unknown) => void = () => undefined;
    api.mockImplementationOnce(() => new Promise((resolve) => (answerA = resolve)));
    const page = await mount(AdminInventoryHistoryPanel, { initialVariantId: "A" });
    await page.rerender({ initialVariantId: "B" });
    answerA(history("stock of A"));
    await settle();
    expect(page.text()).toContain("stock of B");
  });

  it("reloads the variant on screen after a stock change", async () => {
    const page = await mount(AdminInventoryHistoryPanel, { initialVariantId: "A" });
    api.mockResolvedValue(history("new adjustment"));
    notifyAdminDataChanged("inventory");
    await settle();
    expect(page.text()).toContain("new adjustment");
  });
});
