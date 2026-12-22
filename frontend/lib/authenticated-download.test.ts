import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ApiError } from "@/lib/api";
import { createFileDownloader } from "@/lib/authenticated-download";
import { downloadCustomerInvoicePdf } from "@/lib/orders-api";
import { registerStorefrontAuth } from "@/lib/storefront-api-client";

/** The real download and refresh code runs; only the network and the save dialog are faked. */
describe("file downloads with an expired access token", () => {
  const fetchMock = vi.fn();
  const click = vi.fn();
  const onAuthFailure = vi.fn();
  let token: string | null;
  const deps = {
    getAccessToken: () => token,
    setAccessToken: (next: string) => {
      token = next;
    },
    onAuthFailure,
  };
  const expired = () =>
    Response.json({ success: false, error: { code: "TOKEN_EXPIRED", message: "x" } }, { status: 401 });
  const refreshed = () =>
    Response.json({ success: true, data: { accessToken: "fresh", user: { id: "u1", permissions: [] } } });
  const pdf = () =>
    new Response("%PDF", { headers: { "content-disposition": 'attachment; filename="INV-1.pdf"' } });
  const sentTokens = (path: string) =>
    fetchMock.mock.calls
      .filter(([url]) => String(url).includes(path))
      .map(([, init]) => (init as { headers: Record<string, string> }).headers.Authorization);

  beforeEach(() => {
    vi.stubEnv("NEXT_PUBLIC_API_BASE_URL", "http://localhost:3000/api/v1");
    fetchMock.mockReset();
    click.mockReset();
    onAuthFailure.mockReset();
    token = "stale";
    vi.stubGlobal("fetch", fetchMock);
    vi.stubGlobal("document", { createElement: () => ({ click }) });
    vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:x");
    vi.spyOn(URL, "revokeObjectURL").mockReturnValue(undefined);
    registerStorefrontAuth(deps);
  });
  afterEach(() => {
    registerStorefrontAuth(null);
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("refreshes once and saves the customer's invoice", async () => {
    fetchMock
      .mockResolvedValueOnce(expired())
      .mockResolvedValueOnce(refreshed())
      .mockResolvedValueOnce(pdf());
    await downloadCustomerInvoicePdf("o1", "stale", "fallback.pdf");
    expect(sentTokens("/invoice.pdf")).toEqual(["Bearer stale", "Bearer fresh"]);
    expect(click).toHaveBeenCalledTimes(1);
    expect(token).toBe("fresh");
  });

  it("signs out when the session is really over", async () => {
    fetchMock.mockImplementation(async () => expired());
    await expect(createFileDownloader(deps).fetch("/admin/orders/export", "Export failed.")).rejects.toBeInstanceOf(
      ApiError,
    );
    expect(onAuthFailure).toHaveBeenCalledTimes(1);
  });

  it("reports other failures without refreshing", async () => {
    fetchMock.mockResolvedValueOnce(
      Response.json({ success: false, error: { code: "FORBIDDEN", message: "x" } }, { status: 403 }),
    );
    await expect(createFileDownloader(deps).fetch("/admin/orders/export", "Export failed.")).rejects.toMatchObject({
      code: "FORBIDDEN",
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(onAuthFailure).not.toHaveBeenCalled();
  });
});
