import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ApiError } from "@/lib/api";
import { cancelMyOrder, createReturnRequest } from "@/lib/orders-api";
import { createRetryableAction } from "@/lib/retryable-action";

/** Runs against the real API helpers; only the network is replaced. */
describe("customer order actions keep their idempotency key across retries", () => {
  const fetchMock = vi.fn();
  const sentKeys = () =>
    fetchMock.mock.calls.map(
      ([, init]) => (init as { headers: Record<string, string> }).headers["idempotency-key"],
    );
  const ok = (data: unknown) => Response.json({ success: true, data });
  const input = { items: [{ orderItemId: "i1", quantity: 1 }], reason: "Damaged" };

  beforeEach(() => {
    vi.stubEnv("NEXT_PUBLIC_API_BASE_URL", "http://localhost:3000/api/v1");
    fetchMock.mockReset();
    vi.stubGlobal("fetch", fetchMock);
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  });

  it("resends a return request with the same key after a dropped connection", async () => {
    const action = createRetryableAction();
    const submit = () => action.run(input, (key) => createReturnRequest("o1", input, "tok", key));
    fetchMock.mockRejectedValueOnce(new TypeError("Failed to fetch"));
    await expect(submit()).rejects.toBeInstanceOf(TypeError);
    fetchMock.mockResolvedValueOnce(ok({ id: "r1", status: "REQUESTED" }));
    await expect(submit()).resolves.toMatchObject({ id: "r1" });

    const [first, second] = sentKeys();
    expect(first).toBeTruthy();
    expect(second).toBe(first);
  });

  it("resends a cancellation with the same key after a 503", async () => {
    const action = createRetryableAction();
    const submit = () => action.run("o1", (key) => cancelMyOrder("o1", "tok", "Changed mind", key));
    fetchMock.mockResolvedValueOnce(
      Response.json({ success: false, error: { code: "INTERNAL_ERROR", message: "x" } }, { status: 503 }),
    );
    await expect(submit()).rejects.toBeInstanceOf(ApiError);
    fetchMock.mockResolvedValueOnce(ok({ message: "Cancelled" }));
    await submit();
    expect(new Set(sentKeys()).size).toBe(1);
  });

  it("uses a new key for a changed payload, after a final answer and after success", async () => {
    let n = 0;
    const action = createRetryableAction(() => `k${(n += 1)}`);
    const keys: string[] = [];
    const attempt = (payload: unknown, error?: unknown) =>
      action
        .run(payload, async (key) => {
          keys.push(key);
          if (error) throw error;
        })
        .catch(() => undefined);

    await attempt("a", new TypeError("offline"));
    await attempt("b", new ApiError("VALIDATION_ERROR", "no", 400));
    await attempt("b");
    await attempt("b");
    expect(keys).toEqual(["k1", "k2", "k3", "k4"]);
  });

  it("shares the key between two clicks on the same action", async () => {
    let n = 0;
    const action = createRetryableAction(() => `k${(n += 1)}`);
    const keys: string[] = [];
    const click = () =>
      action.run("a", async (key) => {
        keys.push(key);
        await Promise.resolve();
      });
    await Promise.all([click(), click()]);
    expect(keys).toEqual(["k1", "k1"]);
  });
});
