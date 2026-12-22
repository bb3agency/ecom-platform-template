import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ApiError } from "@/lib/api";
import {
  confirmWithRetry,
  resolveSubmitAttemptKeys,
  settleSubmitAttemptKeys,
} from "@/lib/checkout-submit";
import { cancelMyOrder, createReturnRequest, retryPayment } from "@/lib/orders-api";
import { createRetryableAction } from "@/lib/retryable-action";

const conflict = (hintKey?: string) =>
  new ApiError("CONFLICT", "x", 409, hintKey ? { hintKey, retryable: false } : undefined);
const inProgress = () => conflict("request_in_progress");
const refused = () => conflict("state_conflict");
/** A backend from before the marker labels every CONFLICT the same way. */
const oldBackendConflict = () => conflict("request_failed");
const offline = () => new TypeError("Failed to fetch");

const failures: Array<[string, () => unknown]> = [
  ["network error", offline],
  ["client timeout", () => new ApiError("REQUEST_TIMEOUT", "x", 408)],
  ["500", () => new ApiError("INTERNAL_ERROR", "x", 500)],
  ["502", () => new ApiError("UNKNOWN_ERROR", "x", 502)],
  ["503", () => new ApiError("SERVICE_UNAVAILABLE", "x", 503)],
  ["504", () => new ApiError("UNKNOWN_ERROR", "x", 504)],
  ["request still running", inProgress],
  ["unmarked conflict from an older backend", oldBackendConflict],
  ["conflict without details", () => conflict()],
];

/** The keys sent when an action fails with each error in turn and is pressed once more. */
async function keysThrough(...errors: unknown[]): Promise<string[]> {
  let n = 0;
  const action = createRetryableAction(() => `k${(n += 1)}`);
  const keys: string[] = [];
  for (const error of [...errors, null]) {
    await action
      .run("same payload", async (key) => {
        keys.push(key);
        if (error) throw error;
      })
      .catch(() => undefined);
  }
  return keys;
}

/** Same, for the order and prepare-checkout keys of the checkout form. */
function checkoutKeysThrough(...errors: unknown[]): string[] {
  let n = 0;
  const createKey = () => `k${(n += 1)}`;
  let attempt = resolveSubmitAttemptKeys(null, "fp", createKey);
  const keys = [attempt.orderKey];
  for (const error of errors) {
    attempt = resolveSubmitAttemptKeys(settleSubmitAttemptKeys(attempt, error), "fp", createKey);
    keys.push(attempt.orderKey);
  }
  return keys;
}

describe("which failures keep the idempotency key", () => {
  it.each(failures)("%s: same key", async (_name, error) => {
    expect(new Set(await keysThrough(error())).size).toBe(1);
    expect(new Set(checkoutKeysThrough(error())).size).toBe(1);
  });

  it("a refusal gets a new key, so trying again really tries again", async () => {
    expect(await keysThrough(refused())).toEqual(["k1", "k2"]);
    expect(new Set(checkoutKeysThrough(refused())).size).toBe(2);
    // A conflict with its own hint is a refusal too.
    expect(await keysThrough(conflict("duplicate_thing"))).toEqual(["k1", "k2"]);
  });

  it("a rate limit or an ended session after an unknown outcome does not release the key", async () => {
    // The first request may have gone through; 429 and 401 are answered before it is looked up.
    for (const status of [429, 401]) {
      const blocked = () => new ApiError("X", "x", status);
      expect(new Set(await keysThrough(offline(), blocked(), blocked())).size).toBe(1);
      expect(new Set(checkoutKeysThrough(offline(), blocked(), blocked())).size).toBe(1);
      expect(await keysThrough(blocked())).toEqual(["k1", "k2"]);
    }
  });

  it("a real answer after an unknown outcome releases the key", async () => {
    expect(await keysThrough(offline(), refused())).toEqual(["k1", "k1", "k2"]);
    expect(await keysThrough(offline(), refused(), new ApiError("X", "x", 429))).toEqual([
      "k1",
      "k1",
      "k2",
      "k3",
    ]);
  });
});

describe("confirming a captured payment", () => {
  const retry = { delaysMs: [1, 1], sleep: async () => undefined };

  it("waits for a confirmation that is still running, and does not repeat a refusal", async () => {
    const running = vi.fn().mockRejectedValueOnce(inProgress()).mockResolvedValue("order");
    await expect(confirmWithRetry(running, retry)).resolves.toBe("order");
    const no = vi.fn().mockRejectedValue(refused());
    await expect(confirmWithRetry(no, retry)).rejects.toBeInstanceOf(ApiError);
    expect(no).toHaveBeenCalledTimes(1);
  });
});

/** Every storefront call that goes through a retryable action, down to the header on the wire. */
describe("storefront calls against backend answers", () => {
  const fetchMock = vi.fn();
  const answer = (status: number, body: unknown) => Response.json(body, { status });
  const backendConflict = (hintKey: string) =>
    answer(409, {
      success: false,
      error: { code: "CONFLICT", message: "x", statusCode: 409, details: { hintKey, retryable: false, remediation: "x" } },
    });
  const input = { items: [{ orderItemId: "i1", quantity: 1 }], reason: "Damaged" };
  const calls: Array<[string, (key: string) => Promise<unknown>]> = [
    ["cancel order", (key) => cancelMyOrder("o1", "tok", "why", key)],
    ["return request", (key) => createReturnRequest("o1", input, "tok", key)],
    ["payment retry", (key) => retryPayment("o1", "tok", key)],
  ];

  beforeEach(() => {
    vi.stubEnv("NEXT_PUBLIC_API_BASE_URL", "http://localhost:3000/api/v1");
    fetchMock.mockReset();
    vi.stubGlobal("fetch", fetchMock);
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  });

  it.each(calls)("%s: same key while running, new key after a refusal", async (_name, call) => {
    const action = createRetryableAction();
    for (const hint of ["request_in_progress", "state_conflict", "state_conflict"]) {
      fetchMock.mockResolvedValueOnce(backendConflict(hint));
      await expect(action.run("same", call)).rejects.toBeInstanceOf(ApiError);
    }
    const [first, second, third] = fetchMock.mock.calls.map(
      ([, init]) => (init as { headers: Record<string, string> }).headers["idempotency-key"],
    );
    expect(first).toBeTruthy();
    expect(second).toBe(first);
    expect(third).not.toBe(second);
  });
});
