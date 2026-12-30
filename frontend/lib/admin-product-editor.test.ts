import { act } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { mount, settle } from "./test/mini-dom";
import { AdminProductEditor } from "@/components/admin/AdminProductEditor";
import { ApiError } from "@/lib/api";

const { api, toast, push, store } = vi.hoisted(() => ({
  store: { gstInvoicingEnabled: false },
  api: vi.fn(),
  push: vi.fn(),
  toast: { success: vi.fn(), error: vi.fn(), info: vi.fn(), warning: vi.fn() },
}));
vi.mock("@/lib/toast", () => ({ toast }));
vi.mock("next/navigation", () => ({ useRouter: () => ({ push }) }));
vi.mock("next/link", () => ({ default: () => null }));
vi.mock("next/image", () => ({ default: () => null }));
vi.mock("@/components/admin/AdminRowActionsMenu", () => ({ AdminRowActionsMenu: () => null }));
vi.mock("@/components/admin/AdminCopyLinkButton", () => ({ AdminCopyLinkButton: () => null }));
vi.mock("@/components/ui/confirm-dialog", () => ({
  useConfirm: () => ({ confirm: async () => true, confirmDialog: null }),
}));
vi.mock("@/hooks/use-authenticated-api", () => ({ useAuthenticatedApi: () => api }));
vi.mock("@/contexts/admin-auth-context", () => ({
  useAdminAuth: () => ({ adminUser: { role: "ADMIN", permissions: ["products:read", "products:write"] } }),
}));
vi.mock("@/contexts/admin-delivery-context", () => ({ useAdminDelivery: () => ({ deliveryEnabled: true }) }));
vi.mock("@/lib/storefront-settings", () => ({
  fetchPublicStoreConfigClient: async () => store,
}));

interface Call {
  method: string;
  url: string;
  key?: string;
  body: Record<string, unknown>;
}

const variant = (id: string, weight: number | null) => ({
  id,
  sku: `SKU-${id}`,
  name: `Pack ${id}`,
  price: 10000,
  compareAtPrice: null,
  weight,
  packageLengthCm: 10,
  packageWidthCm: 10,
  packageHeightCm: 10,
  keepUpright: false,
  isActive: true,
  inventory: { quantity: 5, lowStockThreshold: 3 },
});

let calls: Call[];
let server: Record<string, unknown> & { variants: ReturnType<typeof variant>[] };
let failNextCreate: unknown;
/** Set to keep the product reload waiting, so the screen is drawn in between. */
let reload: Promise<void> | null;

beforeEach(() => {
  vi.clearAllMocks();
  calls = [];
  store.gstInvoicingEnabled = false;
  failNextCreate = null;
  reload = null;
  server = {
    id: "p1",
    name: "Mango",
    slug: "mango",
    description: "Sweet",
    metaDescription: null,
    tags: [],
    isFeatured: false,
    isActive: true,
    category: { id: "c1", name: "Fruit", slug: "fruit" },
    images: [
      { id: "i1", url: "/api/v1/media/products/a.png", altText: "a", sortOrder: 0 },
      { id: "i2", url: "/api/v1/media/products/b.png", altText: "b", sortOrder: 4 },
    ],
    variants: [variant("A", 500), variant("B", 700)],
  };
  api.mockImplementation(
    async (url: string, init: { method?: string; body?: string; idempotencyKey?: string } = {}) => {
      const method = init.method ?? "GET";
      if (method === "GET") {
        if (url.startsWith("/admin/categories")) {
          return {
            items: [{ id: "c1", name: "Fruit", slug: "fruit", isActive: true }],
            meta: { page: 1, limit: 100, total: 1, totalPages: 1 },
          };
        }
        await reload;
        return structuredClone(server);
      }
      const body = init.body ? (JSON.parse(init.body) as Record<string, unknown>) : {};
      calls.push({ method, url, key: init.idempotencyKey, body });
      if (method === "POST" && url === "/admin/products" && failNextCreate) {
        const error = failNextCreate;
        failNextCreate = null;
        throw error;
      }
      const id = /variants\/(\w)$/.exec(url)?.[1];
      if (id) {
        server.variants = server.variants.map((v) => (v.id === id ? { ...v, ...body } : v));
        // A variant write answers without the stock figures.
        return JSON.parse(
          JSON.stringify({ ...server.variants.find((v) => v.id === id), inventory: undefined }),
        );
      }
      return structuredClone(server);
    },
  );
});

async function openEditor() {
  const page = await mount(AdminProductEditor, { productId: "p1" });
  calls = [];
  return page;
}
const variantCalls = () => calls.filter((call) => call.url.includes("/variants/"));

async function openCreateForm() {
  const page = await mount(AdminProductEditor, {});
  await page.type("Product Name", "Guava");
  await page.type("Description", "Fresh");
  await page.type("SKU", "GUAVA");
  await page.type("Price", "50");
  await page.type("Weight (g)", "500");
  return page;
}

describe("editing a product", () => {
  it("clears weight and box size with null when they are emptied in the top form", async () => {
    const page = await openEditor();
    await page.type("Weight (g)", "");
    await page.type("Box Length (cm)", "");
    await page.click("Save Changes");
    expect(variantCalls()[0]?.body).toEqual({ weight: null, packageLengthCm: null });
  });

  it("does not write back an old price when only the description changed", async () => {
    const page = await openEditor();
    server.variants[0]!.price = 12000; // someone else, meanwhile
    await page.type("Description", "Very sweet");
    await page.click("Save Changes");
    expect(variantCalls()).toEqual([]);
    expect(page.field("Price").props.value).toBe("120");

    await page.click("Save Changes");
    expect(variantCalls()).toEqual([]);
  });

  it("sends only the price when only the price changed", async () => {
    const page = await openEditor();
    await page.type("Price", "150");
    await page.click("Save Changes");
    expect(variantCalls().map((call) => call.body)).toEqual([{ price: 15000 }]);
  });

  it.each([
    ["1.5", 1.5],
    ["0.25", 0.25],
  ])("saves a GST rate of %s as typed", async (typed, sent) => {
    store.gstInvoicingEnabled = true;
    const page = await openEditor();
    await page.type("GST Rate (%)", typed);
    await page.click("Save Changes");
    expect(calls[0]!.body.attributes).toMatchObject({ gstRate: sent });
  });

  it("shows a rate stored as 0.18 as 18 and leaves it alone when the HSN code changes", async () => {
    store.gstInvoicingEnabled = true;
    server.attributes = { gstRate: 0.18 };
    const page = await openEditor();
    expect(page.field("GST Rate (%)").props.value).toBe("18");
    await page.type("4 to 8 digits — leave blank if unsure", "0804");
    await page.click("Save Changes");
    expect(calls[0]!.body.attributes).toEqual({ hsnCode: "0804" });
  });

  it("keeps the GST rate and other details of a product saved for something else (JCON-1)", async () => {
    store.gstInvoicingEnabled = true;
    server.attributes = { gstRate: 18, hsnCode: "33049990", fssaiNumber: "10012345678901" };
    const page = await openEditor();
    expect(page.field("GST Rate (%)").props.value).toBe("18");
    await page.type("Product Name", "Mango Alphonso");
    await page.click("Save Changes");
    // Not sent at all, so the server keeps what it has.
    expect(calls.map((call) => call.body)).toEqual([{ name: "Mango Alphonso" }]);
  });

  it("shows a stored rate of 0 as 0 and keeps it", async () => {
    store.gstInvoicingEnabled = true;
    server.attributes = { gstRate: 0 };
    const page = await openEditor();
    expect(page.field("GST Rate (%)").props.value).toBe("0");
    await page.type("4 to 8 digits — leave blank if unsure", "0804");
    await page.click("Save Changes");
    expect(calls[0]!.body.attributes).toEqual({ hsnCode: "0804" });
  });

  it("shows a stored rate of 0.25 as 0.25", async () => {
    store.gstInvoicingEnabled = true;
    server.attributes = { gstRate: 0.25 };
    const page = await openEditor();
    expect(page.field("GST Rate (%)").props.value).toBe("0.25");
  });

  it("shows what the top form saved in the variants table too", async () => {
    const page = await openEditor();
    expect(page.rowInputs("SKU-A")).toContain("500");
    await page.type("Weight (g)", "800");
    await page.click("Save Changes");
    expect(page.rowInputs("SKU-A")).toContain("800");
  });

  it("keeps unsaved typing in the other rows when one row is saved", async () => {
    const page = await openEditor();
    await page.typeInRow("SKU-B", "100", "222");
    await page.typeInRow("SKU-A", "Pack A", "Pack A2");
    let finishReload = () => {};
    reload = new Promise((resolve) => (finishReload = resolve));
    await page.clickInRow("SKU-A", "Save");
    finishReload();
    await settle();
    expect(variantCalls()).toHaveLength(1);
    expect(page.rowInputs("SKU-B")).toContain("222");
    expect(page.field("Weight (g)").props.value).toBe("500");
  });

  it("keeps unsaved typing in the first row when the top form is saved (AX-4)", async () => {
    const page = await openEditor();
    await page.typeInRow("SKU-A", "Pack A", "Pack A2");
    await page.type("Price", "150.00");
    await page.click("Save Changes");
    expect(variantCalls().map((call) => call.body)).toEqual([{ price: 15000 }]);
    expect(page.rowInputs("SKU-A").slice(0, 3)).toEqual(["SKU-A", "Pack A2", "150"]);
    expect(page.field("Price").props.value).toBe("150");

    await page.clickInRow("SKU-A", "Save");
    expect(variantCalls().at(-1)!.body).toEqual({ name: "Pack A2" });
  });

  it("keeps unsaved typing at the top when the first row is saved (AX-4)", async () => {
    const page = await openEditor();
    await page.type("Weight (g)", "800");
    await page.typeInRow("SKU-A", "100", "120.00");
    await page.clickInRow("SKU-A", "Save");
    expect(variantCalls().map((call) => call.body)).toEqual([{ price: 12000 }]);
    expect(page.field("Price").props.value).toBe("120");
    expect(page.field("Weight (g)").props.value).toBe("800");
    expect(page.rowInputs("SKU-A").slice(2, 5)).toEqual(["120", "", "500"]);

    await page.click("Save Changes");
    expect(variantCalls().at(-1)!.body).toEqual({ weight: 800 });
  });

  it("keeps typing in a row whose own save failed when the top form is saved (AX-4)", async () => {
    const page = await openEditor();
    await page.typeInRow("SKU-A", "Pack A", "Pack A2");
    api.mockRejectedValueOnce(new ApiError("INTERNAL_ERROR", "Failed", 500));
    await page.clickInRow("SKU-A", "Save");
    await page.type("Price", "150");
    await page.click("Save Changes");
    expect(page.rowInputs("SKU-A")).toContain("Pack A2");
  });

  it("does not save a number it cannot read", async () => {
    const page = await openEditor();
    await page.type("Compare-at price", "1,299");
    await page.click("Save Changes");
    expect(calls).toEqual([]);
    expect(toast.error).toHaveBeenCalledWith(expect.stringContaining("Compare-at price"));
  });

  it.each([
    ["Weight (g)", "5-00", "Weight"],
    ["Box Length (cm)", "1-", "Box length"],
    ["Low stock threshold", "1-", "Low stock threshold"],
  ])("does not take an unreadable %s as left blank (N6-1)", async (label, typed, message) => {
    const page = await openEditor();
    await page.type(label, typed);
    await page.click("Save Changes");
    expect(calls).toEqual([]);
    expect(page.field(label).props["aria-invalid"]).toBe(true);
    expect(toast.error).toHaveBeenCalledWith(expect.stringContaining(message));
  });

  it.each(["12-", "18%", "101", "-5"])("does not save a GST rate of %s (N6-1)", async (typed) => {
    store.gstInvoicingEnabled = true;
    server.attributes = { gstRate: 18 };
    const page = await openEditor();
    await page.type("GST Rate (%)", typed);
    await page.click("Save Changes");
    expect(calls).toEqual([]);
    expect(page.field("GST Rate (%)").props["aria-invalid"]).toBe(true);
    expect(toast.error).toHaveBeenCalledWith(expect.stringContaining("GST rate must be a number from 0 to 100"));

    await page.type("GST Rate (%)", "12");
    await page.click("Save Changes");
    expect(calls.map((call) => call.body)).toEqual([{ attributes: { gstRate: 12 } }]);
  });

  it("does not take an unreadable weight in a row as left blank (N6-1)", async () => {
    const page = await openEditor();
    await page.typeInRow("SKU-A", "500", "5-00");
    await page.clickInRow("SKU-A", "Save");
    expect(calls).toEqual([]);
    expect(toast.error).toHaveBeenCalledWith(expect.stringContaining("Weight"));
  });

  it("does not save a row with a number it cannot read", async () => {
    const page = await openEditor();
    await page.typeInRow("SKU-A", "", "1,299");
    await page.clickInRow("SKU-A", "Save");
    expect(calls).toEqual([]);
    expect(toast.error).toHaveBeenCalledWith(expect.stringContaining("Compare-at price"));

    // AX-5: the same mistake again is answered again.
    await page.clickInRow("SKU-A", "Save");
    expect(calls).toEqual([]);
    expect(toast.error).toHaveBeenCalledTimes(2);
  });

  it("puts an image added by URL after the last one", async () => {
    const page = await openEditor();
    await page.type("https://example.com/product.jpg", "https://cdn.example.com/c.jpg");
    await page.click("Add URL");
    expect(calls[0]).toMatchObject({ url: "/admin/products/p1/images", body: { sortOrder: 5 } });
  });

  it("offers no description buttons that do nothing", async () => {
    const page = await openEditor();
    expect(page.hasButton("Bold")).toBe(false);
  });
});

describe("two admins on one product (JADM-19)", () => {
  const productCalls = () => calls.filter((call) => call.url === "/admin/products/p1");

  it("sends only the field that changed, and shows what the other admin saved", async () => {
    const page = await openEditor();
    server.description = "Written by someone else";
    server.name = "Guava";
    await page.type("Product Name", "Guava");
    await page.click("Save Changes");
    expect(productCalls().map((call) => call.body)).toEqual([{ name: "Guava" }]);
    expect(page.field("Description").props.value).toBe("Written by someone else");

    await page.type("Product Name", "Guava 2");
    await page.click("Save Changes");
    expect(productCalls()[1]!.body).toEqual({ name: "Guava 2" });
  });

  it("does not send the other admin's field back after a row save refreshed the product", async () => {
    const page = await openEditor();
    server.description = "Written by someone else";
    await page.typeInRow("SKU-B", "100", "120");
    await page.clickInRow("SKU-B", "Save");
    await page.type("Product Name", "Guava");
    await page.click("Save Changes");
    expect(productCalls().map((call) => call.body)).toEqual([{ name: "Guava" }]);
  });

  it("does not send an old GST rate when only the HSN code changed (AX-1)", async () => {
    store.gstInvoicingEnabled = true;
    server.attributes = { gstRate: 5, hsnCode: "0804", fssaiNumber: "10012345678901" };
    const page = await openEditor();
    server.attributes = { gstRate: 18, hsnCode: "0804", fssaiNumber: "10012345678901" };
    await page.type("4 to 8 digits — leave blank if unsure", "0910");
    await page.click("Save Changes");
    expect(productCalls().map((call) => call.body)).toEqual([{ attributes: { hsnCode: "0910" } }]);
    expect(page.field("GST Rate (%)").props.value).toBe("18");
  });

  it("saves a short description that was emptied", async () => {
    server.metaDescription = "Old text";
    const page = await openEditor();
    await page.type("Short Description", "");
    await page.click("Save Changes");
    expect(productCalls().map((call) => call.body)).toEqual([{ metaDescription: null }]);
  });

  it("sends nothing when nothing changed", async () => {
    const page = await openEditor();
    await page.click("Save Changes");
    await page.clickInRow("SKU-A", "Save");
    expect(calls).toEqual([]);
    expect(toast.info).toHaveBeenCalledTimes(2);
  });

  it("sends only the changed field of a size", async () => {
    const page = await openEditor();
    server.variants[1]!.weight = 750; // someone else, meanwhile
    await page.typeInRow("SKU-B", "100", "120");
    await page.clickInRow("SKU-B", "Save");
    expect(variantCalls().map((call) => call.body)).toEqual([{ price: 12000 }]);
  });
});

describe("the size order", () => {
  it("saves the Pricing fields to the size that is first after a reorder", async () => {
    server.variants[1]!.price = 25000;
    const page = await openEditor();
    api.mockImplementationOnce(async () => {
      server.variants.reverse();
      return structuredClone(server);
    });
    let row = page.button("Drag to reorder variant").parentNode!; // the first row, SKU-A
    while (row.nodeName !== "TR") row = row.parentNode!;
    const drop = { preventDefault: () => undefined, dataTransfer: { getData: () => "B" } };
    (row.props.onDrop as (event: unknown) => void)(drop);
    await settle();
    expect(page.field("Price").props.value).toBe("250");

    await page.type("Weight (g)", "900");
    await page.click("Save Changes");
    expect(variantCalls().map(({ url, body }) => [url, body])).toEqual([
      ["/admin/products/p1/variants/B", { weight: 900 }],
    ]);
  });
});

describe("a product that cannot be shown", () => {
  it("says so when the product does not exist, without a form", async () => {
    api.mockRejectedValue(new ApiError("NOT_FOUND", "Product not found", 404));
    const page = await mount(AdminProductEditor, { productId: "nope" });
    expect(page.text()).toContain("Product not found");
    expect(page.hasButton("Save Changes")).toBe(false);
    expect(page.hasButton("Restore")).toBe(false);
  });

  it("offers another try, without a form, when the product could not be loaded", async () => {
    api.mockRejectedValueOnce(new ApiError("INTERNAL_ERROR", "Failed", 500));
    api.mockRejectedValueOnce(new ApiError("INTERNAL_ERROR", "Failed", 500));
    const page = await mount(AdminProductEditor, { productId: "p1" });
    expect(page.hasButton("Save Changes")).toBe(false);
    await page.click("Try again");
    expect(page.field("Product Name").props.value).toBe("Mango");
  });
});

describe("creating a product", () => {
  it("lets the store's low-stock default apply unless a threshold is typed", async () => {
    const page = await openCreateForm();
    await page.click("Save Product");
    const [first] = calls[0]!.body.variants as Record<string, unknown>[];
    expect(first).not.toHaveProperty("lowStockThreshold");
  });

  it("does not create a product with a GST rate it cannot read (N6-1)", async () => {
    store.gstInvoicingEnabled = true;
    const page = await openCreateForm();
    await page.type("GST Rate (%)", "12-");
    await page.click("Save Product");
    expect(calls).toEqual([]);
    expect(toast.error).toHaveBeenCalledWith(expect.stringContaining("GST rate"));
  });

  it("does not create a product with an opening stock it cannot read", async () => {
    const page = await openCreateForm();
    await page.type("Opening stock quantity", "1,000");
    await page.click("Save Product");
    expect(calls).toEqual([]);
    expect(toast.error).toHaveBeenCalledWith(expect.stringContaining("Opening stock"));
  });

  it.each([
    ["a timeout", new ApiError("REQUEST_TIMEOUT", "Timed out", 408)],
    ["a network error", new TypeError("Failed to fetch")],
    ["a server error", new ApiError("INTERNAL_ERROR", "Failed", 503)],
  ])("sends the same key again after %s, and a new one once the form changed", async (_name, error) => {
    const page = await openCreateForm();
    failNextCreate = error;
    await page.click("Save Product");
    failNextCreate = error;
    await page.click("Save Product");
    expect(calls).toHaveLength(2);
    expect(calls[1]!.key).toBe(calls[0]!.key);

    await page.type("Price", "60");
    await page.click("Save Product");
    expect(calls[2]!.key).not.toBe(calls[0]!.key);
    expect(push).toHaveBeenCalledTimes(1);
  });

  it("uses a new key after the backend refused the product", async () => {
    const page = await openCreateForm();
    failNextCreate = new ApiError("CONFLICT", "Slug already exists", 409, { hintKey: "state_conflict" });
    await page.click("Save Product");
    await page.click("Save Product");
    expect(calls[1]!.key).not.toBe(calls[0]!.key);
  });
});

describe("an image the storage refuses (K6-2)", () => {
  const refused = "Cloudflare R2 upload failed (InvalidAccessKeyId 403): bad key. Verify R2 credentials in Ops → Product Media.";

  it.each([
    ["an existing product", openEditor, refused],
    ["a new product", openCreateForm, `Product created but image upload failed: ${refused} You can add images from the edit page.`],
  ])("names the reason for %s", async (_name, open, text) => {
    vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:x");
    const page = await open();
    const answer = api.getMockImplementation()!;
    api.mockImplementation(async (url: string, init?: object) => {
      if (url.endsWith("/images/upload")) throw new ApiError("INTERNAL_ERROR", refused, 422);
      return answer(url, init);
    });
    let top = page.button("Save");
    while (top.parentNode) top = top.parentNode;
    const picker = top.all().find((node) => node.props.type === "file")!;
    const target = { files: [new File(["x"], "a.png", { type: "image/png" })], value: "" };
    await act(async () => (picker.props.onChange as (event: unknown) => void)({ target }));
    await settle();
    if (open === openCreateForm) await page.click("Save Product");
    expect(toast.error).toHaveBeenCalledWith(text);
  });
});
