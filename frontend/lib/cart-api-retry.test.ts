import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/** Real cart helpers and API client; only the network is replaced. */
describe("cart actions retried after a lost response", () => {
  const fetchMock = vi.fn();
  const item = { variantId: "3f0c2c1e-8f5b-4c55-9c5e-3f3a8f5b7a10", quantity: 1 };
  const cart = () => Response.json({ success: true, data: { id: "c1", items: [] } });
  const keysFor = (path: string) =>
    fetchMock.mock.calls
      .filter(([url, init]) => String(url).endsWith(path) && (init as RequestInit).method === "POST")
      .map(([, init]) => (init as { headers: Record<string, string> }).headers["idempotency-key"]);

  let api: typeof import("@/lib/cart-api");

  beforeEach(async () => {
    vi.stubEnv("NEXT_PUBLIC_API_BASE_URL", "http://localhost:3000/api/v1");
    vi.stubGlobal("window", { location: { href: "http://localhost:3101/" } });
    fetchMock.mockReset();
    vi.stubGlobal("fetch", fetchMock);
    vi.resetModules(); // the retry memory is per page load
    api = await import("@/lib/cart-api");
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  });

  const lose = () => fetchMock.mockRejectedValueOnce(new TypeError("Failed to fetch"));
  const answer = () => fetchMock.mockResolvedValueOnce(cart());

  it("adds the item once: the retry carries the first key", async () => {
    lose();
    await expect(api.addCartItem(item, "tok")).rejects.toThrow();
    answer();
    await api.addCartItem(item, "tok");
    const [first, second] = keysFor("/cart/items");
    expect(first).toBeTruthy();
    expect(second).toBe(first);
  });

  it("does the same for a coupon", async () => {
    lose();
    await expect(api.applyCartCoupon("SAVE10", "tok")).rejects.toThrow();
    answer();
    await api.applyCartCoupon("SAVE10", "tok");
    expect(new Set(keysFor("/cart/coupon")).size).toBe(1);
  });

  it("treats a tap after seeing the real cart as one more item", async () => {
    lose();
    await expect(api.addCartItem(item, "tok")).rejects.toThrow();
    answer();
    await api.getCart("tok");
    answer();
    await api.addCartItem(item, "tok");
    expect(new Set(keysFor("/cart/items")).size).toBe(2);
  });

  it("adds again after a success", async () => {
    answer();
    await api.addCartItem(item, "tok");
    answer();
    await api.addCartItem(item, "tok");
    expect(new Set(keysFor("/cart/items")).size).toBe(2);
  });

  it("replays for a guest only once their cart cookie has arrived", async () => {
    lose();
    await expect(api.addCartItem(item, null)).rejects.toThrow();
    answer();
    await api.addCartItem(item, null);
    expect(new Set(keysFor("/cart/items")).size).toBe(2);

    fetchMock.mockClear();
    lose();
    await expect(api.addCartItem(item, null)).rejects.toThrow();
    answer();
    await api.addCartItem(item, null);
    expect(new Set(keysFor("/cart/items")).size).toBe(1);
  });
});
