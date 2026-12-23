import { createElement } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { mount, settle } from "./test/mini-dom";
import { AdminCustomerDetailPanel } from "@/components/admin/AdminCustomerDetailPanel";
import { ApiError } from "@/lib/api";
import { useAuthStore } from "@/stores/auth";
import type { User } from "@/types/user";

const { api } = vi.hoisted(() => ({ api: vi.fn() }));
vi.mock("next/link", () => ({ default: () => null }));
vi.mock("@/hooks/use-authenticated-api", () => ({ useAuthenticatedApi: () => api }));
/** The real confirm dialog, in place of the pop-up layer that needs a full browser. */
vi.mock("@/components/ui/alert-dialog", () => {
  const Show = ({ children }: { children?: React.ReactNode }) => createElement("div", null, children);
  return {
    AlertDialog: ({ open, children }: { open: boolean; children?: React.ReactNode }) => (open ? Show({ children }) : null),
    AlertDialogClose: Show,
    AlertDialogContent: Show,
    AlertDialogDescription: Show,
    AlertDialogTitle: Show,
  };
});

const profile = {
  id: "u1", firstName: "Asha", lastName: "Rao", email: "asha@example.com", phone: null, isBanned: false,
  bannedAt: null, bannedReason: null, addresses: [], createdAt: "2026-12-01T00:00:00.000Z",
};
let fail: Error | null = null;
const sent = (method: string) => api.mock.calls.filter(([, init]) => init?.method === method).map(([, init]) => init);

beforeEach(() => {
  fail = null;
  api.mockReset().mockImplementation(async (url: string, init?: { method?: string }) => {
    if (init?.method) {
      if (fail) throw fail;
      return {};
    }
    if (url.includes("/orders?")) return { items: [], meta: { page: 1, limit: 20, total: 0, totalPages: 0 } };
    return url.endsWith("/notes") ? [] : profile;
  });
  useAuthStore.setState({ user: { id: "a1", role: "ADMIN", permissions: ["users:read", "users:write"] } as unknown as User });
});

describe("customer note (B5-7)", () => {
  it("repeats the same request after a lost answer, and a new note is a new request", async () => {
    const page = await mount(AdminCustomerDetailPanel, { customerId: "u1" });
    await page.type("New admin note", "Calls in the evening");
    fail = new TypeError("Failed to fetch");
    await page.click("Add note");
    fail = null;
    await page.click("Add note");
    expect(page.text()).toContain("Note added.");
    await page.type("New admin note", "Calls in the evening");
    await page.click("Add note");
    const keys = sent("POST").map((init) => init.idempotencyKey);
    expect(keys).toHaveLength(3);
    expect(keys[1]).toBe(keys[0]);
    expect(keys[2]).not.toBe(keys[0]);
  });
});

describe("a refused ban", () => {
  it("keeps the dialog with the typed reason and says why, and closes once it works", async () => {
    const page = await mount(AdminCustomerDetailPanel, { customerId: "u1" });
    await page.click("Ban customer");
    await page.type("Reason (required)", "Refused three COD parcels");
    fail = new ApiError("CONFLICT", "This account is an administrator.", 409);
    await page.click("Ban Customer");
    await settle();
    expect(page.field("Reason (required)").props.value).toBe("Refused three COD parcels");
    expect(page.text()).toContain("This account is an administrator.");

    fail = null;
    await page.click("Ban Customer");
    await settle();
    expect(JSON.parse(sent("PATCH").at(-1)!.body)).toEqual({ reason: "Refused three COD parcels" });
    expect(() => page.field("Reason (required)")).toThrow();
    expect(page.text()).toContain("Customer banned.");
  });
});
