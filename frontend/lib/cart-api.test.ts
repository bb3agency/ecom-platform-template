import { beforeEach, describe, expect, it, vi } from "vitest";
import { applyCartCoupon, removeCartCoupon } from "@/lib/cart-api";

const apiClientMock = vi.fn();

vi.mock("@/lib/api", () => ({
  apiClient: (...args: unknown[]) => apiClientMock(...args),
}));

vi.mock("@/lib/idempotency", () => ({
  createIdempotencyKey: () => "test-idempotency-key",
}));

describe("cart-api coupon helpers", () => {
  beforeEach(() => {
    apiClientMock.mockReset();
    apiClientMock.mockResolvedValue({ id: "cart_1", items: [] });
  });

  it("applyCartCoupon posts trimmed coupon code", async () => {
    await applyCartCoupon("  save10  ", "token_1");

    expect(apiClientMock).toHaveBeenCalledWith("/cart/coupon", {
      method: "POST",
      accessToken: "token_1",
      idempotencyKey: "test-idempotency-key",
      body: JSON.stringify({ code: "save10" }),
    });
  });

  it("removeCartCoupon deletes applied coupon", async () => {
    await removeCartCoupon("token_1");

    expect(apiClientMock).toHaveBeenCalledWith("/cart/coupon", {
      method: "DELETE",
      accessToken: "token_1",
    });
  });
});

describe("a visitor's first item", () => {
  const item = { variantId: "3f0c9a52-6f43-4c0e-9d53-0a3c1f7a2b11", quantity: 1 };
  const called = () => apiClientMock.mock.calls.map(([path, options]) => `${(options as RequestInit).method} ${path}`);

  // The module remembers the last item of a visitor, so each case starts with a new one.
  let addCartItem: typeof import("@/lib/cart-api").addCartItem;
  let getCart: typeof import("@/lib/cart-api").getCart;
  beforeEach(async () => {
    apiClientMock.mockReset();
    vi.resetModules();
    ({ addCartItem, getCart } = await import("@/lib/cart-api"));
  });

  it("is stored before the cart is read, so both answers are about one cart", async () => {
    let answerAdd: (cart: unknown) => void = () => undefined;
    apiClientMock.mockImplementationOnce(() => new Promise((resolve) => (answerAdd = resolve)));
    apiClientMock.mockResolvedValue({ id: "cart_1", items: [item] });
    const added = addCartItem(item, null);
    const read = getCart(null);
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(called()).toEqual(["POST /cart/items"]);
    answerAdd({ id: "cart_1", items: [item] });
    await Promise.all([added, read]);
    expect(called()).toEqual(["POST /cart/items", "GET /cart"]);
  });

  it("is stored before a second item is sent", async () => {
    let answerFirst: (cart: unknown) => void = () => undefined;
    apiClientMock.mockImplementationOnce(() => new Promise((resolve) => (answerFirst = resolve)));
    apiClientMock.mockResolvedValue({ id: "cart_1", items: [item] });
    const first = addCartItem(item, null);
    const second = addCartItem({ ...item, variantId: "3f0c9a52-6f43-4c0e-9d53-0a3c1f7a2b12" }, null);
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(called()).toEqual(["POST /cart/items"]);
    answerFirst({ id: "cart_1", items: [item] });
    await Promise.all([first, second]);
    expect(called()).toEqual(["POST /cart/items", "POST /cart/items"]);
  });

  it("that fails does not stop the cart from being read", async () => {
    apiClientMock.mockRejectedValueOnce(new Error("network"));
    apiClientMock.mockResolvedValue({ id: "cart_1", items: [] });
    const added = addCartItem(item, null);
    const read = getCart(null);
    await expect(added).rejects.toThrow("network");
    await expect(read).resolves.toMatchObject({ id: "cart_1" });
  });

  it("does not hold up the cart of a signed-in customer", async () => {
    apiClientMock.mockImplementationOnce(() => new Promise(() => undefined));
    apiClientMock.mockResolvedValue({ id: "cart_2", items: [] });
    void addCartItem(item, null);
    await expect(getCart("token_1")).resolves.toMatchObject({ id: "cart_2" });
  });
});
