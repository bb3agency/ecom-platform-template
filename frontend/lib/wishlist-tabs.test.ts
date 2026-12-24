import { beforeEach, describe, expect, it, vi } from "vitest";

import { settle } from "./test/mini-dom";
import { browserStorage } from "./test/browser-storage";
import { STORAGE_PREFIX } from "@/lib/constants";

const storageListeners: Array<(event: { key: string | null }) => void> = [];

/** The store as one browser tab has it: its own memory, the storage shared. */
async function tab() {
  vi.resetModules();
  Object.assign(window, {
    addEventListener: (type: string, run: (event: { key: string | null }) => void) => {
      if (type === "storage") storageListeners.push(run);
    },
  });
  return (await import("@/stores/wishlist")).useWishlistStore;
}
const KEY = `${STORAGE_PREFIX}-wishlist`;
/** A browser tells every tab but the one that wrote; hearing its own write as well changes nothing. */
const tellTabs = async () => {
  for (const listener of storageListeners) listener({ key: KEY });
  await settle();
};

describe("hearts in two tabs, not signed in (P6-6)", () => {
  beforeEach(() => {
    browserStorage.removeItem(KEY);
    storageListeners.length = 0;
  });

  it("keeps what the other tab saved", async () => {
    const a = await tab();
    const b = await tab();
    a.getState().toggleItem("rice", true);
    await tellTabs();
    b.getState().toggleItem("oil", true);
    await tellTabs();
    for (const store of [a, b]) {
      expect([...store.getState().items]).toEqual(["rice", "oil"]);
      expect(store.getState().guestAdded).toEqual(["rice", "oil"]);
    }
    expect(JSON.parse(browserStorage.getItem(KEY)!)).toEqual({
      state: { items: ["rice", "oil"], guestAdded: ["rice", "oil"] },
    });
  });
});
