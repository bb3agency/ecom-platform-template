import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createOpsInviteClient, requestOpsOtpChallenge, updateMerchantAdminPermissionsClient } from "@/lib/ops-client-api";

const fetchMock = vi.fn();

function lastRequest(): { url: string; body: unknown } {
  const [url, init] = fetchMock.mock.calls.at(-1) as [string, RequestInit];
  return { url: String(url), body: JSON.parse(String(init.body)) };
}

beforeEach(() => {
  vi.stubEnv("NEXT_PUBLIC_API_BASE_URL", "http://localhost:3000/api/v1");
  fetchMock.mockImplementation(async () => new Response(JSON.stringify({ success: true, data: {} }), {
    status: 200,
    headers: { "Content-Type": "application/json" },
  }));
  vi.stubGlobal("fetch", fetchMock);
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  fetchMock.mockReset();
});

describe("ops client requests", () => {
  it("names the record a code is for", async () => {
    await requestOpsOtpChallenge("user-deactivate", "ops-user-1");
    expect(lastRequest().body).toEqual({ action: "user-deactivate", targetId: "ops-user-1" });
  });

  it("omits targetId for actions without one, so an older API accepts the request", async () => {
    await requestOpsOtpChallenge("system-restart");
    expect(lastRequest().body).toEqual({ action: "system-restart" });
  });

  it("invites an operator with view and change access, as the invite form says", async () => {
    await createOpsInviteClient({
      email: "operator@example.com",
      name: "Asha Rao",
      setupBaseUrl: "https://shop.example.com",
      ipAllowlist: [],
    });
    expect(lastRequest().url).toContain("/ops/invites");
    expect(lastRequest().body).toMatchObject({ permissions: ["OPS_READ", "OPS_WRITE"] });
  });

  it("sends the full permission set with the reason and code", async () => {
    await updateMerchantAdminPermissionsClient({
      adminUserId: "admin-1",
      permissions: ["orders:read"],
      reason: "Moved to the packing team",
      challengeId: "challenge-1",
      otpCode: "123456",
    });
    const { url, body } = lastRequest();
    expect(url).toContain("/ops/admin-users/admin-1/permissions");
    expect(body).toEqual({
      permissions: ["orders:read"],
      reason: "Moved to the packing team",
      challengeId: "challenge-1",
      otpCode: "123456",
    });
  });
});
