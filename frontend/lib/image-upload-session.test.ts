import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { uploadAdminCategoryImage, uploadAdminProductImages } from "@/lib/admin-product-media";
import { apiClient, type ApiClientOptions } from "@/lib/api";
import { createAuthenticatedApiClient } from "@/lib/authenticated-api";
import { fetchAdminGallery, updateGalleryImage, uploadGalleryImage } from "@/lib/gallery-api";

/** The real admin client, refresh and upload code run; only the network is faked. */
describe("image uploads on a page left open past the token's lifetime", () => {
  const fetchMock = vi.fn();
  const onAuthFailure = vi.fn();
  let token: string | null;
  const api = createAuthenticatedApiClient({
    getAccessToken: () => token,
    setAccessToken: (next) => {
      token = next;
    },
    onAuthFailure,
  });
  const file = new File(["x"], "x.png", { type: "image/png" });

  /** 401 for the stale token, as the API answers before it reads the upload or the key. */
  const server = (saved: unknown, uploadStatus = 200) =>
    fetchMock.mockImplementation(async (url: string, init: RequestInit) => {
      if (url.endsWith("/auth/refresh")) {
        return Response.json({ success: true, data: { accessToken: "fresh", user: { id: "u1", permissions: [] } } });
      }
      const sent = (init.headers as Record<string, string>).Authorization;
      if (sent !== "Bearer fresh") {
        return Response.json({ success: false, error: { code: "TOKEN_EXPIRED", message: "x" } }, { status: 401 });
      }
      return uploadStatus === 200
        ? Response.json({ success: true, data: saved })
        : Response.json({ success: false, error: { code: "INTERNAL_ERROR", message: "x" } }, { status: uploadStatus });
    });
  const requests = (path: string) =>
    fetchMock.mock.calls
      .filter(([url]) => String(url).endsWith(path))
      .map(([, init]) => init as RequestInit & { headers: Record<string, string> });

  beforeEach(() => {
    vi.stubEnv("NEXT_PUBLIC_API_BASE_URL", "http://localhost:3000/api/v1");
    fetchMock.mockReset();
    onAuthFailure.mockReset();
    token = "stale";
    vi.stubGlobal("fetch", fetchMock);
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  });

  const image = { id: "i1", imageUrl: "/i.png", url: "/i.png" };
  const uploads: Array<[string, string, () => Promise<unknown>, unknown]> = [
    [
      "product",
      "/admin/products/p1/images/upload",
      () => uploadAdminProductImages(api, "p1", [file], { altText: "a", sortOrder: 0 }),
      [image],
    ],
    ["category", "/admin/categories/c1/image/upload", () => uploadAdminCategoryImage(api, "c1", file), "/i.png"],
    ["gallery", "/admin/gallery", () => uploadGalleryImage(api, file, { altText: "a" }), image],
  ];

  it.each(uploads)("%s: refreshes once and sends the same upload again", async (_name, path, upload, expected) => {
    server(image);
    await expect(upload()).resolves.toEqual(expected);

    const sent = requests(path);
    expect(sent.map((init) => init.headers.Authorization)).toEqual(["Bearer stale", "Bearer fresh"]);
    // One key for both, so the backend can never store the image twice.
    expect(sent[0]!.headers["idempotency-key"]).toBeTruthy();
    expect(sent[1]!.headers["idempotency-key"]).toBe(sent[0]!.headers["idempotency-key"]);
    expect((sent[1]!.body as FormData).get("file")).toBeInstanceOf(File);
    // The browser must set the multipart boundary itself.
    expect(sent[1]!.headers["Content-Type"]).toBeUndefined();
    expect(token).toBe("fresh");
    expect(onAuthFailure).not.toHaveBeenCalled();
  });

  it.each(uploads)("%s: does not send the upload again after a server error", async (_name, path, upload) => {
    token = "fresh";
    server(null, 500);
    await expect(upload()).rejects.toMatchObject({ status: 500 });
    expect(requests(path)).toHaveLength(1);
  });

  it("gallery list and edits use the refreshed session too", async () => {
    server({ items: [image] });
    await expect(fetchAdminGallery(api)).resolves.toEqual([image]);
    token = "stale";
    server(image);
    await expect(updateGalleryImage(api, "i1", { isActive: false })).resolves.toEqual(image);
    expect(requests("/admin/gallery/i1").map((init) => init.headers.Authorization)).toEqual([
      "Bearer stale",
      "Bearer fresh",
    ]);
  });

  it("gives a slow upload five minutes, and other calls thirty seconds", async () => {
    vi.useFakeTimers();
    fetchMock.mockImplementation(
      (_url: string, init: RequestInit) =>
        new Promise((_resolve, reject) => {
          init.signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")));
        }),
    );
    const outcome = (options: ApiClientOptions) => {
      const seen = { code: "pending" };
      apiClient("/admin/gallery", options).catch((error: { code: string }) => {
        seen.code = error.code;
      });
      return seen;
    };
    const upload = outcome({ method: "POST", body: new FormData() });
    const json = outcome({ method: "POST", body: "{}" });
    await vi.advanceTimersByTimeAsync(31_000);
    expect([upload.code, json.code]).toEqual(["pending", "REQUEST_TIMEOUT"]);
    await vi.advanceTimersByTimeAsync(270_000);
    expect(upload.code).toBe("REQUEST_TIMEOUT");
  });
});
