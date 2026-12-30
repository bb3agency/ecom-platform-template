import { act } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { mount } from "./test/mini-dom";
import { AdminCategoriesList } from "@/components/admin/AdminCategoriesList";
import { AdminCategoryEditor } from "@/components/admin/AdminCategoryEditor";
import { AdminCategoryForm } from "@/components/admin/AdminCategoryForm";
import { ApiError } from "@/lib/api";

const { api, upload, toast, links, admin } = vi.hoisted(() => ({
  api: vi.fn(),
  upload: vi.fn(),
  toast: { success: vi.fn(), error: vi.fn(), info: vi.fn(), warning: vi.fn() },
  links: [] as string[],
  admin: { role: "ADMIN", permissions: [] as string[] },
}));
vi.mock("@/lib/toast", () => ({ toast }));
vi.mock("next/navigation", async () => (await import("./test/address-bar")).navigation);
vi.mock("next/link", async () => {
  const React = await import("react");
  return {
    default: ({ children, href }: { children: React.ReactNode; href: string }) => {
      links.push(href);
      return React.createElement("a", { href }, children);
    },
  };
});
vi.mock("@/contexts/admin-auth-context", () => ({
  useAdminAuth: () => ({ adminUser: admin }),
}));
vi.mock("next/image", () => ({ default: () => null }));
vi.mock("@/lib/admin-product-media", () => ({ uploadAdminCategoryImage: upload }));
vi.mock("@/hooks/use-authenticated-api", () => ({ useAuthenticatedApi: () => api }));

const props = { open: true, onSaved: () => undefined, onClose: () => undefined };
const creates = () => api.mock.calls.filter(([, init]) => init?.method === "POST");
let failNextCreate: unknown;

beforeEach(() => {
  api.mockReset();
  upload.mockReset();
  vi.clearAllMocks();
  links.length = 0;
  admin.permissions = ["categories:read", "categories:write"];
  failNextCreate = null;
  api.mockImplementation(async (_url: string, init?: { method?: string }) => {
    if (init?.method !== "POST") return { items: [], meta: { page: 1, limit: 100, total: 0, totalPages: 0 } };
    if (failNextCreate) {
      const error = failNextCreate;
      failNextCreate = null;
      throw error;
    }
    return { id: "c1" };
  });
  vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:x");
  vi.spyOn(URL, "revokeObjectURL").mockReturnValue(undefined);
});

describe("AdminCategoryForm", () => {
  it("does not give a new category the image picked for the one before", async () => {
    const page = await mount(AdminCategoryForm, props);
    await page.pickFile("Upload category image", new File(["x"], "sarees.png"));
    expect(page.hasButton("Remove")).toBe(true);
    await page.rerender({ ...props, open: false });
    await page.rerender(props);
    expect(page.hasButton("Remove")).toBe(false);
    await page.type("Name shown to customers", "Kurtas");
    await page.click("Create Category");
    expect(creates()).toHaveLength(1);
    expect(upload).not.toHaveBeenCalled();
  });

  it("sends the same key when Save is pressed again after a network error, a new one after a change", async () => {
    const page = await mount(AdminCategoryForm, props);
    await page.type("Name shown to customers", "Kurtas");
    failNextCreate = new TypeError("Failed to fetch");
    await page.click("Create Category");
    failNextCreate = new TypeError("Failed to fetch");
    await page.click("Create Category");
    await page.type("e.g. your-category-name", "kurtas-2");
    await page.click("Create Category");
    const [first, second, third] = creates().map(([, init]) => init.idempotencyKey as string);
    expect(second).toBe(first);
    expect(third).toBeDefined();
    expect(third).not.toBe(first);
  });
});

describe("a save that ends after another category was opened", () => {
  const category = (id: string) => ({ id, name: `Name ${id}`, slug: id, isActive: true, parentId: null, imageUrl: null }) as never;

  it("closes only the drawer of the category that was saved", async () => {
    vi.useFakeTimers();
    try {
      const onClose = vi.fn();
      const onSaved = vi.fn();
      const show = (id: string) => ({ open: true, onClose, onSaved, category: category(id) });
      const page = await mount(AdminCategoryForm, show("a"));
      await page.type("Name shown to customers", "Rice");
      await page.click("Save Changes");
      await page.rerender({ ...show("a"), open: false });
      await page.rerender(show("b"));
      await act(async () => vi.advanceTimersByTimeAsync(700));
      expect(onSaved).toHaveBeenCalledTimes(1);
      expect(onClose).not.toHaveBeenCalled();

      await page.type("Name shown to customers", "Oil");
      await page.click("Save Changes");
      await act(async () => vi.advanceTimersByTimeAsync(700));
      expect(onClose).toHaveBeenCalledTimes(1);
      await page.unmount();
    } finally {
      vi.useRealTimers();
    }
  });
});

const REFUSED = "Cloudflare R2 upload failed (InvalidAccessKeyId 403): bad key. Verify R2 credentials in Ops → Product Media.";

describe("an image the storage refuses (K6-2)", () => {
  const png = () => new File(["x"], "sarees.png");
  beforeEach(() => {
    upload.mockRejectedValue(new ApiError("INTERNAL_ERROR", REFUSED, 422));
  });

  it("names the reason after creating a category", async () => {
    for (const page of [await mount(AdminCategoryForm, props), await mount(AdminCategoryEditor, {})]) {
      toast.error.mockClear();
      await page.type("Name shown to customers", "Kurtas");
      await page.pickFile("Upload category image", png());
      await page.click("Create Category");
      expect(toast.error).toHaveBeenCalledWith(`Category created, but the image upload failed: ${REFUSED}`);
    }
  });

  it("names the reason while editing one", async () => {
    api.mockImplementation(async (url: string) =>
      url === "/admin/categories/c1" ? rice : { items: [rice], meta: { page: 1, limit: 100, total: 1, totalPages: 1 } },
    );
    for (const page of [await mount(AdminCategoryForm, { ...props, category: rice }), await mount(AdminCategoryEditor, { categoryId: "c1" })]) {
      toast.error.mockClear();
      await page.pickFile("Upload category image", png());
      expect(toast.error).toHaveBeenCalledWith(REFUSED);
    }
  });
});

describe("AdminCategoryEditor", () => {
  it("keeps unsaved typing when an image is uploaded", async () => {
    const rice = { id: "c1", name: "Rice", slug: "rice", parentId: null, imageUrl: null, isActive: true };
    api.mockImplementation(async (url: string) =>
      url === "/admin/categories/c1" ? rice : { items: [rice], meta: { page: 1, limit: 100, total: 1, totalPages: 1 } },
    );
    upload.mockResolvedValue("/api/v1/media/rice.png");
    const page = await mount(AdminCategoryEditor, { categoryId: "c1" });
    await page.type("Name shown to customers", "Rice and grains");
    await page.pickFile("Upload category image", new File(["x"], "rice.png"));
    expect(upload).toHaveBeenCalledTimes(1);
    expect(page.field("Name shown to customers").props.value).toBe("Rice and grains");
  });

  it("sends the same key when Save is pressed again after a network error", async () => {
    const page = await mount(AdminCategoryEditor, {});
    await page.type("Name shown to customers", "Kurtas");
    failNextCreate = new TypeError("Failed to fetch");
    await page.click("Create Category");
    await page.click("Create Category");
    const [first, second] = creates().map(([, init]) => init.idempotencyKey as string);
    expect(first).toBeDefined();
    expect(second).toBe(first);
  });
});

const rice = {
  id: "c1",
  name: "Rice",
  slug: "rice",
  parentId: null,
  imageUrl: "/api/v1/media/old.png",
  isActive: true,
  createdAt: "2026-12-01T00:00:00.000Z",
  updatedAt: "2026-12-01T00:00:00.000Z",
};
const NAME = "Name shown to customers";

describe.each([
  ["drawer", () => mount(AdminCategoryForm, { ...props, category: rice }), "Remove"],
  ["page", () => mount(AdminCategoryEditor, { categoryId: "c1" }), "Remove image"],
])("editing a category in the %s (AX-3)", (_where, open, removeButton) => {
  /** The stored category; another admin may change it while the form is open. */
  let stored: typeof rice;
  const patches = () =>
    api.mock.calls.filter(([, init]) => init?.method === "PATCH").map(([, init]) => JSON.parse(init.body as string));

  beforeEach(() => {
    stored = { ...rice };
    api.mockImplementation(async (url: string, init?: { method?: string; body?: string }) => {
      if (init?.method === "PATCH") {
        stored = { ...stored, ...JSON.parse(init.body!) };
        return stored;
      }
      return url === "/admin/categories/c1"
        ? { ...stored }
        : { items: [stored], meta: { page: 1, limit: 100, total: 1, totalPages: 1 } };
    });
    upload.mockImplementation(async () => (stored.imageUrl = "/api/v1/media/new.png"));
  });

  it("sends only the name when only the name changed", async () => {
    const page = await open();
    stored = { ...stored, isActive: false, imageUrl: "/api/v1/media/theirs.png" };
    await page.type(NAME, "Rice and grains");
    await page.click("Save Changes");
    expect(patches()).toEqual([{ name: "Rice and grains" }]);
    expect(stored).toMatchObject({ isActive: false, imageUrl: "/api/v1/media/theirs.png" });
  });

  it("sends nothing when nothing changed, and says so", async () => {
    const page = await open();
    await page.click("Save Changes");
    expect(patches()).toEqual([]);
    expect(toast.info).toHaveBeenCalledWith("No changes to save.");
  });

  it("keeps a picture uploaded in the open form, and can remove it again", async () => {
    const page = await open();
    await page.pickFile("Upload category image", new File(["x"], "rice.png"));
    expect(toast.success).toHaveBeenCalledWith("Category image uploaded.");
    await page.type(NAME, "Rice and grains");
    await page.click("Save Changes");
    expect(patches()).toEqual([{ name: "Rice and grains" }]);
    expect(stored.imageUrl).toBe("/api/v1/media/new.png");
    await page.unmount();

    const again = await open();
    await again.pickFile("Upload category image", new File(["x"], "rice.png"));
    await again.click(removeButton);
    await again.click("Save Changes");
    expect(patches().at(-1)).toMatchObject({ imageUrl: null });
  });
});

describe("AdminCategoryEditor after a save (AX-3)", () => {
  it("shows what the other admin saved and does not send it back", async () => {
    let stored = { ...rice };
    api.mockImplementation(async (url: string, init?: { method?: string; body?: string }) => {
      if (init?.method === "PATCH") stored = { ...stored, ...JSON.parse(init.body!) };
      return url === "/admin/categories/c1"
        ? { ...stored }
        : { items: [stored], meta: { page: 1, limit: 100, total: 1, totalPages: 1 } };
    });
    const page = await mount(AdminCategoryEditor, { categoryId: "c1" });
    stored.slug = "rice-and-grains";
    await page.type(NAME, "Rice and grains");
    await page.click("Save Changes");
    expect(page.field("e.g. your-category-name").props.value).toBe("rice-and-grains");
    await page.click("Save Changes");
    expect(api.mock.calls.filter(([, init]) => init?.method === "PATCH")).toHaveLength(1);
  });
});

describe("AdminCategoriesList", () => {
  const list = async () => {
    api.mockResolvedValue({ items: [rice], meta: { page: 1, limit: 20, total: 1, totalPages: 1 } });
    return mount(AdminCategoriesList, {});
  };

  it("opens the view-only page, not the edit form, without write permission (AX-7)", async () => {
    admin.permissions = ["categories:read"];
    const page = await list();
    expect(links).toContain("/admin/categories/c1");
    expect(page.hasButton("Rice")).toBe(false);
  });

  it("opens the edit form with write permission", async () => {
    const page = await list();
    await page.click("Rice");
    expect(page.field(NAME).props.value).toBe("Rice");
  });
});
