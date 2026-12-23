import { useSyncExternalStore } from "react";

import "./mini-dom";

/**
 * The address bar, and what Next makes of it, for tests of lists whose filters are in the
 * address. Mock with
 * `vi.mock("next/navigation", async () => (await import("./test/address-bar")).navigation)`.
 *
 * As in Next 16: a clicked page is rendered with its own search params while window.location
 * still holds the address before it (`addressBar.render`), and a `replaceState` reaches
 * useSearchParams() a moment later, unless it repeats Next's own history state.
 */
const NEXT_STATE = { __NA: true };
const location = window.location as unknown as Record<"href" | "pathname" | "search" | "hash", string>;
const listeners = new Set<() => void>();
let rendered = "";
let writes: string[] = [];

function show(href: string) {
  const url = new URL(href, "http://localhost");
  Object.assign(location, { href: url.href, pathname: url.pathname, search: url.search, hash: url.hash });
}
function render(href: string) {
  rendered = new URL(href, "http://localhost").search;
  for (const listener of listeners) listener();
}

Object.assign(window, {
  history: {
    state: NEXT_STATE,
    replaceState: (state: { __NA?: boolean } | null, _unused: string, href: string) => {
      show(href);
      writes.push(href);
      if (!state?.__NA) void Promise.resolve().then(() => Promise.resolve()).then(() => render(href));
    },
  },
});

export const addressBar = {
  /** A page load, or a link, Back or Forward that has arrived: the page and the bar agree. */
  open(href: string) {
    show(href);
    render(href);
    writes = [];
  },
  /** Next renders `href`; the bar still shows the address before it. */
  render,
  /** The bar already shows `href` (Back, a clicked link), and the page before it is still on screen. */
  leaveFor(href: string) {
    show(href);
    writes = [];
  },
  get href() {
    return `${location.pathname}${location.search}`;
  },
  /** Every replaceState since `open`. */
  get writes() {
    return writes;
  },
};

export const navigation = {
  useRouter: () => ({ push: () => undefined, replace: () => undefined, refresh: () => undefined }),
  usePathname: () => location.pathname,
  useSearchParams: () =>
    new URLSearchParams(
      useSyncExternalStore(
        (listener) => {
          listeners.add(listener);
          return () => listeners.delete(listener);
        },
        () => rendered,
      ),
    ),
};
