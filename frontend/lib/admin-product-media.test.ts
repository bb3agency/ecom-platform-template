import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { uploadAdminCategoryImage, uploadAdminProductImages } from "@/lib/admin-product-media";
import { apiClient } from "@/lib/api";
import { getApiErrorMessage } from "@/lib/error-messages";
import { uploadGalleryImage } from "@/lib/gallery-api";

/**
 * Upload helpers must throw ApiError, otherwise the crafted explanation from the API is lost
 * (plain exceptions show generic copy only).
 */
describe("image upload errors", () => {
  const file = new File(["x"], "x.png", { type: "image/png" });

  beforeEach(() => {
    vi.stubEnv("NEXT_PUBLIC_API_BASE_URL", "http://localhost:3000/api/v1");
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        Response.json(
          { success: false, error: { code: "VALIDATION_ERROR", message: "Only JPEG, PNG or WebP images are allowed" } },
          { status: 400 },
        ),
      ),
    );
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  });

  it.each([
    ["product", () => uploadAdminProductImages(apiClient, "p1", [file], { altText: "a", sortOrder: 0 })],
    ["category", () => uploadAdminCategoryImage(apiClient, "c1", file)],
    ["gallery", () => uploadGalleryImage(apiClient, file)],
  ])("keeps the API's explanation for a %s image", async (_label, upload) => {
    const error = await upload().then(
      () => null,
      (err: unknown) => err,
    );
    expect(error).toMatchObject({ code: "VALIDATION_ERROR", status: 400 });
    expect(getApiErrorMessage(error)).toBe("Only JPEG, PNG or WebP images are allowed");
  });

  it("tells the admin to pick a file", async () => {
    await expect(uploadAdminProductImages(apiClient, "p1", [], { altText: "a", sortOrder: 0 })).rejects.toMatchObject({
      code: "VALIDATION_ERROR",
      message: "Select at least one image file.",
    });
  });
});
