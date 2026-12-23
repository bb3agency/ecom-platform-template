import { apiClient } from "@/lib/api";
import { storefrontApiClient } from "@/lib/storefront-api-client";
import type { User } from "@/types/user";

/** Safe unwrap for `{ items, meta }` or bare-array API responses. */
function unwrapItems<T>(response: unknown): T[] {
  if (Array.isArray(response)) return response as T[];
  if (
    response !== null &&
    typeof response === "object" &&
    "items" in response &&
    Array.isArray((response as { items: unknown }).items)
  ) {
    return (response as { items: T[] }).items;
  }
  return [];
}

export interface UserAddress {
  id: string;
  fullName: string;
  phone: string;
  line1: string;
  line2: string | null;
  city: string;
  state: string;
  pincode: string;
  isDefault?: boolean;
  createdAt?: string;
  updatedAt?: string;
}

export async function getCurrentUser(accessToken: string): Promise<User> {
  // Raw client on purpose: called from inside the cookie-refresh flow
  // (restoreAuthSessionFromCookie), so it must never trigger another refresh.
  return apiClient<User>("/users/me", {
    method: "GET",
    accessToken,
  });
}

export async function getMyAddresses(accessToken: string): Promise<UserAddress[]> {
  // 100 is the most the server gives at once; without a limit it gives 20.
  const response = await storefrontApiClient<unknown>("/users/me/addresses?limit=100", {
    method: "GET",
    accessToken,
  });
  return unwrapItems<UserAddress>(response);
}

export interface UserOrder {
  id: string;
  orderNumber: string;
  status: string;
  /** Missing from an older server's list answer. */
  paymentMode?: "PREPAID" | "COD";
  total: number;
  createdAt: string;
  /** Never in the list answer (only `getMyOrder` has it); kept so existing order pages compile. */
  invoice?: { hasPdf?: boolean } | null;
  /** Recorded when the order was placed. False: delivery happens outside this store. Missing = true. */
  deliveryEnabled?: boolean;
}

export interface UserOrdersPage {
  orders: UserOrder[];
  /** All orders of this customer, not only the ones on this page. */
  total: number;
  totalPages: number;
}

const ORDERS_PER_PAGE = 20;

/** One page of the customer's orders, newest first. */
export async function getMyOrdersPage(accessToken: string, page: number): Promise<UserOrdersPage> {
  const response = await storefrontApiClient<unknown>(
    `/users/me/orders?page=${page}&limit=${ORDERS_PER_PAGE}`,
    { method: "GET", accessToken },
  );
  const orders = unwrapItems<UserOrder>(response);
  const meta = (response as { meta?: { total?: unknown; totalPages?: unknown } } | null)?.meta;
  return {
    orders,
    total: typeof meta?.total === "number" ? meta.total : orders.length,
    totalPages: typeof meta?.totalPages === "number" ? meta.totalPages : 1,
  };
}

/** The newest orders only. An order history page needs `getMyOrdersPage`. */
export async function getMyOrders(accessToken: string): Promise<UserOrder[]> {
  return (await getMyOrdersPage(accessToken, 1)).orders;
}

export type CreateUserAddressInput = {
  fullName: string;
  phone: string;
  line1: string;
  line2?: string | null;
  city: string;
  state: string;
  pincode: string;
  isDefault?: boolean;
};

export async function createMyAddress(
  accessToken: string,
  input: CreateUserAddressInput,
): Promise<UserAddress> {
  return storefrontApiClient<UserAddress>("/users/me/addresses", {
    method: "POST",
    accessToken,
    body: JSON.stringify(input),
  });
}

export async function updateMyAddress(
  accessToken: string,
  id: string,
  input: Partial<Omit<UserAddress, "id" | "createdAt" | "updatedAt">>,
): Promise<UserAddress> {
  return storefrontApiClient<UserAddress>(`/users/me/addresses/${id}`, {
    method: "PATCH",
    accessToken,
    body: JSON.stringify(input),
  });
}

export async function deleteMyAddress(
  accessToken: string,
  id: string,
): Promise<void> {
  return storefrontApiClient<void>(`/users/me/addresses/${id}`, {
    method: "DELETE",
    accessToken,
  });
}

/**
 * Profile update — NAMES ONLY. `email` and `phone` are login/recovery
 * identifiers and are rejected by the API here (pentest F-1, 2026-08-15):
 * holding an access token does not prove you own the value being set. Use
 * requestIdentifierChange → verifyIdentifierChange instead.
 */
export async function updateMyProfile(
  accessToken: string,
  input: { firstName?: string; lastName?: string },
): Promise<User> {
  return storefrontApiClient<User>("/users/me", {
    method: "PATCH",
    accessToken,
    body: JSON.stringify(input),
  });
}

export type IdentifierType = "email" | "phone";

export interface IdentifierChangeRequestResult {
  message: string;
  type: IdentifierType;
  /** Masked target of the confirmation code, e.g. `me••@example.com`. */
  currentTargetMasked: string;
  /** Masked new target; null when removing a mobile number. */
  newTargetMasked: string | null;
  expiresInSeconds: number;
}

/**
 * Step 1 of changing a login identifier: sends a code to the identifier already
 * on the account (the ownership proof) and, when setting a new value, a second
 * code to that value. Pass `newValue: null` to remove a mobile number.
 */
export async function requestIdentifierChange(
  accessToken: string,
  input: { type: IdentifierType; newValue: string | null },
): Promise<IdentifierChangeRequestResult> {
  return storefrontApiClient<IdentifierChangeRequestResult>("/users/me/identifier/change/request", {
    method: "POST",
    accessToken,
    body: JSON.stringify(input),
  });
}

/**
 * Step 2: submit both codes to commit the change. Every session is revoked on
 * success, so the caller must send the user back through sign-in.
 */
export async function verifyIdentifierChange(
  accessToken: string,
  input: { type: IdentifierType; currentOtp: string; newOtp?: string },
): Promise<User> {
  return storefrontApiClient<User>("/users/me/identifier/change/verify", {
    method: "POST",
    accessToken,
    body: JSON.stringify(input),
  });
}
