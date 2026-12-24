import { act } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { mount, settle } from "./test/mini-dom";
import { BoxPresetsPanel } from "@/components/admin/BoxPresetsPanel";
import { CodSettingsPanel } from "@/components/admin/CodSettingsPanel";
import { InventorySettingsPanel } from "@/components/admin/InventorySettingsPanel";
import { LocalDeliverySettingsPanel } from "@/components/admin/LocalDeliverySettingsPanel";
import { NotificationsChannelPanel } from "@/components/admin/NotificationsChannelPanel";
import { ShippingSettingsPanel } from "@/components/admin/ShippingSettingsPanel";
import { StoreSettingsPanel } from "@/components/admin/StoreSettingsPanel";

const { api, toast, focus } = vi.hoisted(() => ({
  focus: { count: 0 },
  api: vi.fn(),
  toast: { success: vi.fn(), error: vi.fn(), info: vi.fn(), warning: vi.fn() },
}));
vi.mock("@/lib/toast", () => ({ toast }));
const confirm = vi.hoisted(() => vi.fn());
vi.mock("@/components/ui/confirm-dialog", () => ({ useConfirm: () => ({ confirm, confirmDialog: null }) }));
vi.mock("@/hooks/use-refetch-key", () => ({ useRefetchKey: () => focus.count }));
vi.mock("@/hooks/use-authenticated-api", () => ({ useAuthenticatedApi: () => api }));
vi.mock("@/contexts/admin-auth-context", () => ({
  useAdminAuth: () => ({ adminUser: { role: "ADMIN", permissions: ["settings:read", "settings:write"] } }),
}));
vi.mock("@/contexts/admin-delivery-context", () => ({ useAdminDelivery: () => ({ deliveryEnabled: true }) }));

const cod = {
  isCodEnabled: false,
  cancellationWindowHours: 48,
  sellerState: "Telangana",
  mobileOtpSignupEnabled: false,
  reviewsEnabled: true,
  returnsEnabled: true,
  gstInvoicingEnabled: true,
  gstBillingEnabled: true,
};
const localDelivery = {
  enabled: true,
  pincodes: [{ pincode: "560001", feePaise: null }],
  defaultFeePaise: 5000,
  freeAbovePaise: null,
  estimatedDays: 1,
};
const store = {
  storeName: "Asha Foods",
  websiteUrl: null,
  logoUrl: null,
  hasUploadedLogo: false,
  contactEmail: "help@example.com",
  contactPhone: "9876543210",
  gstin: "29AAAAA1111A1Z1",
  fssaiNumber: null,
  sellerLegalName: "Asha Foods Pvt Ltd",
  sellerAddress: "1 Market Road",
  sellerState: "Telangana",
  facebookUrl: null,
  instagramUrl: null,
};
const notifications = {
  emailEnabled: true,
  smsEnabled: false,
  whatsappEnabled: false,
  primaryChannels: { OrderConfirmed: ["EMAIL"] },
  smsTemplates: {},
  providerAvailability: {
    emailProvisioned: true,
    smsProvisioned: true,
    whatsappProvisioned: false,
    otpWhatsappEnabled: false,
    smsProvider: null,
  },
};
const shipping = { pickupPincode: "560001", minOrderValuePaise: 50000, selfDeliveryChargePaise: 0, source: "database" };
const boxes = {
  presets: [{ name: "Small", lengthCm: 10, widthCm: 10, heightCm: 10 }],
  packagingWeightGrams: null,
};
const RESPONSES: Record<string, object> = {
  "/admin/settings/shipping": shipping,
  "/admin/settings/box-presets": boxes,
  "/admin/settings/inventory": { defaultLowStockThreshold: 5 },
  "/admin/settings/cod": cod,
  "/admin/settings/local-delivery": localDelivery,
  "/admin/settings/store": store,
  "/admin/settings/notifications": notifications,
};

/** GETs answer from RESPONSES; a PATCH answers with the saved values merged in. */
function answer(failing: Set<string> = new Set()) {
  api.mockImplementation(async (url: string, init?: { method?: string; body?: string }) => {
    if (init?.method === "PATCH") return { ...RESPONSES[url], ...(JSON.parse(init.body ?? "{}") as object) };
    if (failing.has(url)) throw new Error("offline");
    return RESPONSES[url];
  });
}
const patches = () =>
  api.mock.calls
    .filter(([, init]) => init?.method === "PATCH")
    .map(([, init]) => JSON.parse(init.body) as Record<string, unknown>);

beforeEach(() => {
  vi.clearAllMocks();
  answer();
});

describe("a settings page that could not be loaded", () => {
  it.each([
    ["local delivery", LocalDeliverySettingsPanel, "/admin/settings/local-delivery", "Save Local Delivery Settings"],
    ["shipping", ShippingSettingsPanel, "/admin/settings/shipping", "Save Shipping Settings"],
    ["COD", CodSettingsPanel, "/admin/settings/cod", "Save COD Settings"],
    ["notifications", NotificationsChannelPanel, "/admin/settings/notifications", "Save notification settings"],
    ["store", StoreSettingsPanel, "/admin/settings/store", "Save Store Settings"],
    ["store, GST switches", StoreSettingsPanel, "/admin/settings/cod", "Save Store Settings"],
  ])("offers no form to save (%s), only another try", async (_name, Panel, url, saveLabel) => {
    const failing = new Set([url]);
    answer(failing);
    const page = await mount(Panel, {});
    expect(page.hasButton(saveLabel)).toBe(false);

    failing.clear();
    await page.click("Try again");
    expect(page.hasButton("Try again")).toBe(false);
    await page.click(saveLabel);
    expect(patches().every((body) => body.enabled !== false && !("gstin" in body))).toBe(true);
  });

  it("keeps the form with its values when only a later refresh fails", async () => {
    const page = await mount(LocalDeliverySettingsPanel, {});
    answer(new Set(["/admin/settings/local-delivery"]));
    focus.count += 1;
    await page.rerender({});
    expect(toast.error).toHaveBeenCalled();
    expect(page.field("Local pincode 1").props.value).toBe("560001");
    expect(page.hasButton("Save Local Delivery Settings")).toBe(true);
  });
});

type Page = Awaited<ReturnType<typeof mount>>;

/** Type like in a browser, where the change also reaches the form around the field. */
async function typeAndBubble(page: Page, label: string, value: string) {
  let node: ReturnType<Page["field"]> | null = page.field(label);
  await act(async () => {
    for (; node; node = node.parentNode) {
      (node.props.onChange as ((event: unknown) => void) | undefined)?.({ target: { value } });
    }
  });
  await settle();
}

async function comeBack(page: Page) {
  focus.count += 1;
  await page.rerender({});
}

describe("coming back to a settings page", () => {
  it.each([
    ["COD", CodSettingsPanel, "/admin/settings/cod", "Cancellation Window (Hours)", "12", { cancellationWindowHours: 72 }, "Save COD Settings"],
    ["store", StoreSettingsPanel, "/admin/settings/store", "Store Address", "22 New Street", { sellerAddress: "9 Other Road" }, "Save Store Settings"],
    ["shipping", ShippingSettingsPanel, "/admin/settings/shipping", "e.g. 560001", "110001", { pickupPincode: "400001" }, "Save Shipping Settings"],
    ["local delivery", LocalDeliverySettingsPanel, "/admin/settings/local-delivery", "Estimated days", "4", { estimatedDays: 6 }, "Save Local Delivery Settings"],
    ["inventory", InventorySettingsPanel, "/admin/settings/inventory", "Default low-stock threshold", "9", { defaultLowStockThreshold: 7 }, "Save Inventory Settings"],
  ])("keeps unsaved typing, and shows newer saved values otherwise (%s)", async (_name, Panel, url, label, typed, newer, save) => {
    const before = RESPONSES[url]!;
    try {
      const page = await mount(Panel, {});
      await typeAndBubble(page, label, typed);
      await comeBack(page);
      expect(String(page.field(label).props.value)).toBe(typed);

      await page.click(save);
      RESPONSES[url] = { ...before, ...newer };
      await comeBack(page);
      expect(String(page.field(label).props.value)).toBe(String(Object.values(newer)[0]));
    } finally {
      RESPONSES[url] = before;
    }
  });

  it("keeps an added pincode row", async () => {
    const page = await mount(LocalDeliverySettingsPanel, {});
    await page.click("Add pincode");
    await comeBack(page);
    expect(page.field("Local pincode 2").props.value).toBe("");
  });

  it("keeps a removed pincode row removed", async () => {
    const page = await mount(LocalDeliverySettingsPanel, {});
    await page.click("Remove pincode 560001");
    await comeBack(page);
    expect(page.text()).toContain("No pincodes whitelisted yet");
  });
});

describe("BoxPresetsPanel", () => {
  const typeBox = async (page: Pick<Page, "type">) => {
    await page.type("Name", "Tiny");
    await page.type("Length (cm)", "5");
    await page.type("Width (cm)", "5");
    await page.type("Height (cm)", "5");
  };

  it("offers nothing to save until the saved boxes have loaded", async () => {
    const failing = new Set(["/admin/settings/box-presets"]);
    answer(failing);
    const page = await mount(BoxPresetsPanel, { canWrite: true });
    expect(page.hasButton("Add")).toBe(false);
    expect(page.hasButton("Save packaging weight")).toBe(false);

    failing.clear();
    await page.click("Try again");
    await typeBox(page);
    await page.click("Add");
    expect((patches()[0]!.presets as { name: string }[]).map((box) => box.name)).toEqual(["Small", "Tiny"]);
  });

  it("answers a second press on Add with the same mistake again (AX-5)", async () => {
    const page = await mount(BoxPresetsPanel, { canWrite: true });
    toast.error.mockClear();
    await page.click("Add");
    await page.click("Add");
    expect(patches()).toEqual([]);
    expect(toast.error).toHaveBeenCalledTimes(2);
  });

  it("does not take an unreadable weight as automatic (N6-1)", async () => {
    const page = await mount(BoxPresetsPanel, { canWrite: true });
    toast.error.mockClear();
    await page.type("Flat packaging weight override in grams", "5-0");
    await page.click("Save packaging weight");
    await typeBox(page);
    await page.type("Box weight (g)", "8-0");
    await page.click("Add");
    expect(patches()).toEqual([]);
    expect(toast.error).toHaveBeenCalledTimes(2);

    await page.type("Box weight (g)", "80");
    await page.click("Add");
    expect(patches()[0]!.presets).toContainEqual({ name: "Tiny", lengthCm: 5, widthCm: 5, heightCm: 5, boxWeightGrams: 80 });
    expect(page.field("Box weight (g)").props.value).toBe("");
  });

  it("keeps the typed box when saving fails, and clears it when saving works", async () => {
    const page = await mount(BoxPresetsPanel, { canWrite: true });
    await typeBox(page);
    api.mockRejectedValueOnce(new Error("offline"));
    await page.click("Add");
    expect(page.field("Name").props.value).toBe("Tiny");
    expect(patches()).toHaveLength(0); // the list could not be read again, so nothing was sent

    await page.click("Add");
    expect(patches()).toHaveLength(1);
    expect(page.field("Name").props.value).toBe("");
  });

  describe("two tabs (B5-6)", () => {
    const names = () => (saved.presets as { name: string }[]).map((box) => box.name);
    let saved: typeof boxes;
    beforeEach(() => {
      saved = boxes;
      confirm.mockReset().mockResolvedValue({ reason: "" });
      api.mockImplementation(async (_url: string, init?: { method?: string; body?: string }) => {
        if (init?.method === "PATCH") saved = { ...saved, ...(JSON.parse(init.body!) as object) };
        return saved;
      });
    });

    it("both keep the box they added", async () => {
      const one = await mount(BoxPresetsPanel, { canWrite: true });
      const two = await mount(BoxPresetsPanel, { canWrite: true });
      await typeBox(one);
      await one.click("Add");
      await typeBox(two);
      await two.type("Name", "Tiny two");
      await two.click("Add");
      expect(names()).toEqual(["Small", "Tiny", "Tiny two"]);
      expect(two.text()).toContain("5 × 5 × 5");
    });

    it("saving the packaging weight keeps a box added meanwhile", async () => {
      const page = await mount(BoxPresetsPanel, { canWrite: true });
      saved = { ...saved, presets: [...saved.presets, { ...boxes.presets[0]!, name: "Tall" }] };
      await page.type("Flat packaging weight override in grams", "50");
      await page.click("Save packaging weight");
      expect(names()).toEqual(["Small", "Tall"]);
    });

    it("removes the box that was pressed, also when the list moved meanwhile", async () => {
      const page = await mount(BoxPresetsPanel, { canWrite: true });
      saved = { ...saved, presets: [{ ...boxes.presets[0]!, name: "Tall" }, ...saved.presets] };
      await page.click("Remove box Small");
      expect(names()).toEqual(["Tall"]);
    });

    it("asks before removing, by name, and removes nothing on Cancel", async () => {
      confirm.mockResolvedValue(false);
      const page = await mount(BoxPresetsPanel, { canWrite: true });
      await page.click("Remove box Small");
      expect(confirm.mock.calls[0]![0].title).toContain("Small");
      expect(names()).toEqual(["Small"]);
    });
  });
});

describe("StoreSettingsPanel", () => {
  it("clears exactly the field the admin emptied", async () => {
    const page = await mount(StoreSettingsPanel, {});
    await page.type("Contact Phone", " ");
    await page.click("Save Store Settings");
    expect(patches()).toEqual([{ contactPhone: null }]);

    await page.type("Contact Email", "");
    await page.type("Store Address", "2 Market Road ");
    await page.click("Save Store Settings");
    expect(patches().at(-1)).toEqual({ contactEmail: null, sellerAddress: "2 Market Road" });
  });

  it("sends nothing when nothing changed", async () => {
    const page = await mount(StoreSettingsPanel, {});
    await page.click("Save Store Settings");
    expect(patches()).toEqual([]);
  });

  it("warns that invoices stop when a required seller detail is emptied, also with GST invoicing off", async () => {
    RESPONSES["/admin/settings/cod"] = { ...cod, gstInvoicingEnabled: false };
    const page = await mount(StoreSettingsPanel, {});
    RESPONSES["/admin/settings/cod"] = cod;
    expect(page.text()).not.toContain("Invoices cannot be created");
    await page.type("Store Address", "");
    expect(page.text()).toContain("Invoices cannot be created");
  });
});

describe("NotificationsChannelPanel", () => {
  it("lets the store choose the channel for a failed delivery attempt", async () => {
    const page = await mount(NotificationsChannelPanel, {});
    expect(page.text()).toContain("Delivery attempt failed");
    await page.click("Email"); // the first routing row: Order confirmed
    await page.click("SMS");
    await page.click("Save notification settings");
    expect(patches()[0]).toEqual({ primaryChannels: { OrderConfirmed: ["SMS"] } }); // only what changed (JADM-17)
  });

  it("offers no channel choice for the password reset, which always goes by email (JCON-6)", async () => {
    const page = await mount(NotificationsChannelPanel, {});
    expect(page.text()).not.toContain("Password reset");
    await page.click("SMS");
    await page.click("Save notification settings");
    expect(patches()[0]!.primaryChannels).not.toHaveProperty("PasswordReset");
  });

  it("does not save a notification that has no channel", async () => {
    const page = await mount(NotificationsChannelPanel, {});
    await page.click("Email"); // the first routing row: Order confirmed
    await page.click("Save notification settings");
    expect(patches()).toEqual([]);
    expect(toast.error).toHaveBeenCalledWith(expect.stringContaining("Order confirmed"));

    await page.click("Email");
    await page.click("Save notification settings");
    expect(toast.error).toHaveBeenCalledTimes(1);
    expect(toast.info).toHaveBeenCalledWith("No changes to save."); // back to what was saved
  });
});

describe("LocalDeliverySettingsPanel", () => {
  it("sends a blank pincode fee as null and shows it blank after saving", async () => {
    const page = await mount(LocalDeliverySettingsPanel, {});
    await page.type("Delivery fee for pincode 560001", "30");
    await page.click("Save Local Delivery Settings");
    expect(patches()[0]).toEqual({ pincodes: [{ pincode: "560001", feePaise: 3000 }] });

    await page.type("Delivery fee for pincode 560001", "");
    await page.click("Save Local Delivery Settings");
    expect(patches()[1]).toEqual({ pincodes: [{ pincode: "560001", feePaise: null }] });
    expect(page.field("Delivery fee for pincode 560001").props.value).toBe("");
  });
});

describe("settings panels send only what changed (JADM-17)", () => {
  it.each([
    ["COD", CodSettingsPanel, "Cancellation Window (Hours)", "12", { cancellationWindowHours: 12 }, "Save COD Settings"],
    ["shipping", ShippingSettingsPanel, "500", "250.50", { minOrderValuePaise: 25050 }, "Save Shipping Settings"],
    ["local delivery", LocalDeliverySettingsPanel, "Estimated days", "4", { estimatedDays: 4 }, "Save Local Delivery Settings"],
    ["inventory", InventorySettingsPanel, "Default low-stock threshold", "9", { defaultLowStockThreshold: 9 }, "Save Inventory Settings"],
  ])("%s", async (_name, Panel, label, typed, body, save) => {
    const page = await mount(Panel, {});
    await page.click(save);
    expect(patches()).toEqual([]);
    expect(toast.info).toHaveBeenCalledWith("No changes to save.");

    await page.type(label, typed);
    await page.click(save);
    expect(patches()).toEqual([body]);

    // What was just saved is the new starting point.
    await page.click(save);
    expect(patches()).toHaveLength(1);
  });

  it("notifications", async () => {
    const page = await mount(NotificationsChannelPanel, {});
    await page.click("Save notification settings");
    expect(patches()).toEqual([]);
    expect(toast.info).toHaveBeenCalledWith("No changes to save.");

    // The same channels in another order are not a change.
    await page.click("SMS");
    await page.click("Email");
    await page.click("Email");
    await page.click("SMS");
    await page.click("Save notification settings");
    expect(patches()).toEqual([]);

    await page.click("SMS");
    await page.click("Save notification settings");
    expect(patches()[0]).toEqual({ primaryChannels: { OrderConfirmed: ["EMAIL", "SMS"] } });
  });

  it.each([
    ["COD", CodSettingsPanel, "/admin/settings/cod", "Cancellation Window (Hours)", { isCodEnabled: true }, "Save COD Settings"],
    ["store", StoreSettingsPanel, "/admin/settings/store", "Store Address", { gstin: "36AAAAA1111A1Z1" }, "Save Store Settings"],
    ["shipping", ShippingSettingsPanel, "/admin/settings/shipping", "500", { pickupPincode: "110001" }, "Save Shipping Settings"],
  ])("takes over what another admin saved meanwhile, and does not send it back (%s)", async (_name, Panel, url, label, other, save) => {
    const before = RESPONSES[url]!;
    try {
      const page = await mount(Panel, {});
      RESPONSES[url] = { ...before, ...other };
      await page.type(label, "7");
      await page.click(save);
      await page.type(label, "8");
      await page.click(save);
      expect(patches()).toHaveLength(2);
      for (const body of patches()) expect(Object.keys(body)).toHaveLength(1);
    } finally {
      RESPONSES[url] = before;
    }
  });

  it.each([
    ["COD", CodSettingsPanel, "Cancellation Window (Hours)", "Save COD Settings"],
    ["local delivery days", LocalDeliverySettingsPanel, "Estimated days", "Save Local Delivery Settings"],
    ["local delivery fee", LocalDeliverySettingsPanel, "Default fee (₹)", "Save Local Delivery Settings"],
  ])("an emptied number stays empty and is not saved as another one (%s)", async (_name, Panel, label, save) => {
    const page = await mount(Panel, {});
    await page.type(label, "");
    expect(page.field(label).props.value).toBe("");
    await page.click(save);
    expect(patches()).toEqual([]);
    expect(toast.error).toHaveBeenCalledTimes(1);
  });

  it("still saves a pincode that so far only comes from the deployment", async () => {
    RESPONSES["/admin/settings/shipping"] = { ...shipping, source: "environment" };
    try {
      const page = await mount(ShippingSettingsPanel, {});
      await page.click("Save Shipping Settings");
      expect(patches()).toEqual([{ pickupPincode: "560001" }]);
    } finally {
      RESPONSES["/admin/settings/shipping"] = shipping;
    }
  });
});

describe("StoreSettingsPanel checks (JADM-18)", () => {
  it.each([
    ["GSTIN", "36ABC", "36AAAAA1111A1Z5"],
    ["FSSAI License Number", "12", "12345678901234"],
    ["Contact Phone", "12", "+91 (040) 1234-5678"],
    ["Contact Phone", "call me 9876543210", "+91 98765 43210"],
    ["Facebook Link", "javascript:alert(1)", "https://facebook.com/asha"],
    ["Instagram Link", "instagram.com/asha", "http://instagram.com/asha"],
  ])("%s: %s is refused at the field, %s is sent", async (label, wrong, right) => {
    const page = await mount(StoreSettingsPanel, {});
    await page.type(label, wrong);
    await page.click("Save Store Settings");
    expect(patches()).toEqual([]);
    expect(page.field(label).props["aria-invalid"]).toBe(true);

    await page.type(label, right);
    expect(page.field(label).props["aria-invalid"]).toBeUndefined();
    await page.click("Save Store Settings");
    expect(Object.values(patches()[0]!)).toEqual([right]);
  });

  it("still saves another field when an older value would not pass, and still clears one", async () => {
    RESPONSES["/admin/settings/store"] = { ...store, gstin: "old text", contactPhone: "12" };
    try {
      const page = await mount(StoreSettingsPanel, {});
      await page.type("Store Address", "2 Market Road");
      await page.click("Save Store Settings");
      await page.type("Contact Phone", "");
      await page.click("Save Store Settings");
      expect(patches()).toEqual([{ sellerAddress: "2 Market Road" }, { contactPhone: null }]);
    } finally {
      RESPONSES["/admin/settings/store"] = store;
    }
  });
});
