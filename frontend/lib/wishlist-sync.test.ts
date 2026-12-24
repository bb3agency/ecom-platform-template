import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { mount } from "./test/mini-dom";
import { browserStorage } from "./test/browser-storage";
import { ApiError } from "@/lib/api";

const api = vi.hoisted(() => ({ addToWishlist: vi.fn(), getWishlist: vi.fn() }));
vi.mock("@/lib/wishlist-api", () => api);
vi.mock("@/components/providers/StoreConfigProvider", () => ({
  useStoreConfig: () => ({ wishlistEnabled: true }),
}));

import { useWishlistSync } from "@/hooks/use-wishlist-sync";
import { STORAGE_PREFIX } from "@/lib/constants";
import { useAuthStore } from "@/stores/auth";
import { useWishlistStore } from "@/stores/wishlist";

const Sync = () => {
  useWishlistSync();
  return null;
};
const wishlist = () => useWishlistStore.getState();
const pushed = () => api.addToWishlist.mock.calls.map(([id]) => id as string);
const onServer = (...ids: string[]) =>
  api.getWishlist.mockResolvedValue({ items: ids.map((id) => ({ id, product: { id } })) });
const open: Array<() => Promise<void>> = [];
const loadPage = async () => {
  open.push((await mount(Sync, {})).unmount);
};

beforeEach(() => {
  vi.resetAllMocks();
  api.addToWishlist.mockResolvedValue({});
  useAuthStore.setState({ accessToken: null, user: null });
  wishlist().clear();
});
afterEach(async () => {
  for (const unmount of open.splice(0)) await unmount();
});

describe("wishlist sync", () => {
  it("does not bring back a product that was removed on another device", async () => {
    useAuthStore.setState({ accessToken: "token" });
    wishlist().setItems(["x", "y"]);
    wishlist().toggleItem("z", true); // The product card tells the server itself.
    onServer("y", "z");
    await loadPage();
    expect(pushed()).toEqual([]);
    expect([...wishlist().items]).toEqual(["y", "z"]);
  });

  it("moves what a guest saved into the account, once", async () => {
    wishlist().toggleItem("a", true);
    wishlist().toggleItem("b", true);
    wishlist().toggleItem("b", false);
    useAuthStore.setState({ accessToken: "token" });
    onServer("a");
    await loadPage();
    expect(pushed()).toEqual(["a"]);
    await loadPage();
    expect(pushed()).toEqual(["a"]);
  });

  it("tries again later when a guest's product could not be sent, unless it was refused", async () => {
    wishlist().toggleItem("a", true);
    wishlist().toggleItem("gone", true);
    useAuthStore.setState({ accessToken: "token" });
    onServer();
    api.addToWishlist.mockImplementation(async (id: string) => {
      throw id === "a" ? new TypeError("Failed to fetch") : new ApiError("NOT_FOUND", "x", 404);
    });
    await loadPage();
    await loadPage();
    expect(pushed()).toEqual(["a", "gone", "a"]);
  });

  it("still sends a list that was saved before guest items were tracked", async () => {
    const name = `${STORAGE_PREFIX}-wishlist`;
    browserStorage.setItem(name, JSON.stringify({ state: { items: ["old"] } }));
    await useWishlistStore.persist.rehydrate();
    useAuthStore.setState({ accessToken: "token" });
    onServer("old");
    await loadPage();
    expect(pushed()).toEqual(["old"]);
  });
});
