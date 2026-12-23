import { act } from "react";
import { beforeEach, expect, it, vi } from "vitest";

import { mount, settle } from "./test/mini-dom";
import { AdminProductImportPanel } from "@/components/admin/AdminProductImportPanel";

const { api } = vi.hoisted(() => ({ api: vi.fn() }));
vi.mock("@/hooks/use-authenticated-api", () => ({ useAuthenticatedApi: () => api }));
vi.mock("@/contexts/admin-auth-context", () => ({
  useAdminAuth: () => ({ adminUser: { role: "ADMIN", permissions: ["products:write"] } }),
}));

type Page = Awaited<ReturnType<typeof mount>>;

/** Like a browser: a file that changed on disk after it was chosen can no longer be read. */
class DiskFile extends File {
  gone = false;
  override async arrayBuffer() {
    if (this.gone) throw new DOMException("changed", "NotReadableError");
    return super.arrayBuffer();
  }
}

async function choose(page: Page, file: File) {
  const input = page.field("Click to select a CSV file");
  const target = { files: [file], value: "C:\\fakepath\\products.csv" };
  await act(async () => (input.props.onChange as (event: unknown) => void)({ target }));
  await new Promise((resolve) => setTimeout(resolve, 20));
  await settle();
  return target;
}

beforeEach(() => {
  api.mockReset();
});

it("sends the file as it was when chosen, and lets the same file be chosen again (B5-9)", async () => {
  const sent: string[] = [];
  api.mockImplementation(async (_url: string, init: { body: FormData }) => {
    const file = init.body.get("csvFile") as DiskFile;
    if (file.gone) throw new TypeError("Failed to fetch");
    sent.push(`${file.name}:${await file.text()}`);
    return { createdCount: 1, updatedCount: 0, failedCount: 0, errors: [] };
  });
  const page = await mount(AdminProductImportPanel, {});
  const file = new DiskFile(["name,slug\nold,old"], "products.csv", { type: "text/csv" });
  const target = await choose(page, file);
  // The browser reports a second choice of the same name only when the box was emptied.
  expect(target.value).toBe("");
  file.gone = true;
  await page.click("Import CSV");
  await settle();
  expect(sent).toEqual(["products.csv:name,slug\nold,old"]);
  expect(page.text()).toContain("Created 1");
});

it("says that a changed file has to be chosen again when the import is refused (B5-9)", async () => {
  api.mockRejectedValue(new Error("refused"));
  const page = await mount(AdminProductImportPanel, {});
  await choose(page, new File(["bad"], "products.csv", { type: "text/csv" }));
  await page.click("Import CSV");
  expect(page.text()).toContain("If you have changed the file, choose it again.");
});

it("says when the chosen file cannot be read (B5-9)", async () => {
  const page = await mount(AdminProductImportPanel, {});
  const file = new DiskFile(["x"], "products.csv");
  file.gone = true;
  await choose(page, file);
  expect(page.text()).toContain("This file could not be read. Choose it again.");
  expect(page.button("Import CSV").props.disabled).toBe(true);
});
