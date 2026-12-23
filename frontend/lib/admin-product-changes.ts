import { changedFields } from "@/lib/admin-changed-fields";
import {
  gstRateToPercent,
  resolveAdminProductHsnCode,
  type AdminProductDetail,
  type AdminProductVariant,
} from "@/lib/admin-api";
import type { VariantNumbers } from "@/lib/admin-variant-form";

/** The product fields of the editor, as they stand in its inputs. */
export interface ProductForm {
  name: string;
  slug: string;
  description: string;
  shortDesc: string;
  categoryId: string;
  tagsText: string;
  isFeatured: boolean;
  isLocalDeliveryOnly: boolean;
  status: string;
  gstRate: string;
  hsnCode: string;
}

/** What the editor shows for a product the server returned. */
export function productFormOf(product: AdminProductDetail): ProductForm {
  return {
    name: product.name,
    slug: product.slug,
    description: product.description,
    shortDesc: product.metaDescription ?? "",
    categoryId: product.category.id,
    tagsText: product.tags.join(", "),
    isFeatured: product.isFeatured,
    isLocalDeliveryOnly: product.isLocalDeliveryOnly === true,
    status: product.isActive ? "Active" : "Draft",
    gstRate: String(gstRateToPercent(product.attributes?.gstRate ?? 5)),
    hsnCode: resolveAdminProductHsnCode(product),
  };
}

export function parseTags(tagsText: string): string[] {
  return tagsText
    .split(",")
    .map((tag) => tag.trim())
    .filter(Boolean);
}

function productFieldsOf(form: ProductForm) {
  return {
    name: form.name.trim(),
    slug: form.slug.trim(),
    description: form.description.trim(),
    categoryId: form.categoryId,
    tags: parseTags(form.tagsText),
    isFeatured: form.isFeatured,
    isLocalDeliveryOnly: form.isLocalDeliveryOnly,
    isActive: form.status === "Active",
    metaDescription: form.shortDesc.trim() || null,
  };
}

/**
 * The PATCH body for a product: only what differs from `loaded`, the form as it was filled from
 * the server, so a value another admin saved meanwhile is not written back. Empty when nothing
 * changed.
 *
 * The server merges `attributes`: a sent key replaces the stored one, null removes it, and a key
 * that is not sent stays, on the product and on its sizes. So the GST rate and the HSN code are
 * sent only when they changed here.
 */
export function productChanges(loaded: ProductForm, form: ProductForm): Record<string, unknown> {
  const changes: Record<string, unknown> = changedFields(productFieldsOf(loaded), productFieldsOf(form));

  const rate = form.gstRate.trim();
  const rateChanged = rate === "" || loaded.gstRate === "" ? rate !== loaded.gstRate : Number(rate) !== Number(loaded.gstRate);
  const hsnCode = form.hsnCode.trim();
  const hsnChanged = hsnCode !== loaded.hsnCode;
  if (!rateChanged && !hsnChanged) return changes;

  const attributes: Record<string, unknown> = {};
  if (rateChanged) attributes.gstRate = rate ? Math.min(100, Math.max(0, Number(rate))) : null;
  if (hsnChanged) attributes.hsnCode = hsnCode || null;
  return { ...changes, attributes };
}

export interface VariantFields extends VariantNumbers {
  sku: string;
  name: string;
  keepUpright: boolean;
  isActive: boolean;
}

/** The PATCH body for a size: only what differs from the size the inputs were filled from. */
export function variantChanges(
  loaded: AdminProductVariant,
  form: Partial<VariantFields>,
): Partial<VariantFields> {
  const saved: VariantFields = {
    sku: loaded.sku.trim(),
    name: loaded.name.trim(),
    price: loaded.price,
    // 0 is how older saves stored "not set"; the inputs show it as blank.
    compareAtPrice: loaded.compareAtPrice || null,
    weight: loaded.weight || null,
    packageLengthCm: loaded.packageLengthCm || null,
    packageWidthCm: loaded.packageWidthCm || null,
    packageHeightCm: loaded.packageHeightCm || null,
    keepUpright: loaded.keepUpright === true,
    isActive: loaded.isActive,
  };
  return changedFields<Partial<VariantFields>>(saved, form);
}
