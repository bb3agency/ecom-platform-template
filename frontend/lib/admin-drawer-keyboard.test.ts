import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { mount } from "./test/mini-dom";
import { AdminCategoryForm } from "@/components/admin/AdminCategoryForm";
import { AdminCouponForm } from "@/components/admin/AdminCouponForm";
import { useModalFocus } from "@/hooks/use-modal-focus";
import { createElement } from "react";

const { api } = vi.hoisted(() => ({ api: vi.fn() }));
vi.mock("@/hooks/use-authenticated-api", () => ({ useAuthenticatedApi: () => api }));
vi.mock("@/contexts/admin-auth-context", () => ({
  useAdminAuth: () => ({ adminUser: { role: "ADMIN", permissions: ["coupons:write", "categories:write"] } }),
}));
vi.mock("@/contexts/admin-delivery-context", () => ({ useAdminDelivery: () => ({ deliveryEnabled: true }) }));
vi.mock("next/image", () => ({ default: () => null }));

const props = { open: true, onSaved: () => undefined, onClose: () => undefined };
const page = globalThis.document as unknown as { activeElement: unknown };

beforeEach(() => {
  api.mockReset().mockResolvedValue({ items: [], meta: { page: 1, limit: 100, total: 0, totalPages: 0 } });
});
afterEach(() => {
  page.activeElement = null;
});

describe("admin side panels with the keyboard", () => {
  // Enter in a field presses the submit button of the form around it.
  it.each([
    ["coupon", AdminCouponForm, "Create Coupon", "Coupon code is required"],
    ["category", AdminCategoryForm, "Create Category", "Name is required"],
  ])("Enter submits the %s form", async (_name, component, button, error) => {
    const form = await mount(component, props);
    expect(form.button(button).props.type).toBe("submit");
    await form.click(button);
    expect(form.text()).toContain(error);
  });

  it("Tab goes round inside the panel, and closing gives focus back", async () => {
    let trap: (event: unknown) => void = () => undefined;
    let panel: Record<string, unknown> = {};
    function Panel({ open }: { open: boolean }) {
      const { panelRef, trapFocus } = useModalFocus<HTMLDivElement>(open);
      trap = trapFocus as (event: unknown) => void;
      return open
        ? createElement("div", {
            ref: (node: HTMLDivElement | null) => {
              panelRef.current = node;
              if (node) panel = node as unknown as Record<string, unknown>;
            },
          })
        : null;
    }
    const opener = globalThis.document.createElement("button") as unknown as Record<string, unknown>;
    Object.assign(opener, { isConnected: true, focus: () => (page.activeElement = opener) });
    page.activeElement = opener;
    const view = await mount(Panel, { open: true });

    const control = (name: string) => {
      const node = { name, focus: () => void (page.activeElement = node) };
      return node;
    };
    const [first, last] = [control("first"), control("last")];
    panel.querySelectorAll = () => [first, last];
    panel.contains = (node: unknown) => node === first || node === last;
    const tab = (shiftKey = false) => trap({ key: "Tab", shiftKey, preventDefault: () => undefined });

    page.activeElement = last;
    tab();
    expect(page.activeElement).toBe(first);
    tab(true);
    expect(page.activeElement).toBe(last);
    page.activeElement = opener;
    tab();
    expect(page.activeElement).toBe(first);

    await view.rerender({ open: false });
    expect(page.activeElement).toBe(opener);
  });
});
