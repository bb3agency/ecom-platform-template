import { ApiError } from "@/lib/api";
import { isTransientRequestError } from "@/lib/transient-error";
import { addToWishlist } from "@/lib/wishlist-api";
import { useWishlistStore } from "@/stores/wishlist";

/**
 * Pushes guest-saved favourites (held in the local wishlist store / localStorage)
 * into the authenticated user's server wishlist after login, so favourites added
 * while logged out are not lost on sign-in. Only those: anything else in the local
 * list came from the server, and may have been removed there since. An item that got
 * no answer is kept for the next sync; one the server refused is dropped.
 */
export async function mergeGuestWishlistAfterAuth(
  accessToken: string,
): Promise<void> {
  const localIds = useWishlistStore.getState().guestAdded;
  if (localIds.length === 0) return;
  const settled = await Promise.all(
    localIds.map((productId) =>
      addToWishlist(productId, accessToken).then(
        () => true,
        (error: unknown) =>
          !isTransientRequestError(error) && !(error instanceof ApiError && error.status === 401),
      ),
    ),
  );
  useWishlistStore.getState().clearGuestAdded(localIds.filter((_, index) => settled[index]));
}
