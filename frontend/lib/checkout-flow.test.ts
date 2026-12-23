import { act } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { mount } from "./test/mini-dom";
import "./test/browser-storage";
import { ApiError } from "@/lib/api";
import { formatPrice } from "@/lib/format-price";
import type { Cart } from "@/types/cart";

const api = vi.hoisted(() => ({
  getCart: vi.fn(),
  removeCartCoupon: vi.fn(),
  applyCartCoupon: vi.fn(),
  checkPincodeServiceability: vi.fn(),
  getDeliveryRates: vi.fn(),
  getMyAddresses: vi.fn(),
  createMyAddress: vi.fn(),
  createOrder: vi.fn(),
  prepareCheckout: vi.fn(),
  confirmPrepaid: vi.fn(),
  push: vi.fn(),
}));
vi.mock("@/lib/cart-api", () => ({
  getCart: api.getCart,
  removeCartCoupon: api.removeCartCoupon,
  checkPincodeServiceability: api.checkPincodeServiceability,
  applyCartCoupon: api.applyCartCoupon,
  getDeliveryRates: api.getDeliveryRates,
}));
vi.mock("@/lib/users-api", () => ({
  getMyAddresses: api.getMyAddresses,
  createMyAddress: api.createMyAddress,
}));
vi.mock("@/lib/orders-api", () => ({
  createOrder: api.createOrder,
  prepareCheckout: api.prepareCheckout,
  confirmPrepaid: api.confirmPrepaid,
}));
vi.mock("@/components/providers/StoreConfigProvider", async () => {
  const { parsePublicStoreConfig } = await import("@/lib/storefront-settings");
  const config = {
    ...parsePublicStoreConfig({ deliveryEnabled: true, isCodEnabled: true, minOrderValuePaise: 0, couponsEnabled: true }),
    configAvailable: true,
  };
  return { useStoreConfig: () => config, useRefreshStoreConfig: () => async () => config };
});
vi.mock("@/lib/use-safe-router", () => ({ useSafeRouter: () => ({ push: api.push }) }));
vi.mock("next/image", () => ({ default: () => null }));
vi.mock("next/link", async () => {
  const React = await import("react");
  return { default: ({ children, ...props }: Record<string, unknown>) => React.createElement("a", props, children as never) };
});

import { CheckoutForm } from "@/components/checkout/CheckoutForm";
import { useAuthStore } from "@/stores/auth";
import { useCartStore } from "@/stores/cart";

const cartOf = (quantity: number, coupon: Cart["coupon"] = null): Cart => ({
  id: "cart-1",
  items:
    quantity === 0
      ? []
      : [
          {
            id: "line-1",
            variantId: "v1",
            quantity,
            priceSnapshot: 50_000,
            lineTotal: 50_000 * quantity,
            product: { name: "Honey", slug: "honey", metaDescription: null, imageUrl: null, imageAlt: null },
            variant: { id: "v1", name: "500 g", sku: "H", price: 50_000 },
          },
        ],
  subtotal: 50_000 * quantity,
  discountAmount: coupon ? coupon.value : 0,
  total: 50_000 * quantity - (coupon ? coupon.value : 0),
  coupon,
  meta: { isGuest: false, reservationExpiresAt: null, reservedItemCount: 0 },
});
const address = {
  id: "address-1",
  fullName: "Asha Rao",
  phone: "9876543210",
  line1: "12 Main Road",
  line2: null,
  city: "Kochi",
  state: "Kerala",
  pincode: "682001",
  isDefault: true,
};
/** The courier's charge, for the quote on the page and for the order alike. */
const chargeFor = (pincode: string) => (pincode === "682001" ? 5_000 : 12_000);
const timeout = new ApiError("REQUEST_TIMEOUT", "Request timed out", 408);
const ORDER_UNKNOWN = "couldn't confirm whether your order went through";

interface RazorpayOptions {
  key: string;
  handler: (response: Record<string, string>) => Promise<void>;
  modal: { ondismiss: () => void };
}
let razorpay: RazorpayOptions[];
let stored: Map<string, string>;

/** The server's cart, and what the page is told. */
let serverCart: Cart;

/** Form validation takes longer than the promise turns that mini-dom waits for. */
const settle = () =>
  act(async () => {
    for (let i = 0; i < 5; i += 1) await new Promise((resolve) => setTimeout(resolve, 0));
  });
const open: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const unmount of open.splice(0)) await unmount();
});

async function openCheckout() {
  const page = await mount(CheckoutForm, {});
  open.push(page.unmount);
  await settle();
  const fire = async (node: { props: Record<string, unknown> }, name: string, value: string) => {
    await act(async () => (node.props.onChange as (event: unknown) => void)({ target: { name, value }, type: "change" }));
    await settle();
  };
  const input = (name: string) => {
    let top = page.button("Place Order");
    while (top.parentNode) top = top.parentNode;
    return top.all().find((node) => node.nodeName === "INPUT" && node.props.name === name)!;
  };
  return {
    ...page,
    all: () => {
      let top = page.button("");
      while (top.parentNode) top = top.parentNode;
      return top.all();
    },
    chooseCod: () => fire(page.field("Cash on Delivery"), "paymentMode", "COD"),
    chooseOnline: () => fire(page.field("Pay Online"), "paymentMode", "PREPAID"),
    fill: async (values: Record<string, string>) => {
      for (const [name, value] of Object.entries(values)) {
        input(name).value = value;
        await fire(input(name), name, value);
      }
    },
    value: (name: string) => input(name).value,
    /** Enter in a field, as a browser does it: unless a handler stops it, the form is submitted. */
    pressEnter: async (name: string) => {
      const target = name === "coupon" ? page.field("Enter coupon code") : input(name);
      let stopped = false;
      const event = { key: "Enter", target, preventDefault: () => void (stopped = true), stopPropagation: () => undefined };
      await act(async () => {
        for (let node: typeof target | null = target; node; node = node.parentNode) {
          (node.props.onKeyDown as ((e: unknown) => void) | undefined)?.(event);
        }
      });
      if (!stopped) await page.click("Place Order");
      await settle();
    },
    saveAddress: () => fire(page.field("Save this address"), "saveAddress", true as unknown as string),
  };
}
type Page = Awaited<ReturnType<typeof openCheckout>>;

async function placeOrder(page: Page) {
  await page.click("Place Order");
  await settle();
}

beforeEach(() => {
  vi.resetAllMocks();
  razorpay = [];
  stored = new Map();
  serverCart = cartOf(1);
  Object.assign(window, {
    matchMedia: () => ({ matches: true }),
    sessionStorage: {
      getItem: (key: string) => stored.get(key) ?? null,
      setItem: (key: string, value: string) => void stored.set(key, value),
      removeItem: (key: string) => void stored.delete(key),
    },
    Razorpay: class {
      constructor(options: RazorpayOptions) {
        razorpay.push(options);
      }
      open() {}
      on() {}
    },
  });
  vi.stubEnv("NEXT_PUBLIC_RAZORPAY_KEY_ID", "rzp_test_x");
  api.getCart.mockImplementation(async () => serverCart);
  api.removeCartCoupon.mockImplementation(async () => serverCart);
  api.checkPincodeServiceability.mockResolvedValue({ pincode: "682001", serviceable: true });
  api.getDeliveryRates.mockImplementation(async (pincode: string) => ({
    pincode,
    shippingCharge: chargeFor(pincode),
    estimatedDays: 2,
  }));
  api.getMyAddresses.mockResolvedValue([address]);
  api.createOrder.mockResolvedValue({ id: "order-1", status: "CONFIRMED" });
  api.prepareCheckout.mockResolvedValue({
    checkoutSessionId: "session-1",
    razorpayOrderId: "order_rzp1",
    amount: 55_000,
    currency: "INR",
  });
  useCartStore.getState().setCart(serverCart);
  useAuthStore.setState({
    accessToken: "token",
    storefrontSessionStatus: "authenticated",
    user: { id: "u1", email: null, phone: null, firstName: "Asha", lastName: "Rao", isVerified: true },
  });
});

describe("placing an order for the cart on screen", () => {
  it("places the COD order when the cart is still the same", async () => {
    const page = await openCheckout();
    await page.chooseCod();
    await placeOrder(page);
    expect(api.createOrder).toHaveBeenCalledOnce();
    expect(api.push).toHaveBeenCalledWith("/checkout/success?orderId=order-1");
  });

  it("stops and shows the new total when an item was added in another tab", async () => {
    const page = await openCheckout();
    await page.chooseCod();
    serverCart = cartOf(2);
    await placeOrder(page);
    expect(api.createOrder).not.toHaveBeenCalled();
    expect(page.text()).toContain("Your cart has changed");
    expect(page.text()).toContain(formatPrice(105_000));

    await placeOrder(page);
    expect(api.createOrder).toHaveBeenCalledOnce();
  });

  it("stops when the coupon was removed in another tab, for online payment too", async () => {
    const coupon = { id: "c1", code: "SAVE", type: "FLAT_AMOUNT_OFF", value: 10_000 } as const;
    serverCart = cartOf(1, coupon);
    const page = await openCheckout();
    serverCart = cartOf(1);
    await placeOrder(page);
    expect(api.prepareCheckout).not.toHaveBeenCalled();
    expect(page.text()).toContain("Your cart has changed");
  });

  it("points to the orders page when the cart was already ordered in another tab", async () => {
    const page = await openCheckout();
    await page.chooseCod();
    serverCart = cartOf(0);
    await placeOrder(page);
    expect(api.createOrder).not.toHaveBeenCalled();
    expect(page.text()).toContain("Check your orders before trying again");
    expect(page.text()).toContain("Go to orders");
  });

  it("repeats a timed-out COD order with the same key although the cart is now empty", async () => {
    const page = await openCheckout();
    await page.chooseCod();
    api.createOrder.mockRejectedValueOnce(timeout);
    await placeOrder(page);
    expect(page.text()).toContain(ORDER_UNKNOWN);
    serverCart = cartOf(0);
    await placeOrder(page);
    expect(api.createOrder).toHaveBeenCalledTimes(2);
    expect(api.createOrder.mock.calls[1]![2]).toBe(api.createOrder.mock.calls[0]![2]);
  });
});

describe("the key the payment window is opened with (C6-1)", () => {
  const prepared = { checkoutSessionId: "s1", razorpayOrderId: "order_rzp1", amount: 55_000, currency: "INR" };

  it.each([
    ["the server's, also when the storefront was built with an older one", "rzp_test_rotated", "rzp_test_x", "rzp_test_rotated"],
    ["the server's, when the storefront was built without one", "rzp_test_rotated", "", "rzp_test_rotated"],
    ["its own, when the server does not send one yet", undefined, "rzp_test_x", "rzp_test_x"],
  ])("is %s", async (_name, razorpayKeyId, built, used) => {
    vi.stubEnv("NEXT_PUBLIC_RAZORPAY_KEY_ID", built);
    api.prepareCheckout.mockResolvedValue({ ...prepared, razorpayKeyId });
    const page = await openCheckout();
    await placeOrder(page);
    expect(razorpay.map(({ key }) => key)).toEqual([used]);
  });

  it("opens no window when there is none at all", async () => {
    vi.stubEnv("NEXT_PUBLIC_RAZORPAY_KEY_ID", "");
    api.prepareCheckout.mockResolvedValue(prepared);
    const page = await openCheckout();
    await placeOrder(page);
    expect(razorpay).toEqual([]);
    expect(page.text()).toContain("Payment gateway is not configured");
  });
});

describe("an order refused because its cart was changed or already ordered", () => {
  it("reloads the cart and asks the customer to check their orders", async () => {
    const page = await openCheckout();
    await page.chooseCod();
    api.createOrder.mockImplementation(async () => {
      serverCart = cartOf(0);
      throw new ApiError("CONFLICT", "Cart changed", 409, { hintKey: "state_conflict" });
    });
    await placeOrder(page);
    expect(page.text()).toContain("Check your orders before trying again");
    expect(page.text()).toContain("Go to orders");
    expect(page.text()).not.toMatch(/connection|couldn't confirm/i);
    expect(useCartStore.getState().items).toEqual([]);
    expect(api.push).not.toHaveBeenCalled();
  });
});

describe("a saved address edited or deleted in another tab", () => {
  const edited = { ...address, line1: "7 Hill Street", city: "Delhi", state: "Delhi", pincode: "110001" };
  const shown = { fullName: "Asha Rao", phone: "9876543210", line1: "12 Main Road", city: "Kochi", state: "Kerala", pincode: "682001" };

  it.each([
    ["COD", [edited]],
    ["PREPAID", [edited]],
    ["COD", []],
    ["PREPAID", []],
  ])("does not change where the order goes: to the address on screen (%s)", async (mode, now) => {
    const page = await openCheckout();
    if (mode === "COD") await page.chooseCod();
    api.getMyAddresses.mockResolvedValue(now);
    await placeOrder(page);
    const send = mode === "COD" ? api.createOrder : api.prepareCheckout;
    expect(send).toHaveBeenCalledOnce();
    expect(send.mock.calls[0]![0]).toMatchObject({ shippingAddress: shown, shippingChargePaise: 5_000 });
    expect(send.mock.calls[0]![0]).not.toHaveProperty("addressId");
  });

  it("sends an older saved address in the spelling the order accepts", async () => {
    api.getMyAddresses.mockResolvedValue([{ ...address, fullName: " Asha Rao ", phone: "+91 98765-43210", line2: null }]);
    const page = await openCheckout();
    await page.chooseCod();
    await placeOrder(page);
    expect(api.createOrder.mock.calls[0]![0].shippingAddress).toEqual({ ...shown, phone: "+919876543210" });
  });

  it("does not replace what the customer typed meanwhile", async () => {
    api.createOrder.mockRejectedValue(new ApiError("PRICE_CHANGED", "x", 409));
    const page = await openCheckout();
    await page.chooseCod();
    let arrive: (addresses: object[]) => void = () => undefined;
    api.getMyAddresses.mockReturnValue(new Promise((resolve) => (arrive = resolve)));
    await placeOrder(page);
    await page.fill({ line1: "99 Lake View" });
    await act(async () => arrive([edited]));
    await settle();
    expect(page.value("line1")).toBe("99 Lake View");
    expect(page.value("pincode")).toBe("682001");
  });
});

describe("a pincode that no courier serves", () => {
  const COD_TEXT = "Cash on Delivery is not available for this pincode. Choose Pay Online or try another address.";
  const TEXT = "Delivery is not available for this pincode. Try another address.";
  const refused = new ApiError("PINCODE_NOT_SERVICEABLE", "Delivery is unavailable for this pincode", 422);
  const rates = async (pincode: string) => ({ pincode, shippingCharge: chargeFor(pincode), estimatedDays: 2 });

  it("points to Pay Online when only Cash on Delivery is missing", async () => {
    api.getDeliveryRates.mockImplementation(async (pincode: string, _token: string, mode: string) => {
      if (mode === "COD") throw refused;
      return rates(pincode);
    });
    const page = await openCheckout();
    await page.chooseCod();
    expect(page.text()).toContain(COD_TEXT);
    expect(page.hasButton("Retry delivery estimate")).toBe(false);

    await page.chooseOnline();
    expect(page.text()).not.toContain(COD_TEXT);
    await placeOrder(page);
    expect(api.prepareCheckout).toHaveBeenCalledOnce();
  });

  it("keeps the present text for online payment, without a retry that cannot help", async () => {
    api.getDeliveryRates.mockRejectedValue(refused);
    const page = await openCheckout();
    expect(page.text()).toContain(TEXT);
    expect(page.hasButton("Retry delivery estimate")).toBe(false);
  });

  it("still offers the retry when the estimate itself failed", async () => {
    api.getDeliveryRates.mockRejectedValue(new ApiError("INTERNAL_ERROR", "x", 503));
    const page = await openCheckout();
    expect(page.hasButton("Retry delivery estimate")).toBe(true);
  });

  it("says the same when the COD order itself is refused, until another choice is made", async () => {
    api.createOrder.mockRejectedValue(refused);
    const page = await openCheckout();
    await page.chooseCod();
    await placeOrder(page);
    expect(page.text()).toContain(COD_TEXT);
    await page.chooseOnline();
    expect(page.text()).not.toContain(COD_TEXT);

    api.prepareCheckout.mockRejectedValue(refused);
    await placeOrder(page);
    expect(page.text()).toContain(TEXT);
  });
});

describe("a step before the order that gets no answer", () => {
  it("shows the normal message: no order can exist yet", async () => {
    api.checkPincodeServiceability.mockRejectedValue(timeout);
    const page = await openCheckout();
    await placeOrder(page);
    expect(page.text()).toContain("The server took too long to respond");
    expect(page.text()).not.toContain(ORDER_UNKNOWN);
    expect(page.text()).not.toContain("Go to orders");
  });

  it("keeps the warning when an earlier try may have placed the order", async () => {
    const page = await openCheckout();
    await page.chooseCod();
    api.createOrder.mockRejectedValueOnce(timeout);
    await placeOrder(page);
    api.checkPincodeServiceability.mockRejectedValue(timeout);
    await placeOrder(page);
    expect(page.text()).toContain(ORDER_UNKNOWN);
  });
});

describe("saving an address during checkout", () => {
  const typed = { fullName: "Ravi Rao", phone: "9876500000", line1: "7 Lake View", city: "Kochi", state: "Kerala", pincode: "682002" };
  const saveOne = async () => {
    const page = await openCheckout();
    await page.fill(typed);
    await page.saveAddress();
    api.createMyAddress.mockImplementation(async (_token: string, input: object) => ({ ...input, id: "address-2" }));
    await placeOrder(page);
    await page.unmount();
    expect(api.createMyAddress).toHaveBeenCalledOnce();
    return api.createMyAddress.mock.calls[0]![1] as { isDefault?: boolean };
  };

  it("does not make it the default when the saved addresses could not be loaded", async () => {
    api.getMyAddresses.mockRejectedValue(new TypeError("Failed to fetch"));
    expect((await saveOne()).isDefault).not.toBe(true);
  });

  it("makes the first address of an account the default", async () => {
    api.getMyAddresses.mockResolvedValue([]);
    expect((await saveOne()).isDefault).toBe(true);
  });
});

describe("a page reloaded while the online payment was open", () => {
  const NOTICE = "do not pay again";
  const openPayment = async () => {
    const page = await openCheckout();
    await placeOrder(page);
    expect(razorpay).toHaveLength(1);
    return page;
  };

  it("warns, and takes another payment only after the customer confirms", async () => {
    await (await openPayment()).unmount();
    const page = await openCheckout();
    expect(page.text()).toContain(NOTICE);
    await placeOrder(page);
    expect(razorpay).toHaveLength(1);

    await page.click("I have not paid");
    expect(page.text()).not.toContain(NOTICE);
    await placeOrder(page);
    expect(razorpay).toHaveLength(2);
  });

  it("says nothing after 45 minutes, or to another customer", async () => {
    await (await openPayment()).unmount();
    useAuthStore.setState((state) => ({ user: { ...state.user!, id: "u2" } }));
    const other = await openCheckout();
    expect(other.text()).not.toContain(NOTICE);
    await other.unmount();

    useAuthStore.setState((state) => ({ user: { ...state.user!, id: "u1" } }));
    const now = Date.now();
    const clock = vi.spyOn(Date, "now").mockReturnValue(now + 46 * 60_000);
    const later = await openCheckout();
    expect(later.text()).not.toContain(NOTICE);
    clock.mockRestore();
  });

  it("says nothing after the payment window was closed or the payment was handled", async () => {
    const page = await openPayment();
    await act(async () => razorpay[0]!.modal.ondismiss());
    await page.unmount();
    const again = await openCheckout();
    expect(again.text()).not.toContain(NOTICE);

    await placeOrder(again);
    api.confirmPrepaid.mockResolvedValue({ id: "order-1", status: "CONFIRMED" });
    await act(async () =>
      razorpay[1]!.handler({ razorpay_payment_id: "pay_1", razorpay_order_id: "order_rzp1", razorpay_signature: "s" }),
    );
    expect(stored.size).toBe(0);
  });
});

describe("Enter in a checkout field", () => {
  it("applies the typed coupon and does not place the order", async () => {
    api.applyCartCoupon.mockImplementation(async () => cartOf(1, { id: "c1", code: "SAVE", type: "FLAT_AMOUNT_OFF", value: 10_000 }));
    const page = await openCheckout();
    await page.chooseCod();
    await page.type("Enter coupon code", "save");
    await page.pressEnter("coupon");
    expect(api.applyCartCoupon).toHaveBeenCalledExactlyOnceWith("SAVE", "token");
    expect(api.createOrder).not.toHaveBeenCalled();
    expect(api.prepareCheckout).not.toHaveBeenCalled();
    expect(page.text()).toContain(formatPrice(45_000));
  });

  it("does not place the order from an address field; the button does", async () => {
    const page = await openCheckout();
    await page.chooseCod();
    await page.pressEnter("line1");
    expect(api.createOrder).not.toHaveBeenCalled();
    await placeOrder(page);
    expect(api.createOrder).toHaveBeenCalledOnce();
  });
});

describe("a coupon code that does not exist", () => {
  it("is called that", async () => {
    api.applyCartCoupon.mockRejectedValue(new ApiError("NOT_FOUND", "Coupon not found", 404));
    const page = await openCheckout();
    await page.type("Enter coupon code", "nope");
    await page.click("Apply");
    expect(page.text()).toContain("This coupon code is not valid.");
    const input = page.field("Promo code");
    const error = page.all().find((n) => n.props.role === "alert" && n.textContent === "This coupon code is not valid.")!;
    expect(input.props["aria-invalid"]).toBe(true);
    expect(input.props["aria-describedby"]).toBe(error.props.id);
    expect(page.text()).not.toContain("could not be found");
    // The error colour; a store's accent can be too pale to read (B8-4).
    expect(String(error.props.className).split(" ")).toContain("text-destructive");
  });
});

describe("a cart line that ran out of stock", () => {
  const refuse = (details?: object) =>
    new ApiError("INSUFFICIENT_STOCK", "Insufficient stock for variant 1f0c", 422, details as ApiError["details"]);

  it.each([
    ["COD", 0, "Honey (500 g) is sold out"],
    ["COD", 2, "Only 2 of Honey (500 g)"],
    ["PREPAID", 0, "Honey (500 g) is sold out"],
  ])("is named (%s, %i left)", async (mode, availableQuantity, text) => {
    const error = refuse({ productName: "Honey", variantName: "500 g", availableQuantity });
    api.createOrder.mockRejectedValue(error);
    api.prepareCheckout.mockRejectedValue(error);
    const page = await openCheckout();
    if (mode === "COD") await page.chooseCod();
    await placeOrder(page);
    expect(page.text()).toContain(text);
    expect(page.text()).not.toContain("1f0c");
  });

  it("keeps the general message when an older server names nothing", async () => {
    api.createOrder.mockRejectedValue(refuse());
    const page = await openCheckout();
    await page.chooseCod();
    await placeOrder(page);
    expect(page.text()).toContain("Not enough stock is available for this quantity.");
  });
});

describe("another customer's session takes over the tab", () => {
  const tokenOf = (sub: string) => `h.${Buffer.from(JSON.stringify({ sub })).toString("base64url")}.s`;
  const ravi = { id: "u2", email: null, phone: null, firstName: "Ravi", lastName: null, isVerified: true };
  const typed = { fullName: "Asha Private", phone: "9811111111", line1: "1 Asha Lane" };
  const payment = { razorpay_payment_id: "pay_1", razorpay_order_id: "order_rzp1", razorpay_signature: "s" };
  const confirmed = { id: "order-1", status: "CONFIRMED" };
  const signIn = async (step: () => void) => {
    await act(async () => step());
    await settle();
  };
  /** As after a refresh: first only the token is known, the profile follows. */
  const raviTakesOver = async () => {
    api.getMyAddresses.mockResolvedValue([{ ...address, id: "address-2", fullName: "Ravi Menon", line1: "5 Ravi Street" }]);
    await signIn(() => useAuthStore.getState().setAccessToken(tokenOf("u2")));
  };

  it("starts the form again with that customer's own address", async () => {
    const page = await openCheckout();
    await page.fill(typed);
    await raviTakesOver();
    expect(page.value("fullName")).toBe("Ravi Menon");
    expect(page.value("line1")).toBe("5 Ravi Street");
    await signIn(() => useAuthStore.getState().setSession(tokenOf("u2"), ravi));
    await page.chooseCod();
    await placeOrder(page);
    expect(api.createOrder.mock.calls[0]![0].shippingAddress).toMatchObject({ fullName: "Ravi Menon", phone: "9876543210" });
  });

  it("keeps the typed form when the session ends and the same customer signs in again", async () => {
    const page = await openCheckout();
    await page.fill(typed);
    await signIn(() => useAuthStore.getState().clearSession());
    expect(page.text()).toContain("Your session has ended. Please sign in again to place your order.");
    await signIn(() => useAuthStore.getState().setSession(tokenOf("u1"), { ...ravi, id: "u1", firstName: "Asha" }));
    expect(page.value("line1")).toBe("1 Asha Lane");
    expect(page.value("phone")).toBe("9811111111");
  });

  it("does not show the first customer's unconfirmed payment, and keeps its record for them", async () => {
    const page = await openCheckout();
    await placeOrder(page);
    api.confirmPrepaid.mockRejectedValue(new ApiError("UNAUTHORISED", "x", 401));
    await act(async () => razorpay[0]!.handler(payment));
    await settle();
    expect(page.hasButton("Retry confirmation")).toBe(true);

    await raviTakesOver();
    expect(page.hasButton("Retry confirmation")).toBe(false);
    expect(page.text()).not.toContain("pay_1");
    expect(stored.has("pending-checkout:u1")).toBe(true);
  });

  it("does not confirm a payment made in a window the first customer left open", async () => {
    const page = await openCheckout();
    await placeOrder(page);
    await raviTakesOver();
    api.confirmPrepaid.mockResolvedValue(confirmed);
    await act(async () => razorpay[0]!.handler(payment));
    await settle();
    expect(api.confirmPrepaid).not.toHaveBeenCalled();
    expect(api.push).not.toHaveBeenCalled();
    expect(page.text()).not.toContain("pay_1");
    expect(stored.has("pending-checkout:u1")).toBe(true);
  });

  it("leaves their cart and page alone when an answer for the first customer arrives late", async () => {
    const page = await openCheckout();
    await placeOrder(page);
    let answer: (order: object) => void = () => undefined;
    api.confirmPrepaid.mockReturnValue(new Promise((resolve) => (answer = resolve)));
    await act(async () => void razorpay[0]!.handler(payment));
    await raviTakesOver();
    await act(async () => answer(confirmed));
    await settle();
    expect(api.push).not.toHaveBeenCalled();
    expect(useCartStore.getState().items).toHaveLength(1);
    expect(stored.has("pending-checkout:u1")).toBe(false);
  });

  it.each(["COD", "PREPAID"])("does the same while the order request is running (%s)", async (mode) => {
    const page = await openCheckout();
    if (mode === "COD") await page.chooseCod();
    const send = mode === "COD" ? api.createOrder : api.prepareCheckout;
    let answer: (order: object) => void = () => undefined;
    send.mockReturnValue(new Promise((resolve) => (answer = resolve)));
    await placeOrder(page);
    expect(send).toHaveBeenCalledOnce();
    await raviTakesOver();
    await act(async () => answer({ ...confirmed, razorpayOrderId: "order_rzp1" }));
    await settle();
    expect(razorpay).toHaveLength(0);
    expect(api.push).not.toHaveBeenCalled();
    expect(useCartStore.getState().items).toHaveLength(1);
  });
});

describe("Place Order again long after a request that got no answer", () => {
  const keysOf = async (mode: string, minutes: number) => {
    const send = mode === "COD" ? api.createOrder : api.prepareCheckout;
    const page = await openCheckout();
    if (mode === "COD") await page.chooseCod();
    send.mockRejectedValueOnce(timeout);
    await placeOrder(page);
    const now = Date.now();
    const clock = vi.spyOn(Date, "now").mockReturnValue(now + minutes * 60_000);
    await placeOrder(page);
    clock.mockRestore();
    expect(send).toHaveBeenCalledTimes(2);
    return send.mock.calls.map((call) => call[2] as string);
  };

  it("prepares a new online payment, because the first one can no longer be paid", async () => {
    const [first, second] = await keysOf("PREPAID", 26);
    expect(second).not.toBe(first);
  });

  it("repeats the same online payment within 25 minutes, and the same COD order at any time", async () => {
    const [first, second] = await keysOf("PREPAID", 20);
    expect(second).toBe(first);
    const [order, again] = await keysOf("COD", 120);
    expect(again).toBe(order);
  });
});

describe("once the order is placed", () => {
  it.each(["COD", "PREPAID"])("asks for no more delivery rates (%s)", async (mode) => {
    const page = await openCheckout();
    if (mode === "COD") await page.chooseCod();
    api.getDeliveryRates.mockClear();
    api.getDeliveryRates.mockRejectedValue(new ApiError("VALIDATION_ERROR", "At least one cart item is required", 400));
    await placeOrder(page);
    if (mode === "PREPAID") {
      api.confirmPrepaid.mockResolvedValue({ id: "order-1", status: "CONFIRMED" });
      await act(async () =>
        razorpay[0]!.handler({ razorpay_payment_id: "pay_1", razorpay_order_id: "order_rzp1", razorpay_signature: "s" }),
      );
      await settle();
    }
    expect(api.push).toHaveBeenCalledOnce();
    expect(api.getDeliveryRates).not.toHaveBeenCalled();
    expect(page.hasButton("Retry delivery estimate")).toBe(false);
  });

  it("asks for none while the cart is empty, and again once it has items", async () => {
    const page = await openCheckout();
    api.getDeliveryRates.mockClear();
    await act(async () => useCartStore.getState().setCart(cartOf(0)));
    await settle();
    expect(api.getDeliveryRates).not.toHaveBeenCalled();
    await act(async () => useCartStore.getState().setCart(cartOf(2)));
    await settle();
    expect(api.getDeliveryRates).toHaveBeenCalledOnce();
    expect(page.text()).toContain(formatPrice(105_000));
  });
});

describe("a payment that is not confirmed yet", () => {
  it("is explained above the address form, and read out, after a reload", async () => {
    const first = await openCheckout();
    await placeOrder(first);
    api.confirmPrepaid.mockRejectedValue(new ApiError("UNAUTHORISED", "x", 401));
    await act(async () =>
      razorpay[0]!.handler({ razorpay_payment_id: "pay_1", razorpay_order_id: "order_rzp1", razorpay_signature: "s" }),
    );
    await settle();
    // The bar on phones shows only the first two lines.
    expect(first.text()).toContain("Don't pay again. Your payment went through");
    await first.unmount();

    const page = await openCheckout();
    const nodes = page.all();
    const notice = nodes.findIndex((n) => n.props.role === "status" && n.textContent.includes("Payment received, order not confirmed yet"));
    expect(notice).toBeGreaterThan(-1);
    expect(nodes[notice]!.textContent).toContain("pay_1");
    expect(notice).toBeLessThan(nodes.findIndex((n) => n.props.id === "fullName"));
    expect(page.text().split("order not confirmed yet")).toHaveLength(2);
  });

  it("can be repeated from the summary beside the form, where Place Order was (C7-1)", async () => {
    const page = await openCheckout();
    await placeOrder(page);
    api.confirmPrepaid.mockRejectedValue(new ApiError("UNAUTHORISED", "x", 401));
    await act(async () =>
      razorpay[0]!.handler({ razorpay_payment_id: "pay_1", razorpay_order_id: "order_rzp1", razorpay_signature: "s" }),
    );
    await settle();
    const summary = page.all().find((n) => n.nodeName === "ASIDE")!;
    const buttons = () => summary.all().filter((n) => n.nodeName === "BUTTON" && String(n.props.className).includes("lg:block"));
    expect(buttons().map((n) => [n.textContent, n.props.type, Boolean(n.props.disabled)])).toEqual([
      ["Retry confirmation", "button", false],
    ]);
    expect(page.text()).not.toContain("Confirm your order below");

    api.confirmPrepaid.mockClear();
    api.confirmPrepaid.mockReturnValue(new Promise(() => undefined));
    await act(async () => (buttons()[0]!.props.onClick as () => void)());
    await settle();
    expect(api.confirmPrepaid).toHaveBeenCalledOnce();
    expect(buttons().map((n) => [n.textContent, Boolean(n.props.disabled)])).toEqual([["Confirming…", true]]);
  });
});

describe("the sign-in prompt", () => {
  it("does not speak of an ended session to a guest", async () => {
    useAuthStore.setState({ accessToken: null, user: null, storefrontSessionStatus: "guest" });
    const page = await mount(CheckoutForm, {});
    open.push(page.unmount);
    expect(page.text()).toContain("Please sign in to place an order.");
    expect(page.text()).not.toContain("session has ended");
  });
});

describe("the checkout on a narrow phone", () => {
  it("lets the coupon field shrink so that Apply stays inside the card", async () => {
    const page = await openCheckout();
    expect(String(page.field("Enter coupon code").props.className).split(" ")).toContain("min-w-0");
  });

  it("wraps a long product name inside its row", async () => {
    const page = await openCheckout();
    const name = page.all().find((n) => n.nodeName === "SPAN" && n.textContent === "Honey")!;
    // `truncate` has no effect on an inline element.
    expect(String(name.props.className).split(" ")).toEqual(expect.arrayContaining(["line-clamp-2", "break-words"]));
    expect(name.props.className).not.toContain("truncate");
  });
});

describe("checkout reloaded by a signed-in customer (W8-1)", () => {
  const coupon = { id: "c1", code: "SAVE", type: "FLAT_AMOUNT_OFF", value: 10_000 } as const;
  const guestCart: Cart = { ...cartOf(0), id: "guest", meta: { ...cartOf(0).meta, isGuest: true } };
  const down = new ApiError("INTERNAL_ERROR", "x", 503);
  const signIn = async (accessToken = "token") => {
    await act(async () => useAuthStore.setState({ accessToken, storefrontSessionStatus: "authenticated" }));
    await settle();
  };
  /** Only what the browser kept is there: the saved cart, and no session until the cookie has answered. */
  async function reload() {
    useCartStore.setState({ isServerSynced: false });
    useAuthStore.setState({ accessToken: null, storefrontSessionStatus: "checking" });
    return openCheckout();
  }
  beforeEach(() => {
    api.getCart.mockImplementation(async (token: string | null) => (token ? serverCart : guestCart));
    api.removeCartCoupon.mockImplementation(async (token: string | null) => {
      if (!token) return guestCart;
      serverCart = { ...serverCart, coupon: null, discountAmount: 0, total: serverCart.subtotal };
      return serverCart;
    });
  });

  it("keeps the order and the notice of an open payment when the cart cannot be read", async () => {
    stored.set("open-checkout-payment:u1", JSON.stringify({ openedAt: Date.now() }));
    api.getCart.mockImplementation(async (token: string | null) => {
      if (token) throw down;
      return guestCart;
    });
    api.removeCartCoupon.mockImplementation(async (token: string | null) => {
      if (token) throw down;
      return guestCart;
    });
    const page = await reload();
    await signIn();
    expect(page.text()).not.toContain("Your cart is empty");
    expect(page.text()).toContain("do not pay again");
    expect(page.text()).toContain("Honey");
  });

  it("takes the coupon of an earlier visit off the customer's cart, once", async () => {
    serverCart = cartOf(1, coupon);
    const page = await reload();
    expect(api.removeCartCoupon).not.toHaveBeenCalled();
    await signIn();
    expect(api.removeCartCoupon.mock.calls).toEqual([["token"]]);
    expect(useCartStore.getState().cart?.coupon).toBeNull();

    // One applied during this visit stays, also when the session is renewed or checked again.
    api.applyCartCoupon.mockImplementation(async () => (serverCart = cartOf(1, coupon)));
    await page.type("Enter coupon code", "save");
    await page.click("Apply");
    await act(async () => useAuthStore.setState({ accessToken: null, storefrontSessionStatus: "checking" }));
    await signIn("token-2");
    expect(api.removeCartCoupon).toHaveBeenCalledOnce();
    expect(useCartStore.getState().cart?.coupon?.code).toBe("SAVE");
  });

  it("does not take a visitor's empty cart for the customer's after a late sign-in", async () => {
    const page = await reload();
    await act(async () => useAuthStore.setState({ storefrontSessionStatus: "guest" }));
    await settle();
    expect(page.text()).toContain("Please sign in to place an order");
    expect(useCartStore.getState()).toMatchObject({ items: [], isServerSynced: true });

    api.getCart.mockRejectedValue(down);
    await signIn();
    expect(page.text()).not.toContain("Your cart is empty");
    api.getCart.mockImplementation(async () => serverCart);
    await signIn("token-2");
    expect(page.text()).toContain("Honey");
  });

  it("asks again when the session was interrupted before the coupon was gone", async () => {
    serverCart = cartOf(1, coupon);
    await reload();
    api.removeCartCoupon.mockImplementationOnce(() => new Promise(() => undefined));
    await signIn();
    await act(async () => useAuthStore.setState({ accessToken: null, storefrontSessionStatus: "checking" }));
    await signIn("token-2");
    expect(api.removeCartCoupon.mock.calls).toEqual([["token"], ["token-2"]]);
    expect(useCartStore.getState().cart?.coupon).toBeNull();
  });
});
