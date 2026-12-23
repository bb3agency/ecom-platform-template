import { act } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { mount, settle } from "./test/mini-dom";
import "./test/browser-storage";
import type { ApiClientOptions } from "@/lib/api";

const { request } = vi.hoisted(() => ({ request: vi.fn() }));
vi.mock("@/lib/storefront-api-client", async (original) => ({
  ...(await original<typeof import("@/lib/storefront-api-client")>()),
  storefrontApiClient: request,
}));
vi.mock("@/components/providers/StoreConfigProvider", () => ({
  useStoreConfig: () => ({ wishlistEnabled: true }),
}));

import { useWishlistSync } from "@/hooks/use-wishlist-sync";
import { addToWishlist, removeFromWishlist } from "@/lib/wishlist-api";
import { useAuthStore } from "@/stores/auth";
import { useWishlistStore } from "@/stores/wishlist";

const Sync = () => {
  useWishlistSync();
  return null;
};
const items = () => [...useWishlistStore.getState().items];
/** A renewed sign-in: the list is read again. */
const renew = async (accessToken: string) => {
  await act(async () => useAuthStore.setState({ accessToken }));
  await settle();
};

describe("a heart clicked while the sign-in is renewed (P6-5)", () => {
  const onServer = new Set<string>();
  const waiting: Array<() => void> = [];
  let unmount: () => Promise<void>;
  const later = <T>(read: () => T) => new Promise<T>((resolve) => waiting.push(() => resolve(read())));
  const next = async () => {
    waiting.shift()!();
    await settle();
  };

  beforeEach(async () => {
    onServer.clear();
    waiting.length = 0;
    request.mockReset().mockImplementation((path: string, init: ApiClientOptions) => {
      if (init.method === "GET") {
        const list = [...onServer].map((id) => ({ id, product: { id } }));
        return later(() => ({ items: list }));
      }
      return later(() => {
        if (init.method === "POST") onServer.add(JSON.parse(String(init.body)).productId);
        else onServer.delete(path.split("/").at(-1)!);
        return {};
      });
    });
    useWishlistStore.getState().clear();
    useAuthStore.setState({ accessToken: "old" });
    unmount = (await mount(Sync, {})).unmount;
    await next(); // The list read on page load.
  });
  afterEach(async () => {
    await unmount();
    useAuthStore.setState({ accessToken: null });
  });

  it.each([
    ["is answered before the save", [1, 0]],
    ["is answered after the save", [0, 1]],
  ])("stays on when the list read beside it %s", async (_name, order) => {
    useWishlistStore.getState().toggleItem("rice", true);
    const saved = addToWishlist("rice", "old");
    await renew("new");
    const [save, read] = waiting.splice(0);
    for (const i of order) {
      [save, read][i]!();
      await settle();
    }
    await saved;
    expect(items()).toEqual(["rice"]);
    await next(); // The dropped list is read again.
    expect(items()).toEqual(["rice"]);

    onServer.add("oil"); // On another device. With nothing on its way, the server's list counts.
    await renew("newer");
    await next();
    expect(items()).toEqual(["rice", "oil"]);
  });

  it("stays off when it was taken away", async () => {
    onServer.add("rice");
    useWishlistStore.getState().toggleItem("rice", false);
    const saved = removeFromWishlist("rice", "old");
    await renew("new");
    const [save, read] = waiting.splice(0);
    read!();
    await settle();
    save!();
    await saved;
    expect(items()).toEqual([]);
  });

  it.each([
    ["after the save", [0, 1]],
    ["before the save", [1, 0]],
  ])("shows the account's other hearts too when the first list was answered %s (C7-4)", async (_name, order) => {
    onServer.add("oil");
    useWishlistStore.getState().toggleItem("rice", true);
    const saved = addToWishlist("rice", "old");
    await renew("new");
    const [save, read] = waiting.splice(0);
    for (const i of order) {
      [save, read][i]!();
      await settle();
    }
    await saved;
    await settle();
    expect(waiting).toHaveLength(1);
    await next();
    expect(items()).toEqual(["oil", "rice"]);
    expect(waiting).toEqual([]);
  });

  it("reads the list no more than three times, and not at all after the page was left (C7-4)", async () => {
    await renew("new");
    for (let read = 1; read <= 3; read += 1) {
      expect(waiting).toHaveLength(1);
      const saved = addToWishlist(`p${read}`, "new");
      waiting.pop()!();
      await saved;
      await next();
    }
    expect(waiting).toEqual([]);

    await renew("newer");
    void addToWishlist("p4", "newer");
    await unmount();
    await next();
    await next();
    expect(waiting).toEqual([]);
  });
});
