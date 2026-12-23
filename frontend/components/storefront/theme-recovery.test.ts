import { act, createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { mount, settle } from "@/lib/test/mini-dom";
import "@/lib/test/browser-storage";
import { ApiError } from "@/lib/api";

/** Theme pages when a request fails or the session is renewed. Not synced, like the pages. */
const api = vi.hoisted(() => ({
  getMyOrder: vi.fn(),
  cancelMyOrder: vi.fn(),
  createReturnRequest: vi.fn(),
  getMyAddresses: vi.fn(),
  createMyAddress: vi.fn(),
  updateMyProfile: vi.fn(),
  getCart: vi.fn(),
  getCurrentUser: vi.fn(),
  refreshAccessToken: vi.fn(),
}));
vi.mock("@/lib/orders-api", () => ({
  getMyOrder: api.getMyOrder,
  cancelMyOrder: api.cancelMyOrder,
  createReturnRequest: api.createReturnRequest,
}));
vi.mock("@/lib/users-api", () => ({
  getMyAddresses: api.getMyAddresses,
  createMyAddress: api.createMyAddress,
  updateMyProfile: api.updateMyProfile,
  getCurrentUser: api.getCurrentUser,
}));
vi.mock("@/lib/auth-api", () => ({ refreshAccessToken: api.refreshAccessToken }));
vi.mock("@/lib/post-auth-cart-merge", () => ({ mergeGuestCartAfterAuth: async () => undefined }));
vi.mock("@/lib/cart-api", () => ({ getCart: api.getCart }));
vi.mock("@/components/providers/StoreConfigProvider", async () => {
  const { parsePublicStoreConfig } = await import("@/lib/storefront-settings");
  const config = parsePublicStoreConfig({ deliveryEnabled: true, returnsEnabled: true, minOrderValuePaise: 0 });
  return { useStoreConfig: () => config };
});
vi.mock("@/components/product/OrderReviewPrompt", () => ({ OrderReviewPrompt: () => null }));
vi.mock("next/navigation", () => ({
  useParams: () => ({ id: "order-1" }),
  useRouter: () => ({ push: vi.fn(), replace: vi.fn() }),
  usePathname: () => "/orders/order-1",
}));
vi.mock("next/image", () => ({ default: () => null }));
vi.mock("next/link", async () => {
  const React = await import("react");
  return { default: ({ children, ...props }: Record<string, unknown>) => React.createElement("a", props, children as never) };
});

import AccountAddressesPage from "@/app/(account)/addresses/page";
import AccountOrderDetailPage from "@/app/(account)/orders/[id]/page";
import AccountSettingsPage from "@/app/(account)/settings/page";
import { AccountGuard } from "@/components/auth/AccountGuard";
import { CartWorkspace } from "@/components/cart/CartWorkspace";
import { useAuthStore } from "@/stores/auth";
import { useCartStore } from "@/stores/cart";
import { useToastStore } from "@/stores/toast";

type Node = { nodeName: string; props: Record<string, unknown>; parentNode: Node | null; all: () => Node[] };
const open: Array<() => Promise<void>> = [];
async function show(component: Parameters<typeof mount>[0]) {
  const page = await mount(component, {});
  open.push(page.unmount);
  return page;
}
/** Every element of the page that a button is on. */
function elements(button: unknown): Node[] {
  let top = button as Node;
  while (top.parentNode) top = top.parentNode;
  return top.all();
}
/** The shared Button handles its own click, so submit the form it is in, as a browser would. */
async function submit(button: unknown) {
  const form = elements(button).find((node) => node.nodeName === "FORM")!;
  await act(async () =>
    (form.props.onSubmit as (event: unknown) => void)({ preventDefault: () => undefined, persist: () => undefined }),
  );
  await wait();
}
/** Form validation takes longer than the promise turns that mini-dom waits for. */
const wait = () =>
  act(async () => {
    for (let i = 0; i < 5; i += 1) await new Promise((resolve) => setTimeout(resolve, 0));
  });
const toasts = () => useToastStore.getState().toasts.map(({ variant, message }) => `${variant}: ${message}`);

const offline = new TypeError("Failed to fetch");
const orderOf = (status: string) => ({
  id: "order-1",
  orderNumber: "N-1",
  status,
  paymentMode: "COD",
  shippingAddress: { fullName: "Asha", phone: "9", line1: "1", city: "Kochi", state: "Kerala", pincode: "682001" },
  subtotal: 1000,
  shippingCharge: 0,
  discountAmount: 0,
  total: 1000,
  createdAt: new Date().toISOString(),
  deliveryEnabled: true,
  items: [{ id: "item-1", variantId: "v1", productName: "Honey", variantName: "500 g", sku: "H", quantity: 2, unitPrice: 500, totalPrice: 1000 }],
});

beforeEach(() => {
  vi.resetAllMocks();
  vi.stubGlobal("confirm", () => true);
  useToastStore.getState().clear();
  useCartStore.getState().clearCart();
  useAuthStore.setState({ accessToken: "token-1", user: null });
});
afterEach(async () => {
  for (const unmount of open.splice(0)) await unmount();
  vi.unstubAllGlobals();
});

describe("order page", () => {
  it("says the order was cancelled even when its new status cannot be loaded", async () => {
    api.getMyOrder.mockResolvedValueOnce(orderOf("CONFIRMED")).mockRejectedValue(offline);
    api.cancelMyOrder.mockResolvedValue({});
    const page = await show(AccountOrderDetailPage);
    await page.click("Cancel");
    await settle();
    expect(toasts()).toEqual([
      "success: Order cancelled",
      expect.stringContaining("Reload the page to see the current status"),
    ]);
  });

  const selectItem = async (page: Awaited<ReturnType<typeof show>>) => {
    await page.click("Return");
    const box = elements(page.button("Submit")).find((node) => node.props.type === "checkbox")!;
    await act(async () => (box.props.onChange as (event: unknown) => void)({ target: { checked: true } }));
    await page.type("e.g. damaged, wrong size", "Broken seal");
  };

  it("says the return was requested even when the order cannot be loaded again", async () => {
    api.getMyOrder.mockResolvedValueOnce(orderOf("DELIVERED")).mockRejectedValue(offline);
    api.createReturnRequest.mockResolvedValue({});
    const page = await show(AccountOrderDetailPage);
    await selectItem(page);
    await page.type("Please specify why you are raising this return request...", "Damaged");
    await submit(page.button("Submit"));
    expect(api.createReturnRequest).toHaveBeenCalledOnce();
    expect(toasts()).toEqual([
      "success: Return request submitted",
      expect.stringContaining("Reload the page to see the current status"),
    ]);
  });

  it("keeps a half-filled return request when the session is renewed", async () => {
    api.getMyOrder.mockImplementation(async () => orderOf("DELIVERED"));
    const page = await show(AccountOrderDetailPage);
    await selectItem(page);
    await act(async () => useAuthStore.setState({ accessToken: "token-2" }));
    await settle();
    expect(api.getMyOrder).toHaveBeenCalledTimes(2);
    expect(page.field("e.g. damaged, wrong size").props.value).toBe("Broken seal");
  });
});

describe("account pages when another customer's session takes over the tab", () => {
  const tokenOf = (sub: string) => {
    const iat = Math.floor(Date.now() / 1000);
    return `h.${Buffer.from(JSON.stringify({ sub, role: "CUSTOMER", iat, exp: iat + 900 })).toString("base64url")}.s`;
  };
  const customer = (id: string, firstName: string) => ({ id, email: null, phone: null, firstName, lastName: null, isVerified: true, role: "CUSTOMER" });
  /** The page inside the guard, as the account layout has it. */
  const showAccount = async (page: Parameters<typeof mount>[0]) => {
    useAuthStore.getState().setSession(tokenOf("u1"), customer("u1", "Asha"));
    return show(() => createElement(AccountGuard, null as never, createElement(page)));
  };
  const switchTo = async (id: string) => {
    api.refreshAccessToken.mockResolvedValue({ accessToken: tokenOf(id) });
    api.getCurrentUser.mockResolvedValue(customer(id, "Ravi"));
    await act(async () => useAuthStore.getState().setAccessToken(tokenOf(id)));
    await wait();
  };

  it("do not keep the first customer's order", async () => {
    api.getMyOrder.mockResolvedValueOnce(orderOf("CONFIRMED"));
    const page = await showAccount(AccountOrderDetailPage);
    expect(page.text()).toContain("Honey");
    api.getMyOrder.mockRejectedValue(new ApiError("NOT_FOUND", "x", 404));
    await switchTo("u2");
    expect(useAuthStore.getState().user?.firstName).toBe("Ravi");
    expect(page.text()).not.toContain("Honey");
    expect(page.text()).not.toContain("Asha");
  });

  it("do not keep the first customer's addresses or an open form", async () => {
    api.getMyAddresses.mockResolvedValueOnce([{ id: "a1", fullName: "Asha Rao", phone: "9876543210", line1: "1 Asha Lane", line2: null, city: "Kochi", state: "Kerala", pincode: "682001", isDefault: true }]);
    const page = await showAccount(AccountAddressesPage);
    await page.click("Add Address");
    expect(page.text()).toContain("1 Asha Lane");
    expect(page.hasButton("Save Address")).toBe(true);
    api.getMyAddresses.mockRejectedValue(offline);
    await switchTo("u2");
    expect(page.text()).not.toContain("1 Asha Lane");
    expect(page.hasButton("Save Address")).toBe(false);
  });
});

describe("return form", () => {
  const twoItems = (first?: number, second?: number) => {
    const order = orderOf("DELIVERED");
    const [item] = order.items;
    return {
      ...order,
      items: [
        { ...item, returnableQuantity: first },
        { ...item, id: "item-2", productName: "Ghee", returnableQuantity: second },
      ],
    };
  };
  const openForm = async () => {
    const page = await show(AccountOrderDetailPage);
    await page.click("Return");
    const boxes = () => elements(page.button("Submit")).filter((node) => node.props.type === "checkbox");
    await act(async () => (boxes()[0]!.props.onChange as (event: unknown) => void)({ target: { checked: true } }));
    const quantity = elements(page.button("Submit")).find((node) => node.props.type === "number")!;
    return { page, boxes, quantity };
  };

  it("offers only what can still be returned", async () => {
    api.getMyOrder.mockResolvedValue(twoItems(1, 0));
    const { boxes, quantity } = await openForm();
    expect(boxes()).toHaveLength(1);
    expect(quantity.props).toMatchObject({ value: 1, max: 1 });
  });

  it("is not offered once everything was returned", async () => {
    api.getMyOrder.mockResolvedValue(twoItems(0, 0));
    const page = await show(AccountOrderDetailPage);
    expect(page.hasButton("Return")).toBe(false);
  });

  it("offers the ordered quantity when an older server does not say, and labels every field", async () => {
    api.getMyOrder.mockResolvedValue(twoItems());
    const { page, boxes, quantity } = await openForm();
    expect(boxes()).toHaveLength(2);
    expect(quantity.props).toMatchObject({ value: 2, max: 2 });

    const nodes = elements(page.button("Submit"));
    const labelled = nodes.filter((node) => node.nodeName === "LABEL").map((node) => node.props.htmlFor).filter(Boolean);
    const fields = nodes.filter((node) => ["INPUT", "TEXTAREA"].includes(node.nodeName));
    expect(fields.length).toBeGreaterThan(4);
    for (const field of fields) expect(labelled).toContain(field.props.id);
  });
});

describe("settings page", () => {
  it("saves an emptied last name", async () => {
    useAuthStore.setState({ user: { id: "u1", email: "a@example.com", phone: null, firstName: "Asha", lastName: "Rao", isVerified: true } });
    api.updateMyProfile.mockImplementation(async (_token: string, input: object) => ({ id: "u1", ...input }));
    const page = await show(AccountSettingsPage);
    const lastName = elements(page.button("Save Profile")).find((node) => node.props.name === "lastName")!;
    await act(async () => (lastName.props.onChange as (event: unknown) => void)({ target: { name: "lastName", value: "" }, type: "change" }));
    await submit(page.button("Save Profile"));
    expect(api.updateMyProfile).toHaveBeenCalledExactlyOnceWith("token-1", { firstName: "Asha", lastName: "" });
  });
});

describe("settings page when the profile could not be loaded", () => {
  it("does not send a last name the customer never saw", async () => {
    useAuthStore.setState({ user: { id: "u1", email: null, phone: null, firstName: null, lastName: null, isVerified: true } });
    api.updateMyProfile.mockImplementation(async (_token: string, input: object) => ({ id: "u1", ...input }));
    const page = await show(AccountSettingsPage);
    const firstName = elements(page.button("Save Profile")).find((node) => node.props.name === "firstName")!;
    await act(async () => (firstName.props.onChange as (event: unknown) => void)({ target: { name: "firstName", value: "Annie" }, type: "change" }));
    await submit(page.button("Save Profile"));
    expect(api.updateMyProfile).toHaveBeenCalledExactlyOnceWith("token-1", { firstName: "Annie" });
  });
});

describe("address page", () => {
  const typed = { fullName: "Ravi Rao", phone: "9876500000", line1: "7 Lake View", city: "Kochi", state: "Kerala", pincode: "682002" };
  const addOne = async () => {
    api.createMyAddress.mockImplementation(async (_token: string, input: object) => ({ ...input, id: "a2" }));
    const page = await show(AccountAddressesPage);
    await page.click("Add Address");
    for (const [name, value] of Object.entries(typed)) {
      const input = elements(page.button("Save Address")).find((node) => node.props.name === name)!;
      await act(async () => (input.props.onChange as (event: unknown) => void)({ target: { name, value }, type: "change" }));
    }
    await submit(page.button("Save Address"));
    expect(api.createMyAddress).toHaveBeenCalledOnce();
    return api.createMyAddress.mock.calls[0]![1] as { isDefault?: boolean };
  };

  it("does not make a new address the default when the list could not be loaded", async () => {
    api.getMyAddresses.mockRejectedValue(offline);
    expect((await addOne()).isDefault).not.toBe(true);
  });

  it("makes the first address the default", async () => {
    api.getMyAddresses.mockResolvedValue([]);
    expect((await addOne()).isDefault).toBe(true);
  });
});

describe("cart page", () => {
  it("does not call the cart empty before the server has said so (W8-7)", async () => {
    const empty = { id: "c1", items: [], subtotal: 0, discountAmount: 0, total: 0, coupon: null };
    useCartStore.setState({ cart: null, items: [], isServerSynced: false, syncFailed: false });
    expect(renderToStaticMarkup(createElement(CartWorkspace))).not.toContain("Your cart is empty");

    api.getCart.mockRejectedValueOnce(new ApiError("INTERNAL_ERROR", "x", 503)).mockResolvedValue(empty);
    const page = await show(CartWorkspace);
    expect(page.text()).toContain("We could not load your cart.");
    expect(page.text()).not.toContain("Your cart is empty");
    await page.click("Try again");
    expect(page.text()).toContain("Your cart is empty");
  });

  it("offers to try again when the cart could not be refreshed", async () => {
    const line = { id: "i1", variantId: "v1", quantity: 1, priceSnapshot: 1000, lineTotal: 1000, product: { name: "Honey" }, variant: { id: "v1", sku: "H", name: "500 g", price: 1000 } };
    const cart = { id: "c1", items: [line], subtotal: 1000, discountAmount: 0, total: 1000, coupon: null };
    useCartStore.setState({ cart: cart as never, items: [line] as never });
    api.getCart.mockRejectedValueOnce(new ApiError("INTERNAL_ERROR", "x", 503)).mockResolvedValue(cart);
    const page = await show(CartWorkspace);
    expect(page.text()).toContain("We could not refresh your cart");
    expect(page.text()).not.toContain("checking current prices");
    expect(page.button("Clear all").props.disabled).toBe(true);

    await page.click("Try again");
    expect(page.hasButton("Try again")).toBe(false);
    expect(page.button("Clear all").props.disabled).toBe(false);
  });
});
