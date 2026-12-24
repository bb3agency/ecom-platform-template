import { describe, expect, it, vi } from "vitest";

const { client } = vi.hoisted(() => ({ client: vi.fn() }));
vi.mock("@/lib/storefront-api-client", () => ({ storefrontApiClient: client }));

import { getMyAddresses, getMyOrders, getMyOrdersPage } from "@/lib/users-api";

const meta = { page: 2, limit: 20, total: 25, totalPages: 2 };

describe("order history", () => {
  it("asks for the page and returns the real total", async () => {
    client.mockResolvedValue({ items: [{ id: "o21" }], meta });
    await expect(getMyOrdersPage("token", 2)).resolves.toEqual({
      orders: [{ id: "o21" }],
      total: 25,
      totalPages: 2,
    });
    expect(client).toHaveBeenCalledWith(
      "/users/me/orders?page=2&limit=20",
      expect.objectContaining({ accessToken: "token" }),
    );
  });

  it("counts what it received when the response has no paging details", async () => {
    client.mockResolvedValue([{ id: "o1" }, { id: "o2" }]);
    await expect(getMyOrdersPage("token", 1)).resolves.toMatchObject({ total: 2, totalPages: 1 });
  });

  it("getMyOrders still returns the first page as a plain list for existing themes", async () => {
    client.mockResolvedValue({ items: [{ id: "o1" }], meta });
    await expect(getMyOrders("token")).resolves.toEqual([{ id: "o1" }]);
  });
});

describe("saved addresses", () => {
  it("asks for as many as the server gives at once (K6-6)", async () => {
    client.mockResolvedValue({ items: [{ id: "a1" }], meta });
    await expect(getMyAddresses("token")).resolves.toEqual([{ id: "a1" }]);
    expect(client).toHaveBeenLastCalledWith("/users/me/addresses?limit=100", expect.objectContaining({ accessToken: "token" }));
  });
});
