import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Cart } from "@/types/cart";

const apiClientMock = vi.fn();
const refreshMock = vi.fn();
vi.mock("@/lib/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/api")>()),
  apiClient: (...args: unknown[]) => apiClientMock(...args),
}));
vi.mock("@/lib/restore-auth-session", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/restore-auth-session")>()),
  refreshAccessTokenOnce: () => refreshMock(),
}));

import { ApiError, type ApiClientOptions } from "@/lib/api";
import { addCartItem } from "@/lib/cart-api";
import { syncCartFromServer } from "@/lib/cart-sync";
import { useAuthStore } from "@/stores/auth";
import { useCartStore } from "@/stores/cart";
import { useToastStore } from "@/stores/toast";

const cartOf = (id: string, isGuest: boolean): Cart => ({
  id,
  items: [],
  subtotal: 0,
  discountAmount: 0,
  total: 0,
  coupon: null,
  meta: { isGuest, reservationExpiresAt: null, reservedItemCount: 0 },
});

/** The cart API: an account cart for a valid token, a guest cart without one, else 401. */
function serveCart(_endpoint: string, options: ApiClientOptions): Promise<Cart> {
  if (!options.accessToken) return Promise.resolve(cartOf("guest", true));
  if (options.accessToken === "fresh") return Promise.resolve(cartOf("account", false));
  return Promise.reject(new ApiError("UNAUTHORISED", "Authentication required", 401));
}

const token = () => useAuthStore.getState().accessToken;
const item = { variantId: "11111111-1111-4111-8111-111111111111", quantity: 1 };

describe("cart calls with an expired access token", () => {
  beforeEach(() => {
    apiClientMock.mockReset().mockImplementation(serveCart);
    refreshMock.mockReset();
    useCartStore.getState().setCart(cartOf("account", false));
    useAuthStore.setState({ accessToken: "expired", storefrontSessionStatus: "authenticated" });
    useToastStore.getState().clear();
  });

  it("adds to the account's cart after refreshing, with the same idempotency key", async () => {
    refreshMock.mockResolvedValue({ accessToken: "fresh" });
    expect((await addCartItem(item, token())).id).toBe("account");
    const keys = apiClientMock.mock.calls.map(([, options]) => (options as ApiClientOptions).idempotencyKey);
    expect(keys).toHaveLength(2);
    expect(keys[0]).toBeTruthy();
    expect(keys[1]).toBe(keys[0]);
    expect(token()).toBe("fresh");
  });

  it("continues on a guest cart when the session has really ended", async () => {
    refreshMock.mockRejectedValue(new ApiError("UNAUTHORISED", "refresh token expired", 401));
    await expect(addCartItem(item, token())).rejects.toMatchObject({ status: 401 });
    expect(token()).toBeNull();
    expect(useAuthStore.getState().storefrontSessionStatus).toBe("guest");

    // What useCartSync does when the token in the store changes.
    await syncCartFromServer(token());
    expect(useCartStore.getState().cart).toMatchObject({ id: "guest", meta: { isGuest: true } });
    expect((await addCartItem(item, token())).id).toBe("guest");
    expect(refreshMock).toHaveBeenCalledTimes(1);
    expect(useToastStore.getState().toasts).toHaveLength(0);
  });

  it("stays signed in when the refresh only failed for a moment", async () => {
    refreshMock.mockRejectedValueOnce(new ApiError("INTERNAL_ERROR", "unavailable", 503));
    await expect(addCartItem(item, token())).rejects.toMatchObject({ status: 503 });
    expect(token()).toBe("expired");
    refreshMock.mockResolvedValue({ accessToken: "fresh" });
    expect((await addCartItem(item, token())).id).toBe("account");
  });
});
