import { ApiError } from "@/lib/api";
import { getCart, mergeCart } from "@/lib/cart-api";
import { toast } from "@/lib/toast";
import { useCartStore } from "@/stores/cart";

/**
 * Background cart reads (page load, sign-in). They never block the shopper: a failure
 * keeps the last known cart on screen and says so, and a slow response never replaces a
 * cart the shopper has changed (or an order has emptied) in the meantime.
 */

const SYNC_FAILED_MESSAGE =
  "We could not refresh your cart, so it may be out of date. Reload the page to try again.";
const MERGE_FAILED_MESSAGE =
  "Some items you added before signing in could not be moved to your account's cart. Please check your cart.";

/** `GET /cart` into the store. `isCancelled` drops the result of a superseded read. */
export async function syncCartFromServer(
  accessToken: string | null,
  isCancelled: () => boolean = () => false,
): Promise<void> {
  const startedAt = useCartStore.getState().cartRevision;
  try {
    const cart = await getCart(accessToken);
    if (!isCancelled()) {
      useCartStore.getState().applySyncedCart(cart, startedAt);
    }
  } catch (error) {
    if (isCancelled()) return;
    // A 401 has already ended the session, and that re-runs the sync as a guest.
    if (error instanceof ApiError && error.status === 401) return;
    // A guest with nothing in the cart has nothing that could be out of date.
    if (!accessToken && useCartStore.getState().items.length === 0) return;
    toast.warning(SYNC_FAILED_MESSAGE, { duration: 6000 });
  }
}

/**
 * Merges guest cart (cart_session cookie) into the authenticated user's cart.
 * Always attempted after login/signup — not only when pendingMerge was flagged.
 */
export async function mergeGuestCart(accessToken: string): Promise<void> {
  const { cartRevision: startedAt, pendingMerge } = useCartStore.getState();
  try {
    const merged = await mergeCart(accessToken);
    // The response IS the merged cart. Storing it as a write also stops a `GET /cart`
    // that started before the merge from putting the unmerged cart back. Skipped when
    // the cart changed meanwhile, e.g. cleared by a logout.
    if (useCartStore.getState().cartRevision === startedAt) {
      useCartStore.getState().setCart(merged);
    }
  } catch {
    // Non-fatal, and only worth a message when this shopper really added items as a guest.
    if (pendingMerge) toast.warning(MERGE_FAILED_MESSAGE, { duration: 6000 });
  }
  useCartStore.getState().clearPendingMerge();
}
