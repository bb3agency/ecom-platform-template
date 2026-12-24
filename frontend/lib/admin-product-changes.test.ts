import { describe, expect, it } from "vitest";

import { productChanges, productFormOf, variantChanges } from "./admin-product-changes";
import type { AdminProductDetail, AdminProductVariant } from "./admin-api";

const size: AdminProductVariant = {
  id: "v1",
  sku: "A",
  name: "Pack",
  price: 10000,
  compareAtPrice: 0,
  weight: 0,
  packageLengthCm: null,
  packageWidthCm: null,
  packageHeightCm: null,
  keepUpright: false,
  isActive: true,
};
const product: AdminProductDetail = {
  id: "p1",
  name: " Mango ",
  slug: "mango",
  description: "Sweet",
  tags: ["fruit", "summer"],
  isFeatured: false,
  isActive: true,
  metaDescription: "Short",
  attributes: { gstRate: 18, hsnCode: "0804", fssaiNumber: "100" } as AdminProductDetail["attributes"],
  category: { id: "c1", name: "Fruit", slug: "fruit" },
  images: [],
  variants: [size],
};
const loaded = productFormOf(product);
const changes = (edit: Partial<typeof loaded>) => productChanges(loaded, { ...loaded, ...edit });

describe("productChanges", () => {
  it("is empty when nothing changed, also for a rate or tags written differently", () => {
    expect(changes({})).toEqual({});
    expect(changes({ gstRate: "18.0", tagsText: "fruit,summer" })).toEqual({});
  });

  it("holds only the changed fields", () => {
    expect(changes({ name: "Guava", status: "Draft" })).toEqual({ name: "Guava", isActive: false });
  });

  it("sends a field that was emptied", () => {
    expect(changes({ shortDesc: "", tagsText: "" })).toEqual({ metaDescription: null, tags: [] });
  });

  it("sends only the attribute that changed, because the server keeps the others", () => {
    expect(changes({ gstRate: "5" })).toEqual({ attributes: { gstRate: 5 } });
    expect(changes({ hsnCode: "0901" })).toEqual({ attributes: { hsnCode: "0901" } });
  });

  it("sends an emptied attribute as null, which removes it", () => {
    expect(changes({ hsnCode: "" })).toEqual({ attributes: { hsnCode: null } });
    expect(changes({ gstRate: "" })).toEqual({ attributes: { gstRate: null } });
  });

  it("does not send the HSN code of the first size along when only the rate changes (A5-2)", () => {
    const old = { ...product, attributes: null, variants: [{ ...size, hsnCode: "0804" }] };
    const form = productFormOf(old);
    expect(form.hsnCode).toBe("0804");
    expect(productChanges(form, { ...form, gstRate: "18" })).toEqual({ attributes: { gstRate: 18 } });
  });
});

describe("variantChanges", () => {
  const same = { price: 10000, compareAtPrice: null, weight: null, packageLengthCm: null, keepUpright: false };
  it("is empty when nothing changed, an old stored 0 included", () => {
    expect(variantChanges(size, same)).toEqual({});
  });
  it("holds only what changed, an emptied number as null", () => {
    expect(variantChanges({ ...size, weight: 500 }, { ...same, price: 12000 })).toEqual({ price: 12000, weight: null });
  });
});
