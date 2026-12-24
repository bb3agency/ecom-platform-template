import { createIdempotencyKey } from "@/lib/idempotency";
import { createRetryableAction, type RetryableAction } from "@/lib/retryable-action";
import { storefrontApiClient } from "@/lib/storefront-api-client";
import type { Cart, DeliveryRates } from "@/types/cart";
import {
  addCartItemInputSchema,
  updateCartItemInputSchema,
} from "@/lib/validators";

export interface AddCartItemInput {
  variantId: string;
  quantity: number;
}

export interface UpdateCartItemInput {
  quantity: number;
}

/**
 * Adding an item (and a guest applying a limited coupon) is not repeatable: tapping again
 * after a timeout must replay the first request, not add a second one. Any cart the
 * server has shown since ends that: tapping again then means "one more".
 */
const addItemAction = createRetryableAction();
const applyCouponAction = createRetryableAction();
/**
 * A replayed response carries no Set-Cookie. A guest whose very first cart call was lost
 * never got a cart_session cookie, and a replay would show a cart the browser cannot
 * open. So guests replay only once a cart response has reached this page.
 */
let guestCartReceived = false;
/**
 * A visitor's first cart answer sets the cart_session cookie. A read or a second item sent while
 * the first item is being added has no cookie yet and would get another cart, so they wait for it.
 */
let guestAdd: Promise<unknown> | null = null;

async function cartRequest(request: Promise<Cart>, accessToken: string | null | undefined): Promise<Cart> {
  const cart = await request;
  addItemAction.reset();
  applyCouponAction.reset();
  if (!accessToken) guestCartReceived = true;
  return cart;
}

function runCartAction(
  action: RetryableAction,
  payload: unknown,
  accessToken: string | null | undefined,
  request: (idempotencyKey: string) => Promise<Cart>,
): Promise<Cart> {
  // On the server this module is shared by every visitor, so nothing is remembered there.
  const canReplay = typeof window !== "undefined" && (Boolean(accessToken) || guestCartReceived);
  if (!canReplay) return cartRequest(request(createIdempotencyKey()), accessToken);
  // The signed-in state is part of the action: a guest cart and an account cart differ.
  return cartRequest(action.run({ payload, signedIn: Boolean(accessToken) }, request), accessToken);
}

export async function getCart(accessToken?: string | null): Promise<Cart> {
  if (!accessToken) await guestAdd;
  return cartRequest(
    storefrontApiClient<Cart>("/cart", {
      method: "GET",
      accessToken: accessToken ?? null,
    }),
    accessToken,
  );
}

export async function addCartItem(
  input: AddCartItemInput,
  accessToken?: string | null,
): Promise<Cart> {
  const body = addCartItemInputSchema.parse(input);
  const add = () =>
    runCartAction(addItemAction, body, accessToken, (idempotencyKey) =>
      storefrontApiClient<Cart>("/cart/items", {
        method: "POST",
        accessToken: accessToken ?? null,
        idempotencyKey,
        body: JSON.stringify(body),
      }),
    );
  if (accessToken) return add();
  const added = guestAdd ? guestAdd.then(add) : add();
  guestAdd = added.catch(() => undefined);
  return added;
}

export async function updateCartItem(
  id: string,
  input: UpdateCartItemInput,
  accessToken?: string | null,
): Promise<Cart> {
  const body = updateCartItemInputSchema.parse(input);
  return cartRequest(
    storefrontApiClient<Cart>(`/cart/items/${id}`, {
      method: "PATCH",
      accessToken: accessToken ?? null,
      body: JSON.stringify(body),
    }),
    accessToken,
  );
}

export async function removeCartItem(
  id: string,
  accessToken?: string | null,
): Promise<Cart> {
  return cartRequest(
    storefrontApiClient<Cart>(`/cart/items/${id}`, {
      method: "DELETE",
      accessToken: accessToken ?? null,
    }),
    accessToken,
  );
}

export async function clearCart(accessToken?: string | null): Promise<Cart> {
  return cartRequest(
    storefrontApiClient<Cart>("/cart", {
      method: "DELETE",
      accessToken: accessToken ?? null,
    }),
    accessToken,
  );
}

export async function mergeCart(accessToken: string): Promise<Cart> {
  return cartRequest(
    storefrontApiClient<Cart>("/cart/merge", {
      method: "POST",
      accessToken,
      body: JSON.stringify({}),
    }),
    accessToken,
  );
}

export async function checkPincodeServiceability(
  pincode: string,
): Promise<{ pincode: string; serviceable: boolean }> {
  return storefrontApiClient<{ pincode: string; serviceable: boolean }>(
    "/cart/check-pincode",
    {
      method: "POST",
      body: JSON.stringify({ pincode }),
    },
  );
}

export async function getDeliveryRates(
  pincode: string,
  accessToken?: string | null,
  paymentMode: "COD" | "PREPAID" = "PREPAID",
): Promise<DeliveryRates> {
  const params = new URLSearchParams({ pincode, paymentMode }).toString();
  return storefrontApiClient<DeliveryRates>(`/cart/delivery-rates?${params}`, {
    method: "GET",
    accessToken: accessToken ?? null,
  });
}

export async function applyCartCoupon(
  code: string,
  accessToken?: string | null,
): Promise<Cart> {
  const body = { code: code.trim() };
  return runCartAction(applyCouponAction, body, accessToken, (idempotencyKey) =>
    storefrontApiClient<Cart>("/cart/coupon", {
      method: "POST",
      accessToken: accessToken ?? null,
      idempotencyKey,
      body: JSON.stringify(body),
    }),
  );
}

export async function removeCartCoupon(
  accessToken?: string | null,
): Promise<Cart> {
  return cartRequest(
    storefrontApiClient<Cart>("/cart/coupon", {
      method: "DELETE",
      accessToken: accessToken ?? null,
    }),
    accessToken,
  );
}
