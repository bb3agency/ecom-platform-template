import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { ApiError, apiClient } from "@/lib/api";
import { isRetryableCheckoutError } from "@/lib/checkout-submit";
import { getApiErrorMessage, getErrorMessage } from "@/lib/error-messages";

/** The connection is lost while the body arrives. */
const cutBody = () =>
  new ReadableStream({
    start(controller) {
      controller.enqueue(new TextEncoder().encode('{"success":true,"data":{"id":"o'));
      controller.error(new TypeError("terminated"));
    },
  });
const answers = (body: BodyInit | null, status: number) =>
  vi.stubGlobal("fetch", vi.fn(async () => new Response(body, { status })));
const order = () => apiClient("/orders", { method: "POST", body: "{}" });
const failure = () => order().then(() => null, (error: unknown) => error);

beforeEach(() => vi.stubEnv("NEXT_PUBLIC_API_BASE_URL", "http://localhost:3000/api/v1"));
afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe("a success answer that breaks off (P6-9)", () => {
  it.each([
    ["the connection drops in the body", cutBody],
    ["the body ends too early", () => '{"success":true,"da'],
    ["the body is empty", () => null],
  ])("is a lost answer, to be repeated with the same key: %s", async (_name, body) => {
    answers(body(), 201);
    const error = await failure();
    expect(isRetryableCheckoutError(error)).toBe(true);
    expect(getApiErrorMessage(error)).toBe(getErrorMessage("NETWORK_ERROR"));
  });

  it("is not confused with a 204, which has no body by design", async () => {
    answers(null, 204);
    await expect(order()).resolves.toEqual({});
  });

  it("leaves a refusal without a readable body with its status", async () => {
    answers("<html>Bad gateway</html>", 502);
    const error = await failure();
    expect(error).toBeInstanceOf(ApiError);
    expect(error).toMatchObject({ status: 502 });
  });

  describe("an answer that stops arriving after its headers (C7-5)", () => {
    /** As fetch does it: giving the request up ends the body as well. */
    const slow = (status: number, pieces: string[], everyMs: number, ends: boolean) =>
      vi.stubGlobal("fetch", vi.fn(async (_url: string, { signal }: RequestInit) => {
        const body = new ReadableStream({
          start(controller) {
            signal!.addEventListener("abort", () => controller.error(new DOMException("aborted", "AbortError")));
            pieces.forEach((piece, i) =>
              setTimeout(() => {
                if (signal!.aborted) return;
                controller.enqueue(new TextEncoder().encode(piece));
                if (ends && i === pieces.length - 1) controller.close();
              }, i * everyMs),
            );
          },
        });
        return new Response(body, { status });
      }));
    const outcome = (path: string) => {
      const seen: { value: unknown } = { value: "pending" };
      apiClient(path).then((value) => { seen.value = value; }, (error: unknown) => { seen.value = error; });
      return seen;
    };
    beforeEach(() => vi.useFakeTimers());
    afterEach(() => vi.useRealTimers());

    it.each([["/orders", 30_000], ["/auth/refresh", 12_000]])("is given up like one that never came: %s", async (path, limit) => {
      slow(200, ['{"success":true,"da'], 0, false);
      const seen = outcome(path);
      await vi.advanceTimersByTimeAsync(limit - 100);
      expect(seen.value).toBe("pending");
      await vi.advanceTimersByTimeAsync(200);
      expect(seen.value).toMatchObject({ code: "REQUEST_TIMEOUT", status: 408 });
      expect(isRetryableCheckoutError(seen.value)).toBe(true);
    });

    it("keeps the status of a refusal", async () => {
      slow(502, ["<html>"], 0, false);
      const seen = outcome("/orders");
      await vi.advanceTimersByTimeAsync(31_000);
      expect(seen.value).toMatchObject({ status: 502 });
    });

    it("lets a large answer take as long as it needs while it keeps arriving", async () => {
      slow(200, ['{"success":true,', '"data":{"name":"', "Hon", "ey", '"}}'], 20_000, true);
      const seen = outcome("/orders");
      await vi.advanceTimersByTimeAsync(81_000);
      expect(seen.value).toEqual({ name: "Honey" });
      expect(vi.getTimerCount()).toBe(0);
    });

    it("reads a letter that is split over two pieces", async () => {
      const bytes = new TextEncoder().encode('{"name":"शहद"}');
      vi.stubGlobal("fetch", vi.fn(async () => new Response(new ReadableStream({
        start(controller) {
          for (const byte of bytes) controller.enqueue(new Uint8Array([byte]));
          controller.close();
        },
      }))));
      await expect(apiClient("/products")).resolves.toEqual({ name: "शहद" });
    });
  });

  it("does not turn a request the page gave up into a lost one", async () => {
    const page = new AbortController();
    vi.stubGlobal("fetch", vi.fn(async () => {
      page.abort();
      return new Response("{", { status: 200 });
    }));
    const error = await apiClient("/orders", { signal: page.signal }).then(() => null, (err: unknown) => err);
    expect(error).not.toBeInstanceOf(TypeError);
  });
});
