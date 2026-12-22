"use client";

import Image from "next/image";
import Link from "next/link";
import { useRouter } from "next/navigation";
import {
  ChevronDown,
  Bold,
  Italic,
  Underline,
  Strikethrough,
  Link2,
  AlignLeft,
  List,
  ListOrdered,
  Quote,
  Image as ImageIcon,
  Maximize2,
  X,
  Plus,
  UploadCloud,
  Check,
  HelpCircle,
  GripVertical,
  Sparkles,
  Info,
  IndianRupee,
  Layers,
  Rocket,
  Eye,
  ClipboardList,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Skeleton } from "@/components/ui/skeleton";
import { AdminRowActionsMenu } from "@/components/admin/AdminRowActionsMenu";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useAdminAuth } from "@/contexts/admin-auth-context";
import { useAdminDelivery } from "@/contexts/admin-delivery-context";
import { isProductWeightRequired } from "@/lib/delivery-mode";
import { useAuthenticatedApi } from "@/hooks/use-authenticated-api";
import {
  buildAdminQuery,
  ensureArray,
  fetchAllPaginatedItems,
  type AdminCategoryListItem,
  type AdminCreateProductInput,
  type AdminProductDetail,
  type AdminProductImage,
  type AdminProductVariant,
  buildProductTaxAttributes,
  isValidProductHsnCode,
  resolveAdminProductHsnCode,
  type PaginatedResponse,
} from "@/lib/admin-api";
import { formatPaise } from "@/lib/admin-format";
import { parseStockInteger, summarizeVariantThresholds } from "@/lib/inventory-status";
import { getApiErrorMessage, isApiErrorWithCode } from "@/lib/error-messages";
import { toast } from "@/lib/toast";
import { cn } from "@/lib/utils";
import { createIdempotencyKey } from "@/lib/idempotency";
import { notifyAdminDataChanged } from "@/lib/admin-data-refresh";
import { useAdminDataRefreshEffect } from "@/hooks/use-admin-data-refresh-effect";
import { ADMIN_PERMISSIONS, hasAdminPermission } from "@/lib/permissions";
import { uploadAdminProductImages } from "@/lib/admin-product-media";
import { useAdminFormValidation } from "@/hooks/use-admin-form-validation";
import { formatAdminValidationSummary } from "@/lib/admin-form-validation";
import { fetchPublicStoreConfigClient } from "@/lib/storefront-settings";
import { STOREFRONT_URL } from "@/lib/constants";
import { AdminCopyLinkButton } from "@/components/admin/AdminCopyLinkButton";
import { AdminTableScroll } from "@/components/admin/AdminTableScroll";
import { useConfirm } from "@/components/ui/confirm-dialog";
import {
  buildPrimaryVariantPricePatch,
  mergePrimaryVariantPrices,
  parseRupeesToPaise,
  primaryVariantPricingFromApi,
} from "@/lib/admin-product-pricing";
import {
  assertClientProductImageFile,
  MAX_PRODUCT_IMAGES,
  PRODUCT_IMAGE_ACCEPT,
  resolveProductImageUrl,
} from "@/lib/media-url";

const inputClass =
  "h-9 w-full rounded-lg border border-input bg-card px-3 text-sm text-foreground transition-colors placeholder:text-muted-foreground focus:outline-none focus-visible:ring-2 focus-visible:ring-ring/40 disabled:cursor-not-allowed disabled:opacity-60";
const textareaClass =
  "min-h-[96px] w-full rounded-lg border border-input bg-card px-3 py-2 text-sm text-foreground transition-colors placeholder:text-muted-foreground focus:outline-none focus-visible:ring-2 focus-visible:ring-ring/40 disabled:cursor-not-allowed disabled:opacity-60";

function slugify(value: string): string {
  return value
    .toLowerCase()
    .trim()
    .replace(/[^\w\s-]/g, "")
    .replace(/\s+/g, "-")
    .replace(/-+/g, "-");
}

interface VariantDraft {
  sku: string;
  name: string;
  pricePaise: string;
  compareAtPricePaise: string;
  weightGrams: string;
  packageLengthCm: string;
  packageWidthCm: string;
  packageHeightCm: string;
  keepUpright: boolean;
  initialQuantity: string;
  isActive: boolean;
}

/**
 * Value-identity of a variant, covering exactly the fields the editor mirrors
 * into form inputs.
 *
 * Every `loadProduct()` rebuilds the variant objects, so their *reference*
 * changes on each refetch even when nothing about them changed. Anything that
 * re-seeds inputs off a variant must key on this signature instead of on object
 * identity — otherwise an unrelated refetch (triggered by saving a different
 * variant, or an image) wipes whatever the merchant is mid-way through typing.
 */
function variantFieldSignature(
  variant: AdminProductVariant | undefined,
): string {
  if (!variant) return "";
  return JSON.stringify([
    variant.id,
    variant.sku,
    variant.name,
    variant.price,
    variant.compareAtPrice,
    variant.weight,
    variant.packageLengthCm,
    variant.packageWidthCm,
    variant.packageHeightCm,
    variant.keepUpright === true,
    variant.isActive,
  ]);
}

interface ImageDraft {
  url: string;
  altText: string;
  sortOrder: string;
}

function normalizeProductDetail(
  detail: AdminProductDetail,
): AdminProductDetail {
  return {
    ...detail,
    tags: ensureArray(detail.tags),
    variants: ensureArray(detail.variants),
    images: ensureArray(detail.images),
  };
}

function emptyVariant(): VariantDraft {
  return {
    sku: "",
    name: "Default",
    pricePaise: "",
    compareAtPricePaise: "",
    weightGrams: "",
    packageLengthCm: "",
    packageWidthCm: "",
    packageHeightCm: "",
    keepUpright: false,
    initialQuantity: "",
    isActive: true,
  };
}

interface AdminProductEditorProps {
  productId?: string;
}

export function AdminProductEditor({ productId }: AdminProductEditorProps) {
  const isCreate = !productId;
  const router = useRouter();
  const api = useAuthenticatedApi();
  const { adminUser, accessToken } = useAdminAuth();
  // With delivery off, box sizes and delivery options are hidden. Their stored values stay in
  // state and are saved back unchanged, so nothing is lost if delivery is switched on again.
  const { deliveryEnabled } = useAdminDelivery();
  const weightRequired = isProductWeightRequired({ isCreate, deliveryEnabled });
  const canWrite = hasAdminPermission(
    adminUser,
    ADMIN_PERMISSIONS.productsWrite,
  );

  const [loading, setLoading] = useState(!isCreate);
  const [error, setError] = useState<string | null>(null);
  const [success, setSuccess] = useState<string | null>(null);
  const [uploadTick, setUploadTick] = useState(false);

  // Surface error/success as small left-anchored toast popups instead of large top-of-page banners.
  // The state is kept because it also drives inline field highlighting via useAdminFormValidation.
  useEffect(() => {
    if (error) toast.error(error);
  }, [error]);
  useEffect(() => {
    if (success) toast.success(success);
  }, [success]);
  const [saving, setSaving] = useState(false);
  const { confirm, confirmDialog } = useConfirm();
  const [gstInvoicingEnabled, setGstInvoicingEnabled] = useState(false);

  useEffect(() => {
    let cancelled = false;
    void fetchPublicStoreConfigClient().then((config) => {
      if (!cancelled) {
        setGstInvoicingEnabled(config.gstInvoicingEnabled);
      }
    });
    return () => {
      cancelled = true;
    };
  }, []);

  const [categories, setCategories] = useState<AdminCategoryListItem[]>([]);
  const [product, setProduct] = useState<AdminProductDetail | null>(null);

  const [name, setName] = useState("");
  const [slug, setSlug] = useState("");
  const [slugTouched, setSlugTouched] = useState(false);
  const [description, setDescription] = useState("");
  const [shortDesc, setShortDesc] = useState("");
  const [lowStockThreshold, setLowStockThreshold] = useState("10");
  // The threshold lives per-variant in the data model, but this form has one
  // product-level box. It is only written when the merchant actually edits it,
  // so an unrelated save never stamps one value over differing per-variant
  // thresholds. Real values come straight off `GET /admin/products/:id`, whose
  // variants now carry `inventory { quantity, lowStockThreshold } | null`.
  const [thresholdTouched, setThresholdTouched] = useState(false);
  const [editPrimaryPrice, setEditPrimaryPrice] = useState("");
  const [editPrimaryCompareAtPrice, setEditPrimaryCompareAtPrice] =
    useState("");
  const [editPrimaryWeight, setEditPrimaryWeight] = useState("");
  const [editPrimaryLength, setEditPrimaryLength] = useState("");
  const [editPrimaryWidth, setEditPrimaryWidth] = useState("");
  const [editPrimaryHeight, setEditPrimaryHeight] = useState("");
  const [editPrimaryKeepUpright, setEditPrimaryKeepUpright] = useState(false);
  const [status, setStatus] = useState("Draft");
  const [categoryId, setCategoryId] = useState("");
  const [tagsText, setTagsText] = useState("");
  const [isFeatured, setIsFeatured] = useState(false);
  const [isLocalDeliveryOnly, setIsLocalDeliveryOnly] = useState(false);
  // Default 5% — the modal GST 2.0 slab for packaged food/FMCG (12% was abolished
  // on 22 Sept 2025 and no longer exists as a rate).
  const [gstRate, setGstRate] = useState("5");
  const [hsnCode, setHsnCode] = useState("");
  // HSN autofill: suggestions from the backend's vendored WCO Harmonized System
  // dataset, queried with the product name (or typed digits). Click-to-fill.
  // Each suggestion also carries the CBIC GST 2.0 rate for its code (when known)
  // so one click fills HSN + GST rate together.
  const [hsnSuggestions, setHsnSuggestions] = useState<
    Array<{ code: string; description: string; gstRatePercent: number | null; gstRateNote: string | null }>
  >([]);
  const [hsnSuggestLoading, setHsnSuggestLoading] = useState(false);
  const [hsnSuggestQueried, setHsnSuggestQueried] = useState(false);
  // Live GST-rate suggestion for the HSN currently in the field (debounced fetch).
  // Suggestion-only: shown as an Apply chip with the qualifier note, never forced.
  const [rateSuggestion, setRateSuggestion] = useState<{
    ratePercent: number;
    note: string | null;
    forHsn: string;
  } | null>(null);

  const [createVariants, setCreateVariants] = useState<VariantDraft[]>([
    emptyVariant(),
  ]);
  // Pairs of { file, previewUrl } for the create flow.
  // We upload to the real endpoint AFTER the product is created,
  // so blob: URLs never reach the database.
  const [createImageFiles, setCreateImageFiles] = useState<
    Array<{ file: File; previewUrl: string; altText: string }>
  >([]);

  const [newVariant, setNewVariant] = useState<VariantDraft>(emptyVariant());
  const [newImage, setNewImage] = useState<ImageDraft>({
    url: "",
    altText: "",
    sortOrder: "0",
  });

  const {
    clearFieldErrors,
    clearFieldError,
    fieldClassName,
    getFieldError,
    validateRequired,
    handleSubmitError,
    applyFieldErrors,
  } = useAdminFormValidation();

  // Signature of the primary variant as of the last time the top-of-page
  // Pricing fields were seeded from it — see the `seedFields: false` branch of
  // loadProduct.
  const primarySignatureRef = useRef<string>("");

  const loadCategories = useCallback(async () => {
    const items = await fetchAllPaginatedItems<AdminCategoryListItem>(
      async (page, limit) =>
        api<PaginatedResponse<AdminCategoryListItem>>(
          `/admin/categories${buildAdminQuery({ page, limit, isActive: true })}`,
        ),
    );
    setCategories(items);
    if (isCreate && items.length > 0 && !categoryId) {
      setCategoryId(items[0].id);
    }
  }, [api, categoryId, isCreate]);

  /**
   * Re-fetch the product.
   *
   * `seedFields` controls whether the top-level form inputs are re-seeded from
   * the server response. It MUST be false for refreshes triggered by a sub-entity
   * mutation (saving/adding/deleting a variant or image): those refreshes exist
   * only to update the variant/image lists, and re-seeding would overwrite
   * whatever the merchant has typed into the product fields but not yet saved.
   * That was the "everything resets when I hit save" bug — a variant save wiped
   * unsaved edits to name, description, tags, category and the rest.
   */
  const loadProduct = useCallback(async (options?: { seedFields?: boolean }) => {
    if (!productId) return;
    const seedFields = options?.seedFields ?? true;
    const seedPrimary = (primaryVariant: AdminProductVariant | undefined) => {
      if (!primaryVariant) return;
      const pricing = primaryVariantPricingFromApi(primaryVariant);
      setEditPrimaryPrice(pricing.priceRupees);
      setEditPrimaryCompareAtPrice(pricing.compareAtPriceRupees);
      setEditPrimaryWeight(
        primaryVariant.weight !== null ? String(primaryVariant.weight) : "",
      );
      setEditPrimaryLength(
        primaryVariant.packageLengthCm !== null
          ? String(primaryVariant.packageLengthCm)
          : "",
      );
      setEditPrimaryWidth(
        primaryVariant.packageWidthCm !== null
          ? String(primaryVariant.packageWidthCm)
          : "",
      );
      setEditPrimaryHeight(
        primaryVariant.packageHeightCm !== null
          ? String(primaryVariant.packageHeightCm)
          : "",
      );
      setEditPrimaryKeepUpright(primaryVariant.keepUpright === true);
    };
    setLoading(true);
    setError(null);
    try {
      const detail = await api<AdminProductDetail>(
        `/admin/products/${productId}`,
      );
      const normalized = normalizeProductDetail(detail);
      setProduct(normalized);
      const primaryVariant = normalized.variants[0];
      const primarySignature = variantFieldSignature(primaryVariant);
      if (!seedFields) {
        // The Pricing card at the top of the page is a *mirror* of the primary
        // variant, which is also editable down in the Variants table. When a
        // refetch shows the primary variant's own values actually changed
        // (the merchant just saved it in that table, or deleted the variant
        // that used to be first), re-sync the mirror so the two stop
        // disagreeing. Guarded by the signature so an unrelated refetch still
        // leaves unsaved edits to those fields alone.
        if (primarySignature !== primarySignatureRef.current) {
          seedPrimary(primaryVariant);
          primarySignatureRef.current = primarySignature;
        }
        return;
      }
      primarySignatureRef.current = primarySignature;
      setName(normalized.name);
      setSlug(normalized.slug);
      setSlugTouched(true);
      setDescription(normalized.description);
      // metaDescription maps to the shortDesc UI field
      setShortDesc(normalized.metaDescription ?? "");
      setCategoryId(normalized.category.id);
      setTagsText(normalized.tags.join(", "));
      setIsFeatured(normalized.isFeatured);
      setIsLocalDeliveryOnly(normalized.isLocalDeliveryOnly === true);
      setGstRate(String(normalized.attributes?.gstRate ?? 5));
      setHsnCode(resolveAdminProductHsnCode(normalized));
      // Map isActive → Status dropdown: true = "Active", false = "Draft"
      setStatus(normalized.isActive ? "Active" : "Draft");
      seedPrimary(primaryVariant);
    } catch (err) {
      setError(getApiErrorMessage(err));
    } finally {
      setLoading(false);
    }
  }, [api, productId]);

  useEffect(() => {
    void loadCategories().catch((err) => setError(getApiErrorMessage(err)));
  }, [loadCategories]);

  // Ephemeral green-tick confirmation after a successful image upload (auto-hides after 2s).
  useEffect(() => {
    if (!uploadTick) return;
    const timer = setTimeout(() => setUploadTick(false), 2000);
    return () => clearTimeout(timer);
  }, [uploadTick]);

  useAdminDataRefreshEffect(() => {
    void loadCategories().catch((err) => setError(getApiErrorMessage(err)));
  }, "categories");

  useEffect(() => {
    if (!isCreate) {
      void loadProduct();
    }
  }, [isCreate, loadProduct]);

  useEffect(() => {
    if (isCreate && !slugTouched && name) {
      setSlug(slugify(name));
    }
  }, [isCreate, name, slugTouched]);

  const thresholdDisplay = useMemo(
    () => (isCreate ? null : summarizeVariantThresholds(product?.variants ?? [])),
    [isCreate, product?.variants],
  );

  // Seed the single box from the real per-variant values — unless the merchant
  // has already typed in it.
  useEffect(() => {
    if (isCreate || thresholdTouched || !thresholdDisplay) return;
    if (thresholdDisplay.kind === "single") {
      setLowStockThreshold(String(thresholdDisplay.value));
    } else {
      setLowStockThreshold("");
    }
  }, [isCreate, thresholdDisplay, thresholdTouched]);

  /** `undefined` while the product is still loading, `null` when never stocked. */
  const primaryVariantStock = isCreate
    ? undefined
    : product?.variants[0]
      ? (product.variants[0].inventory ?? null)
      : undefined;

  // GST-rate autofill: whenever the HSN field holds a plausible code, fetch the
  // suggested rate (debounced) from the vendored CBIC GST 2.0 rules. Rendered as
  // an Apply chip under the GST Rate field — suggestion only, never auto-applied.
  useEffect(() => {
    if (!gstInvoicingEnabled) return;
    const hsn = hsnCode.trim();
    if (hsn.length < 4) {
      setRateSuggestion(null);
      return;
    }
    let cancelled = false;
    const timer = setTimeout(() => {
      void api<{ suggestion: { ratePercent: number; note: string | null } | null }>(
        `/admin/products/gst-rate-suggestion?hsn=${encodeURIComponent(hsn.slice(0, 15))}`,
      )
        .then((res) => {
          if (cancelled) return;
          setRateSuggestion(
            res.suggestion
              ? { ratePercent: res.suggestion.ratePercent, note: res.suggestion.note, forHsn: hsn }
              : null,
          );
        })
        .catch(() => {
          if (!cancelled) setRateSuggestion(null);
        });
    }, 400);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [api, gstInvoicingEnabled, hsnCode]);

  async function saveCoreFields() {
    if (!canWrite) return;
    setSaving(true);
    setError(null);
    setSuccess(null);
    clearFieldErrors();

    const requiredChecks = [
      { field: "name", label: "Product name", isEmpty: () => !name.trim() },
      {
        field: "description",
        label: "Description",
        isEmpty: () => !description.trim(),
      },
    ];

    if (isCreate) {
      requiredChecks.push(
        {
          field: "slug",
          label: "URL slug",
          isEmpty: () => !slug.trim(),
        },
        {
          field: "categoryId",
          label: "Category",
          isEmpty: () => !categoryId.trim(),
        },
        {
          field: "sku",
          label: "SKU",
          isEmpty: () => !createVariants[0]?.sku.trim(),
        },
        {
          field: "price",
          label: "Price",
          isEmpty: () => !createVariants[0]?.pricePaise.trim(),
        },
      );
      if (weightRequired) {
        requiredChecks.push({
          // Required while the store delivers: weight drives BOTH the shipping AWB (the
          // worker rejects a variant without one) and the quantity printed on the invoice —
          // a weight-based product with no weight silently falls back to a piece
          // count on a tax document.
          field: "weightGrams",
          label: "Weight (g)",
          isEmpty: () => {
            const value = createVariants[0]?.weightGrams.trim() ?? "";
            return !value || !Number.isFinite(Number(value)) || Number(value) <= 0;
          },
        });
      }
    } else {
      requiredChecks.push({
        field: "price",
        label: "Price",
        isEmpty: () => !editPrimaryPrice.trim(),
      });
    }

    const requiredResult = validateRequired(requiredChecks);
    if (!requiredResult.valid) {
      setError(requiredResult.message);
      setSaving(false);
      return;
    }

    if (hsnCode.trim() && !isValidProductHsnCode(hsnCode)) {
      const hsnError = {
        hsnCode: "HSN must be numeric (1–15 digits).",
      };
      applyFieldErrors(hsnError);
      setError(formatAdminValidationSummary(hsnError));
      setSaving(false);
      return;
    }

    // The threshold box is only validated when it holds something: on edit a
    // blank box means "leave the per-variant thresholds alone".
    const thresholdInput = lowStockThreshold.trim()
      ? parseStockInteger(lowStockThreshold, { label: "Low stock threshold", min: 0 })
      : null;
    const thresholdMustBeSent = isCreate || thresholdTouched;
    if (thresholdMustBeSent && thresholdInput && !thresholdInput.ok) {
      const thresholdError = { lowStockThreshold: thresholdInput.message };
      applyFieldErrors(thresholdError);
      setError(formatAdminValidationSummary(thresholdError));
      setSaving(false);
      return;
    }

    const tags = tagsText
      .split(",")
      .map((tag) => tag.trim())
      .filter(Boolean);

    try {
      if (isCreate) {
        const variants = createVariants
          .map((variant) => {
            const price = parseRupeesToPaise(variant.pricePaise);
            if (
              !variant.sku.trim() ||
              !variant.name.trim() ||
              price === undefined
            ) {
              return null;
            }
            const compareAtPrice = parseRupeesToPaise(
              variant.compareAtPricePaise,
            );
            // Blank opening stock means the same thing on both paths: the key is
            // omitted and the backend's own default (0) applies — identical to
            // "add a variant to an existing product". The field says so.
            const parsedQuantity = parseStockInteger(variant.initialQuantity, {
              label: "Opening stock",
              min: 0,
            });
            const quantity = parsedQuantity.ok ? parsedQuantity.value : undefined;
            const parsedThreshold = parseStockInteger(lowStockThreshold, {
              label: "Low stock threshold",
              min: 0,
            });
            const wgStr = variant.weightGrams.trim();
            const weightGrams =
              wgStr !== "" && Number.isFinite(Number(wgStr)) && Number(wgStr) > 0
                ? Math.floor(Number(wgStr))
                : undefined;
            const lengthStr = variant.packageLengthCm.trim();
            const packageLengthCm =
              lengthStr !== "" && Number.isFinite(Number(lengthStr)) && Number(lengthStr) > 0
                ? Math.floor(Number(lengthStr))
                : undefined;
            const widthStr = variant.packageWidthCm.trim();
            const packageWidthCm =
              widthStr !== "" && Number.isFinite(Number(widthStr)) && Number(widthStr) > 0
                ? Math.floor(Number(widthStr))
                : undefined;
            const heightStr = variant.packageHeightCm.trim();
            const packageHeightCm =
              heightStr !== "" && Number.isFinite(Number(heightStr)) && Number(heightStr) > 0
                ? Math.floor(Number(heightStr))
                : undefined;
            return {
              sku: variant.sku.trim(),
              name: variant.name.trim(),
              price,
              ...(compareAtPrice !== undefined ? { compareAtPrice } : {}),
              ...(weightGrams !== undefined ? { weight: weightGrams } : {}),
              ...(packageLengthCm !== undefined ? { packageLengthCm } : {}),
              ...(packageWidthCm !== undefined ? { packageWidthCm } : {}),
              ...(packageHeightCm !== undefined ? { packageHeightCm } : {}),
              ...(variant.keepUpright ? { keepUpright: true } : {}),
              ...(quantity !== undefined ? { quantity } : {}),
              isActive: variant.isActive,
              ...(parsedThreshold.ok
                ? { lowStockThreshold: parsedThreshold.value }
                : {}),
            };
          })
          .filter(
            (variant): variant is NonNullable<typeof variant> =>
              variant !== null,
          );

        if (variants.length === 0) {
          const variantErrors = {
            sku: "SKU is required.",
            price: "Price is required.",
            variants: "Add at least one variant with SKU, name, and price.",
          };
          applyFieldErrors(variantErrors);
          setError(formatAdminValidationSummary(variantErrors));
          setSaving(false);
          return;
        }

        const productIsActive = status === "Active";
        const payload: AdminCreateProductInput = {
          name: name.trim(),
          slug: slug.trim(),
          description: description.trim(),
          categoryId,
          tags,
          isFeatured,
          isLocalDeliveryOnly,
          isActive: productIsActive,
          ...(shortDesc.trim() ? { metaDescription: shortDesc.trim() } : {}),
          ...buildProductTaxAttributes({
            gstInvoicingEnabled,
            gstRate,
            hsnCode,
          }),
          variants,
          // Images are uploaded separately after creation — never send blob: URLs here.
        };

        const created = await api<AdminProductDetail>("/admin/products", {
          method: "POST",
          idempotencyKey: createIdempotencyKey(),
          body: JSON.stringify(payload),
        });

        // Upload any pending image files to the newly-created product.
        if (createImageFiles.length > 0) {
          if (!accessToken) {
            setError(
              "Product created but image upload could not start (missing admin session). Add images from the edit page.",
            );
            notifyAdminDataChanged(["products", "inventory", "dashboard"]);
            router.push(`/admin/products/${created.id}`);
            return;
          }
          try {
            await uploadAdminProductImages(
              accessToken,
              created.id,
              createImageFiles.map((e) => e.file),
              { altText: created.name, sortOrder: 0 },
            );
          } catch (uploadErr) {
            // Product was created; images failed. Surface as a warning rather
            // than hiding the product. Admin can add images from the edit page.
            setError(
              `Product created but image upload failed: ${uploadErr instanceof Error ? uploadErr.message : "unknown error"}. You can add images from the edit page.`,
            );
            notifyAdminDataChanged(["products", "inventory", "dashboard"]);
            router.push(`/admin/products/${created.id}`);
            return;
          }
        }

        // Revoke all preview blob URLs to free memory.
        createImageFiles.forEach((e) => URL.revokeObjectURL(e.previewUrl));

        notifyAdminDataChanged(["products", "inventory", "dashboard"]);
        router.push(`/admin/products/${created.id}`);
        return;
      }

      if (!productId) return;
      const primaryVariant = product?.variants[0];
      const pricePatch = primaryVariant
        ? buildPrimaryVariantPricePatch(
            editPrimaryPrice,
            editPrimaryCompareAtPrice,
          )
        : null;
      if (pricePatch && !pricePatch.ok) {
        const priceError = { price: pricePatch.message };
        applyFieldErrors(priceError);
        setError(formatAdminValidationSummary(priceError));
        setSaving(false);
        return;
      }

      const productIsActive = status === "Active";
      const updated = await api<AdminProductDetail>(
        `/admin/products/${productId}`,
        {
          method: "PATCH",
          idempotencyKey: createIdempotencyKey(),
          body: JSON.stringify({
            name: name.trim(),
            slug: slug.trim(),
            description: description.trim(),
            categoryId,
            tags,
            isFeatured,
            isLocalDeliveryOnly,
            isActive: productIsActive,
            metaDescription: shortDesc.trim() || null,
            ...buildProductTaxAttributes({
              gstInvoicingEnabled,
              gstRate,
              hsnCode,
              existingAttributes: product?.attributes ?? null,
            }),
          }),
        },
      );
      let normalizedUpdated = normalizeProductDetail(updated);

      if (primaryVariant && pricePatch?.ok) {
        const wgStr = editPrimaryWeight.trim();
        const weightGrams =
          wgStr !== "" && Number.isFinite(Number(wgStr)) && Number(wgStr) > 0
            ? Math.floor(Number(wgStr))
            : null;
        const lengthStr = editPrimaryLength.trim();
        const packageLengthCm =
          lengthStr !== "" && Number.isFinite(Number(lengthStr)) && Number(lengthStr) > 0
            ? Math.floor(Number(lengthStr))
            : null;
        const widthStr = editPrimaryWidth.trim();
        const packageWidthCm =
          widthStr !== "" && Number.isFinite(Number(widthStr)) && Number(widthStr) > 0
            ? Math.floor(Number(widthStr))
            : null;
        const heightStr = editPrimaryHeight.trim();
        const packageHeightCm =
          heightStr !== "" && Number.isFinite(Number(heightStr)) && Number(heightStr) > 0
            ? Math.floor(Number(heightStr))
            : null;
        await api(`/admin/products/${productId}/variants/${primaryVariant.id}`, {
          method: "PATCH",
          idempotencyKey: createIdempotencyKey(),
          body: JSON.stringify({
            price: pricePatch.price,
            compareAtPrice: pricePatch.compareAtPrice,
            ...(weightGrams !== null ? { weight: weightGrams } : {}),
            packageLengthCm,
            packageWidthCm,
            packageHeightCm,
            keepUpright: editPrimaryKeepUpright,
          }),
        });
        normalizedUpdated = mergePrimaryVariantPrices(
          normalizedUpdated,
          primaryVariant.id,
          pricePatch.price,
          pricePatch.compareAtPrice,
        );
      }

      // `PATCH /admin/products/:id` does not echo the per-variant `inventory`
      // (only the DETAIL route does), so carry the figures we already hold
      // forward — otherwise a save would make the editor claim "never stocked".
      const inventoryByVariantId = new Map(
        (product?.variants ?? []).map((variant) => [variant.id, variant.inventory]),
      );
      normalizedUpdated = {
        ...normalizedUpdated,
        variants: normalizedUpdated.variants.map((variant) =>
          variant.inventory === undefined && inventoryByVariantId.has(variant.id)
            ? { ...variant, inventory: inventoryByVariantId.get(variant.id) }
            : variant,
        ),
      };

      // Low-stock threshold: written only when the merchant edited the box, and
      // then to every variant (the single box represents all of them).
      if (thresholdTouched && thresholdInput?.ok) {
        const thresholdBody = JSON.stringify({
          lowStockThreshold: thresholdInput.value,
        });
        for (const variant of normalizedUpdated.variants) {
          await api(`/admin/products/${productId}/variants/${variant.id}`, {
            method: "PATCH",
            idempotencyKey: createIdempotencyKey(),
            body: thresholdBody,
          });
        }
        setThresholdTouched(false);
        // Mirror the write into the detail we are about to render, so the box
        // keeps showing the saved value without a refetch.
        normalizedUpdated = {
          ...normalizedUpdated,
          variants: normalizedUpdated.variants.map((variant) => ({
            ...variant,
            inventory: variant.inventory
              ? { ...variant.inventory, lowStockThreshold: thresholdInput.value }
              : variant.inventory,
          })),
        };
      }

      setProduct(normalizedUpdated);
      setSuccess("Product saved.");
      notifyAdminDataChanged(["products", "inventory", "dashboard"]);
    } catch (err) {
      setError(handleSubmitError(err));
    } finally {
      setSaving(false);
    }
  }

  async function deleteProduct() {
    if (!canWrite || !productId) return;
    const ok = await confirm({
      title: "Deactivate Product?",
      description: "It will be hidden from the storefront but can be restored later.",
      confirmLabel: "Deactivate",
      tone: "primary",
    });
    if (!ok) return;
    setSaving(true);
    setError(null);
    try {
      await api(`/admin/products/${productId}`, {
        method: "DELETE",
        idempotencyKey: createIdempotencyKey(),
      });
      notifyAdminDataChanged(["products", "inventory", "dashboard"]);
      router.push("/admin/products");
    } catch (err) {
      setError(getApiErrorMessage(err));
      setSaving(false);
    }
  }

  async function restoreProduct() {
    if (!canWrite || !productId) return;
    setSaving(true);
    setError(null);
    try {
      await api(`/admin/products/${productId}`, {
        method: "PATCH",
        idempotencyKey: createIdempotencyKey(),
        body: JSON.stringify({ isActive: true }),
      });
      setStatus("Active");
      notifyAdminDataChanged(["products", "inventory", "dashboard"]);
    } catch (err) {
      setError(getApiErrorMessage(err));
    } finally {
      setSaving(false);
    }
  }

  async function hardDeleteProduct() {
    if (!canWrite || !productId) return;
    const ok = await confirm({
      title: "Delete Product?",
      description: (
        <>
          This action cannot be undone. This will permanently delete{" "}
          <span className="font-semibold text-foreground">“{name || "this product"}”</span>{" "}
          including all variants and images.
        </>
      ),
      confirmLabel: "Delete Product",
      typeToConfirm: "DELETE",
    });
    if (!ok) return;
    setSaving(true);
    setError(null);
    try {
      await api(`/admin/products/${productId}/permanent`, {
        method: "DELETE",
        idempotencyKey: createIdempotencyKey(),
      });
      notifyAdminDataChanged(["products", "inventory", "dashboard"]);
      router.push("/admin/products");
    } catch (err) {
      setError(getApiErrorMessage(err));
      setSaving(false);
    }
  }

  async function saveVariant(
    variant: AdminProductVariant,
    draft: VariantDraft,
  ) {
    if (!canWrite || !productId) return;
    const price = parseRupeesToPaise(draft.pricePaise);
    if (price === undefined) {
      setError("Variant price must be a non-negative number (rupees).");
      return;
    }
    setSaving(true);
    setError(null);
    setSuccess(null);
    try {
      const compareAtPrice = parseRupeesToPaise(draft.compareAtPricePaise);
      const wgStr = draft.weightGrams.trim();
      const weightGrams =
        wgStr !== "" && Number.isFinite(Number(wgStr)) && Number(wgStr) > 0
          ? Math.floor(Number(wgStr))
          : null;
      const lengthStr = draft.packageLengthCm.trim();
      const packageLengthCm =
        lengthStr !== "" && Number.isFinite(Number(lengthStr)) && Number(lengthStr) > 0
          ? Math.floor(Number(lengthStr))
          : null;
      const widthStr = draft.packageWidthCm.trim();
      const packageWidthCm =
        widthStr !== "" && Number.isFinite(Number(widthStr)) && Number(widthStr) > 0
          ? Math.floor(Number(widthStr))
          : null;
      const heightStr = draft.packageHeightCm.trim();
      const packageHeightCm =
        heightStr !== "" && Number.isFinite(Number(heightStr)) && Number(heightStr) > 0
          ? Math.floor(Number(heightStr))
          : null;
      await api(`/admin/products/${productId}/variants/${variant.id}`, {
        method: "PATCH",
        idempotencyKey: createIdempotencyKey(),
        body: JSON.stringify({
          sku: draft.sku.trim(),
          name: draft.name.trim(),
          price,
          compareAtPrice: compareAtPrice ?? null,
          weight: weightGrams,
          packageLengthCm,
          packageWidthCm,
          packageHeightCm,
          keepUpright: draft.keepUpright,
          isActive: draft.isActive,
        }),
      });
      await loadProduct({ seedFields: false });
      setSuccess("Variant updated.");
      notifyAdminDataChanged(["products", "inventory", "dashboard"]);
    } catch (err) {
      setError(handleSubmitError(err));
    } finally {
      setSaving(false);
    }
  }

  async function addVariant() {
    if (!canWrite || !productId) return;
    const price = parseRupeesToPaise(newVariant.pricePaise);
    if (
      !newVariant.sku.trim() ||
      !newVariant.name.trim() ||
      price === undefined
    ) {
      setError("New variant requires SKU, name, and price (rupees).");
      return;
    }
    setSaving(true);
    setError(null);
    setSuccess(null);
    try {
      const compareAtPrice = parseRupeesToPaise(newVariant.compareAtPricePaise);
      const wgStr = newVariant.weightGrams.trim();
      const weightGrams =
        wgStr !== "" && Number.isFinite(Number(wgStr)) && Number(wgStr) > 0
          ? Math.floor(Number(wgStr))
          : undefined;
      const lengthStr = newVariant.packageLengthCm.trim();
      const packageLengthCm =
        lengthStr !== "" && Number.isFinite(Number(lengthStr)) && Number(lengthStr) > 0
          ? Math.floor(Number(lengthStr))
          : undefined;
      const widthStr = newVariant.packageWidthCm.trim();
      const packageWidthCm =
        widthStr !== "" && Number.isFinite(Number(widthStr)) && Number(widthStr) > 0
          ? Math.floor(Number(widthStr))
          : undefined;
      const heightStr = newVariant.packageHeightCm.trim();
      const packageHeightCm =
        heightStr !== "" && Number.isFinite(Number(heightStr)) && Number(heightStr) > 0
          ? Math.floor(Number(heightStr))
          : undefined;
      // Same rule as product create: blank → key omitted → backend default (0).
      let initialQuantity: number | undefined;
      if (newVariant.initialQuantity.trim()) {
        const parsed = parseStockInteger(newVariant.initialQuantity, {
          label: "Opening stock",
          min: 0,
        });
        if (!parsed.ok) {
          setError(parsed.message);
          setSaving(false);
          return;
        }
        initialQuantity = parsed.value;
      }
      await api(`/admin/products/${productId}/variants`, {
        method: "POST",
        idempotencyKey: createIdempotencyKey(),
        body: JSON.stringify({
          sku: newVariant.sku.trim(),
          name: newVariant.name.trim(),
          price,
          ...(compareAtPrice !== undefined ? { compareAtPrice } : {}),
          ...(weightGrams !== undefined ? { weight: weightGrams } : {}),
          ...(packageLengthCm !== undefined ? { packageLengthCm } : {}),
          ...(packageWidthCm !== undefined ? { packageWidthCm } : {}),
          ...(packageHeightCm !== undefined ? { packageHeightCm } : {}),
          ...(newVariant.keepUpright ? { keepUpright: true } : {}),
          // Opening stock — the endpoint creates the Inventory row with this
          // quantity, so a new variant is immediately sellable. Omitted (not 0)
          // when left blank so the server default applies.
          ...(initialQuantity !== undefined ? { quantity: initialQuantity } : {}),
          isActive: newVariant.isActive,
        }),
      });
      setNewVariant(emptyVariant());
      await loadProduct({ seedFields: false });
      setSuccess("Variant added.");
      notifyAdminDataChanged(["products", "inventory", "dashboard"]);
    } catch (err) {
      setError(handleSubmitError(err));
    } finally {
      setSaving(false);
    }
  }

  async function removeVariant(variantId: string) {
    if (!canWrite || !productId || !product) return;
    if (product.variants.length <= 1) {
      setError("Cannot delete the last variant of a product.");
      return;
    }
    const ok = await confirm({
      title: "Delete Variant?",
      description: "The variant will be permanently deleted. This cannot be undone.",
      confirmLabel: "Delete Variant",
    });
    if (!ok) return;
    setSaving(true);
    setError(null);
    try {
      await api(`/admin/products/${productId}/variants/${variantId}`, {
        method: "DELETE",
        idempotencyKey: createIdempotencyKey(),
      });
      await loadProduct({ seedFields: false });
      setSuccess("Variant deleted.");
      notifyAdminDataChanged(["products", "inventory", "dashboard"]);
    } catch (err) {
      // 409 = the variant appears in existing orders and must be preserved for invoices/history.
      // Offer the correct action instead of a dead end: deactivate — it disappears from the
      // storefront AND from live customer carts; already-placed orders keep flowing untouched.
      if (isApiErrorWithCode(err, "CONFLICT")) {
        const deactivate = await confirm({
          title: "Deactivate Variant Instead?",
          description:
            "This variant appears in existing orders, so it can't be permanently deleted. Deactivating removes it from the storefront and customer carts — already-placed orders are unaffected.",
          confirmLabel: "Deactivate Variant",
          tone: "primary",
        });
        if (deactivate) {
          try {
            await api(`/admin/products/${productId}/variants/${variantId}`, {
              method: "PATCH",
              idempotencyKey: createIdempotencyKey(),
              body: JSON.stringify({ isActive: false }),
            });
            await loadProduct({ seedFields: false });
            setSuccess("Variant deactivated — removed from storefront and customer carts.");
            notifyAdminDataChanged(["products", "inventory", "dashboard"]);
          } catch (deactivateErr) {
            setError(getApiErrorMessage(deactivateErr));
          } finally {
            setSaving(false);
          }
          return;
        }
      }
      setError(getApiErrorMessage(err));
    } finally {
      setSaving(false);
    }
  }

  // Drag-and-drop reorder of variants. Moves the dragged variant to the target's
  // position, persists the new order, and reflects it everywhere (storefront too).
  async function reorderVariants(draggedId: string, targetId: string) {
    if (!canWrite || !productId || !product || draggedId === targetId) return;
    const current = product.variants;
    const from = current.findIndex((v) => v.id === draggedId);
    const to = current.findIndex((v) => v.id === targetId);
    if (from < 0 || to < 0) return;

    const next = [...current];
    const [moved] = next.splice(from, 1);
    if (!moved) return;
    next.splice(to, 0, moved);

    // Optimistic: show the new order immediately.
    setProduct({ ...product, variants: next });
    setSaving(true);
    setError(null);
    setSuccess(null);
    try {
      const updated = await api<AdminProductDetail>(
        `/admin/products/${productId}/variants/reorder`,
        {
          method: "PATCH",
          idempotencyKey: createIdempotencyKey(),
          body: JSON.stringify({ variantIds: next.map((v) => v.id) }),
        },
      );
      setProduct(normalizeProductDetail(updated));
      setSuccess("Variant order saved.");
      notifyAdminDataChanged(["products"]);
    } catch (err) {
      setError(handleSubmitError(err));
      await loadProduct({ seedFields: false }); // revert to server order on failure
    } finally {
      setSaving(false);
    }
  }

  async function uploadImageFiles(files: File[], sortOrderOverride?: number) {
    if (!canWrite || !productId || !accessToken || files.length === 0) return;
    const existingCount = product?.images?.length ?? 0;
    if (existingCount >= MAX_PRODUCT_IMAGES) {
      setError(`A product can have at most ${MAX_PRODUCT_IMAGES} images.`);
      return;
    }
    const allowedCount = MAX_PRODUCT_IMAGES - existingCount;
    const filesToUpload =
      files.length > allowedCount ? files.slice(0, allowedCount) : files;
    if (files.length > allowedCount) {
      setError(
        `Only ${allowedCount} more image${allowedCount === 1 ? "" : "s"} can be added (max ${MAX_PRODUCT_IMAGES} per product).`,
      );
    }
    for (const file of filesToUpload) {
      const clientError = assertClientProductImageFile(file);
      if (clientError) {
        setError(clientError);
        return;
      }
    }
    const sortOrder =
      sortOrderOverride ??
      (Number.isFinite(Number(newImage.sortOrder))
        ? Number(newImage.sortOrder)
        : 0);
    setSaving(true);
    setError(null);
    setSuccess(null);
    try {
      await uploadAdminProductImages(accessToken, productId, filesToUpload, {
        altText: newImage.altText.trim() || name.trim() || filesToUpload[0]!.name,
        sortOrder,
      });
      setNewImage({ url: "", altText: "", sortOrder: "0" });
      await loadProduct({ seedFields: false });
      setSuccess(
        filesToUpload.length === 1
          ? "Image uploaded."
          : `${filesToUpload.length} images uploaded.`,
      );
      setUploadTick(true);
      notifyAdminDataChanged(["products", "dashboard"]);
    } catch (err) {
      setError(err instanceof Error ? err.message : getApiErrorMessage(err));
    } finally {
      setSaving(false);
    }
  }

  async function addImageByUrl() {
    if (!canWrite || !productId) return;
    if ((product?.images?.length ?? 0) >= MAX_PRODUCT_IMAGES) {
      setError(`A product can have at most ${MAX_PRODUCT_IMAGES} images.`);
      return;
    }
    if (
      !newImage.url.trim().startsWith("https://") &&
      !newImage.url.trim().startsWith("/api/v1/media/")
    ) {
      setError("Image URL must be https:// or a hosted /api/v1/media/ path.");
      return;
    }
    const sortOrder = Number(newImage.sortOrder);
    setSaving(true);
    setError(null);
    setSuccess(null);
    try {
      await api(`/admin/products/${productId}/images`, {
        method: "POST",
        idempotencyKey: createIdempotencyKey(),
        body: JSON.stringify({
          url: newImage.url.trim(),
          altText: newImage.altText.trim() || name.trim(),
          sortOrder: Number.isFinite(sortOrder) ? sortOrder : 0,
        }),
      });
      setNewImage({ url: "", altText: "", sortOrder: "0" });
      await loadProduct({ seedFields: false });
      setSuccess("Image added.");
      notifyAdminDataChanged(["products", "dashboard"]);
    } catch (err) {
      setError(getApiErrorMessage(err));
    } finally {
      setSaving(false);
    }
  }

  async function removeImage(imageId: string) {
    if (!canWrite || !productId) return;
    const ok = await confirm({
      title: "Remove Image?",
      description: "The image will be removed from this product.",
      confirmLabel: "Remove Image",
    });
    if (!ok) return;
    setSaving(true);
    setError(null);
    try {
      await api(`/admin/products/${productId}/images/${imageId}`, {
        method: "DELETE",
        idempotencyKey: createIdempotencyKey(),
      });
      await loadProduct({ seedFields: false });
      setSuccess("Image removed.");
      notifyAdminDataChanged(["products", "dashboard"]);
    } catch (err) {
      setError(getApiErrorMessage(err));
    } finally {
      setSaving(false);
    }
  }

  async function moveImage(image: AdminProductImage, direction: -1 | 1) {
    if (!canWrite || !productId || !product) return;
    const sorted = [...product.images].sort(
      (a, b) => a.sortOrder - b.sortOrder,
    );
    const index = sorted.findIndex((item) => item.id === image.id);
    const targetIndex = index + direction;
    if (index < 0 || targetIndex < 0 || targetIndex >= sorted.length) return;

    const reordered = [...sorted];
    const [removed] = reordered.splice(index, 1);
    reordered.splice(targetIndex, 0, removed);
    const payload = reordered.map((item, order) => ({
      id: item.id,
      sortOrder: order,
    }));

    setSaving(true);
    setError(null);
    try {
      await api(`/admin/products/${productId}/images/reorder`, {
        method: "PATCH",
        idempotencyKey: createIdempotencyKey(),
        body: JSON.stringify({ images: payload }),
      });
      await loadProduct({ seedFields: false });
    } catch (err) {
      setError(getApiErrorMessage(err));
    } finally {
      setSaving(false);
    }
  }

  const handleCreateImageUpload = (
    event: React.ChangeEvent<HTMLInputElement>,
  ) => {
    if (!event.target.files) return;
    const selected = Array.from(event.target.files);
    const remainingSlots = MAX_PRODUCT_IMAGES - createImageFiles.length;
    if (remainingSlots <= 0) {
      setError(`A product can have at most ${MAX_PRODUCT_IMAGES} images.`);
      event.target.value = "";
      return;
    }
    const capped = selected.slice(0, remainingSlots);
    if (selected.length > remainingSlots) {
      setError(
        `Only ${remainingSlots} more image${remainingSlots === 1 ? "" : "s"} can be added (max ${MAX_PRODUCT_IMAGES} per product).`,
      );
    }
    const newEntries = capped.map((file) => {
      const clientError = assertClientProductImageFile(file);
      if (clientError) {
        setError(clientError);
        return null;
      }
      return {
        file,
        previewUrl: URL.createObjectURL(file),
        altText: file.name.replace(/\.[^.]+$/, ""),
      };
    }).filter((e): e is NonNullable<typeof e> => e !== null);
    setCreateImageFiles((prev) => [...prev, ...newEntries]);
    // Reset input so the same file can be re-selected if removed
    event.target.value = "";
  };

  const updateFirstVariant = (key: keyof VariantDraft, value: string | boolean) => {
    const next = [...createVariants];
    if (next[0]) {
      next[0] = { ...next[0], [key]: value };
      setCreateVariants(next);
    }
    if (key === "sku") clearFieldError("sku");
    if (key === "pricePaise") clearFieldError("price");
  };

  const pricingSectionHasError = Boolean(
    getFieldError("price") || getFieldError("sku") || getFieldError("variants"),
  );

  // Find active category name
  const activeCategoryName =
    categories.find((c) => c.id === categoryId)?.name || "Not selected";

  const currentImageCount = isCreate
    ? createImageFiles.length
    : (product?.images?.length ?? 0);
  const atImageLimit = currentImageCount >= MAX_PRODUCT_IMAGES;

  return (
    <div className="flex flex-col gap-6">
      {confirmDialog}
      {/* Top Breadcrumb & Header */}
      <header className="flex flex-col gap-4 lg:flex-row lg:items-start lg:justify-between">
        <div>
          <div className="flex items-center gap-2 text-sm text-muted-foreground">
            <Link href="/admin/products" className="hover:text-foreground">
              Products
            </Link>
            <span>&gt;</span>
            <span className="font-medium text-foreground">
              {isCreate ? "Add New Product" : "Edit Product"}
            </span>
          </div>
          <h2 className="mt-1 font-heading text-xl font-bold text-foreground sm:text-2xl">
            {isCreate ? "Add New Product" : "Edit Product"}
          </h2>
          <p className="text-sm text-muted-foreground mt-0.5">
            {isCreate
              ? "Fill in the details below to add a new product to your store."
              : `Manage details, pricing, and media for ${name || "this product"}.`}
          </p>
        </div>
        <div className="flex w-full flex-wrap gap-2 lg:w-auto lg:justify-end">
          {!isCreate && canWrite && (
            <div className="flex gap-1">
              {status === "Active" ? (
                <Button
                  variant="outline"
                  size="lg"
                  onClick={() => void deleteProduct()}
                  disabled={saving}
                  className="flex-1 px-4 sm:flex-none"
                >
                  Deactivate
                </Button>
              ) : (
                <Button
                  variant="outline"
                  size="lg"
                  onClick={() => void restoreProduct()}
                  disabled={saving}
                  className="flex-1 px-4 sm:flex-none"
                >
                  Restore
                </Button>
              )}
              <AdminRowActionsMenu
                disabled={saving}
                triggerClassName="h-9 w-9 border border-border bg-background hover:bg-muted/50"
                onDeletePermanently={() => void hardDeleteProduct()}
              />
            </div>
          )}
          <Link href="/admin/products" className="flex-1 sm:flex-none">
            <Button variant="outline" size="lg" className="w-full px-4">
              Cancel
            </Button>
          </Link>
          {canWrite ? (
            <Button
              size="lg"
              onClick={() => void saveCoreFields()}
              loading={saving}
              disabled={loading}
              className="flex-1 px-4 sm:flex-none"
            >
              {isCreate ? "Save Product" : "Save Changes"}
            </Button>
          ) : (
            <Badge variant="outline">Read-only</Badge>
          )}
        </div>
      </header>

      {/* Error/success now surface as global toast popups (see the mirror effects above). */}

      {/* Ephemeral upload-success toast — green tick, auto-dismisses after 2s. */}
      {uploadTick ? (
        <div
          role="status"
          aria-live="polite"
          className="fixed bottom-6 right-6 z-50 flex items-center gap-2 rounded-xl border border-success/30 bg-success/10 px-4 py-3 text-sm font-semibold text-success shadow-lg animate-in fade-in slide-in-from-bottom-2"
        >
          <span className="flex h-6 w-6 items-center justify-center rounded-full bg-success text-white">
            <Check className="h-4 w-4" />
          </span>
          Image uploaded
        </div>
      ) : null}

      {loading ? (
        <div className="grid grid-cols-1 gap-6 lg:grid-cols-3">
          <div className="flex flex-col gap-6 lg:col-span-2">
            <Skeleton className="h-72 w-full rounded-2xl" />
            <Skeleton className="h-56 w-full rounded-2xl" />
            <Skeleton className="h-48 w-full rounded-2xl" />
          </div>
          <div className="flex flex-col gap-6">
            <Skeleton className="h-48 w-full rounded-2xl" />
            <Skeleton className="h-40 w-full rounded-2xl" />
          </div>
        </div>
      ) : (
        // min-w-0 on grid children: grid items default to min-width:auto, so wide inner
        // content (variant tables, long slugs/URLs) would inflate columns past the mobile
        // viewport and get clipped by the shell's overflow-x-hidden.
        <div className="grid grid-cols-1 gap-6 lg:grid-cols-3">
          {/* Left Column - 2/3 Width */}
          <div className="flex min-w-0 flex-col gap-6 lg:col-span-2">
            {/* Basic Information Section */}
            <div id="section-basic" className="rounded-2xl border border-border bg-card p-5 flex flex-col gap-4">
              <div className="flex flex-col gap-0.5">
                <h3 className="flex items-center gap-2 text-sm font-semibold text-foreground">
                  <Info className="h-4 w-4 text-muted-foreground" />
                  Basic Information
                </h3>
                <p className="text-xs text-muted-foreground">
                  Name, category, slug and descriptions shown on the storefront.
                </p>
              </div>

              <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
                <label
                  data-admin-field-label="name"
                  className={cn(
                    "grid gap-1.5 text-sm font-medium text-foreground",
                    getFieldError("name") && "rounded-md ring-2 ring-destructive/20",
                  )}
                >
                  <span className="inline-flex flex-wrap items-baseline gap-x-1">Product Name <span className="text-destructive" aria-hidden>*</span></span>
                  <input
                    data-admin-field="name"
                    aria-invalid={Boolean(getFieldError("name"))}
                    className={fieldClassName("name", inputClass)}
                    placeholder="e.g. Naturally Grown Bananas"
                    value={name}
                    onChange={(event) => {
                      clearFieldError("name");
                      setName(event.target.value);
                    }}
                    disabled={!canWrite}
                  />
                  {getFieldError("name") ? (
                    <span className="text-xs font-semibold normal-case text-destructive">
                      {getFieldError("name")}
                    </span>
                  ) : null}
                </label>

                <label
                  data-admin-field-label="sku"
                  className={cn(
                    "grid gap-1.5 text-sm font-medium text-foreground",
                    getFieldError("sku") && "rounded-md ring-2 ring-destructive/20",
                  )}
                >
                  <span className="inline-flex flex-wrap items-baseline gap-x-1">SKU <span className="text-destructive" aria-hidden>*</span></span>
                  <input
                    data-admin-field="sku"
                    aria-invalid={Boolean(getFieldError("sku"))}
                    className={cn(fieldClassName("sku", inputClass), "font-mono")}
                    placeholder="e.g. BAN-ORG-001"
                    value={
                      isCreate
                        ? createVariants[0]?.sku || ""
                        : product?.variants[0]?.sku || ""
                    }
                    onChange={(event) => {
                      if (isCreate) {
                        updateFirstVariant("sku", event.target.value);
                      }
                    }}
                    disabled={!isCreate || !canWrite}
                  />
                  {getFieldError("sku") ? (
                    <span className="text-xs font-semibold normal-case text-destructive">
                      {getFieldError("sku")}
                    </span>
                  ) : null}
                </label>
              </div>

              <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
                <label
                  data-admin-field-label="categoryId"
                  className={cn(
                    "grid gap-1.5 text-sm font-medium text-foreground",
                    getFieldError("categoryId") && "rounded-md ring-2 ring-destructive/20",
                  )}
                >
                  <span className="inline-flex flex-wrap items-baseline gap-x-1">Category <span className="text-destructive" aria-hidden>*</span></span>
                  <select
                    data-admin-field="categoryId"
                    aria-invalid={Boolean(getFieldError("categoryId"))}
                    className={fieldClassName("categoryId", inputClass)}
                    value={categoryId}
                    onChange={(event) => {
                      clearFieldError("categoryId");
                      setCategoryId(event.target.value);
                    }}
                    disabled={!canWrite || categories.length === 0}
                  >
                    <option value="">
                      {categories.length === 0
                        ? "No categories available"
                        : "Select a category"}
                    </option>
                    {categories.map((category) => (
                      <option key={category.id} value={category.id}>
                        {category.name}
                      </option>
                    ))}
                  </select>
                  {categories.length === 0 ? (
                    <span className="text-xs font-semibold normal-case text-warning">
                      Categories could not be loaded. Ensure the backend is running
                      and refresh this page.
                    </span>
                  ) : null}
                  {getFieldError("categoryId") ? (
                    <span className="text-xs font-semibold normal-case text-destructive">
                      {getFieldError("categoryId")}
                    </span>
                  ) : null}
                </label>

                <label
                  data-admin-field-label="slug"
                  className={cn(
                    "grid gap-1.5 text-sm font-medium text-foreground",
                    getFieldError("slug") && "rounded-md ring-2 ring-destructive/20",
                  )}
                >
                  <span className="inline-flex flex-wrap items-baseline gap-x-1">URL Slug <span className="text-destructive" aria-hidden>*</span></span>
                  <input
                    data-admin-field="slug"
                    aria-invalid={Boolean(getFieldError("slug"))}
                    className={cn(fieldClassName("slug", inputClass), "font-mono")}
                    placeholder="e.g. naturally-grown-bananas"
                    value={slug}
                    onChange={(event) => {
                      clearFieldError("slug");
                      setSlugTouched(true);
                      setSlug(event.target.value);
                    }}
                    disabled={!canWrite}
                  />
                  {getFieldError("slug") ? (
                    <span className="text-xs font-semibold normal-case text-destructive">
                      {getFieldError("slug")}
                    </span>
                  ) : null}
                </label>

                {/* Storefront link — only shown for existing products with a saved slug */}
                {!isCreate && slug ? (
                  <div className="grid min-w-0 grid-cols-1 gap-1.5">
                    <span className="text-sm font-medium text-foreground">
                      Storefront Link
                    </span>
                    <AdminCopyLinkButton
                      url={`${STOREFRONT_URL}/products/${slug}`}
                    />
                  </div>
                ) : null}
              </div>

              <label className="grid min-w-0 grid-cols-1 gap-1.5 text-sm font-medium text-foreground">
                Short Description
                <div className="relative">
                  <textarea
                    className={`${textareaClass} resize-none pr-12`}
                    placeholder="A short description about the product..."
                    maxLength={500}
                    value={shortDesc}
                    onChange={(event) => setShortDesc(event.target.value)}
                    disabled={!canWrite}
                  />
                  <span className="absolute bottom-2.5 right-3 text-xs text-muted-foreground font-semibold">
                    {shortDesc.length}/500
                  </span>
                </div>
              </label>

              {gstInvoicingEnabled ? (
                <div className="grid min-w-0 grid-cols-1 gap-1.5">
                  <div className="grid min-w-0 grid-cols-1 gap-4 sm:grid-cols-2">
                    <label className="grid min-w-0 grid-cols-1 gap-1.5 text-sm font-medium text-foreground">
                      GST Rate (%)
                      <input
                        type="number"
                        min={0}
                        max={100}
                        step="any"
                        className={inputClass}
                        value={gstRate}
                        onChange={(event) => setGstRate(event.target.value)}
                        disabled={!canWrite}
                      />
                    </label>
                  </div>
                  {canWrite && rateSuggestion && String(rateSuggestion.ratePercent) !== gstRate.trim() ? (
                    <div className="flex flex-wrap items-center gap-1.5 rounded-lg bg-info-soft p-2">
                      <button
                        type="button"
                        onClick={() => setGstRate(String(rateSuggestion.ratePercent))}
                        className="flex h-7 items-center gap-1.5 rounded-full border border-border bg-muted px-2.5 text-xs font-semibold transition-colors hover:bg-primary/10 hover:text-primary cursor-pointer"
                        aria-label={`Apply suggested GST rate ${rateSuggestion.ratePercent}% for HSN ${rateSuggestion.forHsn}`}
                      >
                        <Sparkles className="h-3.5 w-3.5" />
                        Apply {rateSuggestion.ratePercent}% (HSN {rateSuggestion.forHsn})
                      </button>
                      {rateSuggestion.note ? (
                        <span className="min-w-0 text-xs normal-case font-normal text-muted-foreground">
                          {rateSuggestion.note}. Verify with your CA.
                        </span>
                      ) : (
                        <span className="text-xs normal-case font-normal text-muted-foreground">
                          Per CBIC GST 2.0 schedules — verify with your CA.
                        </span>
                      )}
                    </div>
                  ) : null}
                  {(() => {
                    // Catalog prices are GST-INCLUSIVE: the invoice carves the GST out
                    // of the price, never adds it on top. Show the live breakup so the
                    // admin sees exactly what the entered price is made of.
                    const priceRupees = Number.parseFloat(
                      (isCreate ? createVariants[0]?.pricePaise ?? "" : editPrimaryPrice).trim(),
                    );
                    const rate = Number.parseFloat(gstRate.trim());
                    if (!Number.isFinite(priceRupees) || priceRupees <= 0 || !Number.isFinite(rate) || rate <= 0) {
                      return null;
                    }
                    const base = (priceRupees * 100) / (100 + rate);
                    const gst = priceRupees - base;
                    return (
                      <p className="text-xs normal-case font-normal text-muted-foreground">
                        Price is GST-inclusive: ₹{priceRupees.toFixed(2)} = base ₹{base.toFixed(2)} + GST ₹
                        {gst.toFixed(2)} ({rate}%). The invoice shows this split; customers always pay exactly the
                        price you set.
                      </p>
                    );
                  })()}
                </div>
              ) : null}

              <div
                data-admin-field-label="hsnCode"
                className={cn(
                  "grid gap-1.5",
                  getFieldError("hsnCode") && "rounded-md ring-2 ring-destructive/20",
                )}
              >
                <label className="grid gap-1.5 text-sm font-medium text-foreground">
                  HSN Code (optional)
                  <input
                    type="text"
                    inputMode="numeric"
                    pattern="[0-9]*"
                    maxLength={15}
                    placeholder="e.g. 0910 — leave blank if unsure"
                    className={inputClass}
                    value={hsnCode}
                    onChange={(event) =>
                      setHsnCode(event.target.value.replace(/\D/g, ""))
                    }
                    disabled={!canWrite}
                  />
                </label>
                {canWrite ? (
                  <div className="grid gap-1.5">
                    <button
                      type="button"
                      disabled={hsnSuggestLoading || (!name.trim() && hsnCode.trim().length < 2)}
                      onClick={() => {
                        const query = hsnCode.trim().length >= 2 ? hsnCode.trim() : name.trim();
                        if (query.length < 2) return;
                        setHsnSuggestLoading(true);
                        setHsnSuggestQueried(true);
                        void api<{
                          items: Array<{
                            code: string;
                            description: string;
                            gstRatePercent: number | null;
                            gstRateNote: string | null;
                          }>;
                        }>(
                          `/admin/products/hsn-suggestions?q=${encodeURIComponent(query.slice(0, 160))}`,
                        )
                          .then((res) => setHsnSuggestions(res.items))
                          .catch(() => setHsnSuggestions([]))
                          .finally(() => setHsnSuggestLoading(false));
                      }}
                      className="flex h-7 w-fit items-center gap-1.5 rounded-lg px-2.5 text-xs font-medium text-muted-foreground transition-colors hover:bg-muted hover:text-foreground disabled:opacity-50 cursor-pointer"
                      title="Suggests HSN codes from the product name (or the digits typed above) using the Harmonized System nomenclature"
                    >
                      <Sparkles className="h-3.5 w-3.5" />
                      {hsnSuggestLoading ? "Finding HSN codes…" : "Suggest HSN from product name"}
                    </button>
                    {hsnSuggestQueried && !hsnSuggestLoading && hsnSuggestions.length === 0 ? (
                      <p className="text-xs normal-case font-normal text-muted-foreground">
                        No matches — try typing a more generic product word (e.g. “spice”, “sweets”)
                        or the first digits of a code.
                      </p>
                    ) : null}
                    {hsnSuggestions.length > 0 ? (
                      <div className="rounded-lg bg-info-soft p-2.5">
                        <p className="mb-1.5 text-xs font-medium text-info">
                          {gstInvoicingEnabled
                            ? "Click a suggestion to fill the HSN + GST rate fields"
                            : "Click a suggestion to fill the HSN field"}
                        </p>
                        <div className="flex flex-wrap gap-1.5">
                          {hsnSuggestions.map((s) => (
                            <button
                              key={s.code}
                              type="button"
                              onClick={() => {
                                setHsnCode(s.code);
                                // One-click autofill: the suggestion carries the CBIC
                                // GST 2.0 rate for its code — fill it too (still fully
                                // editable; the qualifier note shows under the field).
                                if (gstInvoicingEnabled && s.gstRatePercent !== null) {
                                  setGstRate(String(s.gstRatePercent));
                                }
                                setHsnSuggestions([]);
                                setHsnSuggestQueried(false);
                              }}
                              className="flex max-w-full items-center gap-2 rounded-full border border-border bg-muted px-2.5 py-1 text-left text-xs transition-colors hover:bg-primary/10 hover:text-primary cursor-pointer"
                              title={s.gstRateNote ? `${s.description} — ${s.gstRateNote}` : s.description}
                            >
                              <span className="shrink-0 font-mono font-semibold">{s.code}</span>
                              <span className="min-w-0 truncate normal-case font-normal text-muted-foreground">
                                {s.description}
                              </span>
                              {gstInvoicingEnabled && s.gstRatePercent !== null ? (
                                <span className="shrink-0 rounded-full bg-info-soft px-1.5 py-0.5 text-xs font-semibold text-info">
                                  {s.gstRatePercent}% GST
                                </span>
                              ) : null}
                            </button>
                          ))}
                        </div>
                      </div>
                    ) : null}
                  </div>
                ) : null}
              </div>

              <label
                data-admin-field-label="description"
                className={cn(
                  "grid gap-1.5 text-sm font-medium text-foreground",
                  getFieldError("description") && "rounded-md ring-2 ring-destructive/20",
                )}
              >
                <span className="inline-flex flex-wrap items-baseline gap-x-1">Description <span className="text-destructive" aria-hidden>*</span></span>
                <div
                  className={`rounded-lg border bg-background overflow-hidden ${
 getFieldError("description")
                      ? "border-destructive ring-2 ring-destructive/25"
                      : "border-input"
                  }`}
                >
                  {/* Styled Editor Toolbar */}
                  <div className="flex flex-wrap items-center gap-1.5 border-b border-border/40 bg-muted/20 px-2 py-1.5">
                    <button
                      type="button"
                      className="p-1 rounded hover:bg-muted text-muted-foreground"
                      title="Bold"
                      aria-label="Bold"
                    >
                      <Bold className="h-3.5 w-3.5" />
                    </button>
                    <button
                      type="button"
                      className="p-1 rounded hover:bg-muted text-muted-foreground"
                      title="Italic"
                      aria-label="Italic"
                    >
                      <Italic className="h-3.5 w-3.5" />
                    </button>
                    <button
                      type="button"
                      className="p-1 rounded hover:bg-muted text-muted-foreground"
                      title="Underline"
                      aria-label="Underline"
                    >
                      <Underline className="h-3.5 w-3.5" />
                    </button>
                    <button
                      type="button"
                      className="p-1 rounded hover:bg-muted text-muted-foreground"
                      title="Strikethrough"
                      aria-label="Strikethrough"
                    >
                      <Strikethrough className="h-3.5 w-3.5" />
                    </button>
                    <div className="h-4 w-px bg-border/50 mx-1" />
                    <button
                      type="button"
                      className="p-1 rounded hover:bg-muted text-muted-foreground"
                      title="Align Left"
                      aria-label="Align Left"
                    >
                      <AlignLeft className="h-3.5 w-3.5" />
                    </button>
                    <div className="h-4 w-px bg-border/50 mx-1" />
                    <button
                      type="button"
                      className="p-1 rounded hover:bg-muted text-muted-foreground"
                      title="Bullet List"
                      aria-label="Bullet List"
                    >
                      <List className="h-3.5 w-3.5" />
                    </button>
                    <button
                      type="button"
                      className="p-1 rounded hover:bg-muted text-muted-foreground"
                      title="Numbered List"
                      aria-label="Numbered List"
                    >
                      <ListOrdered className="h-3.5 w-3.5" />
                    </button>
                    <button
                      type="button"
                      className="p-1 rounded hover:bg-muted text-muted-foreground"
                      title="Quote"
                      aria-label="Quote"
                    >
                      <Quote className="h-3.5 w-3.5" />
                    </button>
                    <div className="h-4 w-px bg-border/50 mx-1" />
                    <button
                      type="button"
                      className="p-1 rounded hover:bg-muted text-muted-foreground"
                      title="Link"
                      aria-label="Link"
                    >
                      <Link2 className="h-3.5 w-3.5" />
                    </button>
                    <button
                      type="button"
                      className="p-1 rounded hover:bg-muted text-muted-foreground"
                      title="Image"
                      aria-label="Image"
                    >
                      <ImageIcon className="h-3.5 w-3.5" />
                    </button>
                    <button
                      type="button"
                      className="p-1 rounded hover:bg-muted text-muted-foreground ml-auto"
                      title="Expand"
                      aria-label="Expand"
                    >
                      <Maximize2 className="h-3.5 w-3.5" />
                    </button>
                  </div>
                  <div className="relative">
                    <textarea
                      data-admin-field="description"
                      aria-invalid={Boolean(getFieldError("description"))}
                      className="min-h-[140px] w-full border-none bg-transparent px-3 py-2.5 text-sm text-foreground focus:ring-0 resize-none pr-12"
                      placeholder="Write a detailed description about the product..."
                      maxLength={5000}
                      value={description}
                      onChange={(event) => {
                        clearFieldError("description");
                        setDescription(event.target.value);
                      }}
                      disabled={!canWrite}
                    />
                    <span className="absolute bottom-2.5 right-3 text-xs text-muted-foreground font-semibold">
                      {description.length}/5000
                    </span>
                  </div>
                </div>
                {getFieldError("description") ? (
                  <span className="text-xs font-semibold normal-case text-destructive">
                    {getFieldError("description")}
                  </span>
                ) : null}
              </label>
            </div>

            {/* Pricing & Inventory Section */}
            <div
              data-admin-field-label="variants"
              id="section-pricing"
              className={cn(
                "rounded-2xl border bg-card p-5 flex flex-col gap-4",
                pricingSectionHasError
                  ? "border-destructive ring-2 ring-destructive/20"
                  : "border-border",
              )}
            >
              <div className="flex flex-col gap-0.5">
                <h3 className="flex items-center gap-2 text-sm font-semibold text-foreground">
                  <IndianRupee className="h-4 w-4 text-muted-foreground" />
                  Pricing & Inventory
                </h3>
                <p className="text-xs text-muted-foreground">
                  {deliveryEnabled
                    ? "Price, stock and shipping dimensions for the primary variant."
                    : "Price, stock and weight for the primary variant."}
                </p>
              </div>
              {getFieldError("variants") ? (
                <p className="text-xs font-medium text-destructive" role="alert">
                  {getFieldError("variants")}
                </p>
              ) : null}

              <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 xl:grid-cols-3">
                <label
                  data-admin-field-label="price"
                  className={cn(
                    "grid gap-1.5 text-sm font-medium text-foreground",
                    getFieldError("price") && "rounded-md ring-2 ring-destructive/20",
                  )}
                >
                  <span className="inline-flex flex-wrap items-baseline gap-x-1">Price <span className="text-destructive" aria-hidden>*</span></span>
                  <div className="relative flex items-center">
                    <span className="absolute left-3 text-muted-foreground font-medium text-sm">
                      ₹
                    </span>
                    <input
                      data-admin-field="price"
                      aria-invalid={Boolean(getFieldError("price"))}
                      className={cn(fieldClassName("price", inputClass), "pl-7")}
                      placeholder="0.00"
                      value={
                        isCreate
                          ? createVariants[0]?.pricePaise || ""
                          : editPrimaryPrice
                      }
                      onChange={(event) => {
                        if (isCreate) {
                          updateFirstVariant("pricePaise", event.target.value);
                        } else {
                          clearFieldError("price");
                          setEditPrimaryPrice(event.target.value);
                        }
                      }}
                      disabled={!canWrite}
                    />
                  </div>
                  {getFieldError("price") ? (
                    <span className="text-xs font-semibold normal-case text-destructive">
                      {getFieldError("price")}
                    </span>
                  ) : null}
                </label>

                <label className="grid min-w-0 grid-cols-1 gap-1.5 text-sm font-medium text-foreground">
                  <span className="flex items-center gap-1">
                    <span className="inline-flex flex-wrap items-center gap-x-1">
                      Compare-at price
                      <span className="font-normal text-muted-foreground">(optional)</span>
                      <span title="Original price before discount. Leave blank if there is no discount; must be higher than the price.">
                        <HelpCircle className="size-3.5 cursor-help text-muted-foreground" aria-hidden />
                      </span>
                    </span>
                  </span>
                  <div className="relative flex items-center">
                    <span className="absolute left-3 text-muted-foreground font-medium text-sm">
                      ₹
                    </span>
                    <input
                      className={`${inputClass} pl-7`}
                      placeholder="0.00"
                      value={
                        isCreate
                          ? createVariants[0]?.compareAtPricePaise || ""
                          : editPrimaryCompareAtPrice
                      }
                      onChange={(event) => {
                        if (isCreate) {
                          updateFirstVariant(
                            "compareAtPricePaise",
                            event.target.value,
                          );
                        } else {
                          setEditPrimaryCompareAtPrice(event.target.value);
                        }
                      }}
                      disabled={!canWrite}
                    />
                  </div>
                </label>
              </div>

              <div className="grid grid-cols-1 items-center gap-4 sm:grid-cols-2 xl:grid-cols-3">
                <label className="grid min-w-0 grid-cols-1 gap-1.5 text-sm font-medium text-foreground">
                  <span className="flex items-center gap-1">
                    Weight (g) {weightRequired ? <span className="text-destructive">*</span> : null}
                    <span
                      title={
                        deliveryEnabled
                          ? "Net weight of one unit in grams. Used for shipping rates AND for the quantity printed on the invoice — a 500 g pack bills as 0.5 kg."
                          : "Optional. Net weight of one unit in grams, used for the quantity printed on the invoice — a 500 g pack bills as 0.5 kg."
                      }
                    >
                      <HelpCircle className="h-3.5 w-3.5 text-muted-foreground/60 cursor-help" />
                    </span>
                  </span>
                  <input
                    data-admin-field="weightGrams"
                    aria-invalid={Boolean(getFieldError("weightGrams"))}
                    className={fieldClassName("weightGrams", inputClass)}
                    type="number"
                    min="1"
                    placeholder="e.g. 500"
                    value={
                      isCreate
                        ? createVariants[0]?.weightGrams || ""
                        : editPrimaryWeight
                    }
                    onChange={(event) => {
                      if (isCreate) {
                        updateFirstVariant("weightGrams", event.target.value);
                      } else {
                        setEditPrimaryWeight(event.target.value);
                      }
                    }}
                    disabled={!canWrite}
                  />
                </label>
                {deliveryEnabled ? (
                <>
                <label className="grid min-w-0 grid-cols-1 gap-1.5 text-sm font-medium text-foreground">
                  Box Length (cm)
                  <input
                    className={`${inputClass} `}
                    type="number"
                    min="1"
                    placeholder="15"
                    value={
                      isCreate
                        ? createVariants[0]?.packageLengthCm || ""
                        : editPrimaryLength
                    }
                    onChange={(event) => {
                      if (isCreate) {
                        updateFirstVariant("packageLengthCm", event.target.value);
                      } else {
                        setEditPrimaryLength(event.target.value);
                      }
                    }}
                    disabled={!canWrite}
                  />
                </label>
                <label className="grid min-w-0 grid-cols-1 gap-1.5 text-sm font-medium text-foreground">
                  Box Width (cm)
                  <input
                    className={`${inputClass} `}
                    type="number"
                    min="1"
                    placeholder="15"
                    value={
                      isCreate
                        ? createVariants[0]?.packageWidthCm || ""
                        : editPrimaryWidth
                    }
                    onChange={(event) => {
                      if (isCreate) {
                        updateFirstVariant("packageWidthCm", event.target.value);
                      } else {
                        setEditPrimaryWidth(event.target.value);
                      }
                    }}
                    disabled={!canWrite}
                  />
                </label>
                <label className="grid min-w-0 grid-cols-1 gap-1.5 text-sm font-medium text-foreground">
                  Box Height (cm)
                  <input
                    className={`${inputClass} `}
                    type="number"
                    min="1"
                    placeholder="10"
                    value={
                      isCreate
                        ? createVariants[0]?.packageHeightCm || ""
                        : editPrimaryHeight
                    }
                    onChange={(event) => {
                      if (isCreate) {
                        updateFirstVariant("packageHeightCm", event.target.value);
                      } else {
                        setEditPrimaryHeight(event.target.value);
                      }
                    }}
                    disabled={!canWrite}
                  />
                </label>
                <label className="flex items-center gap-2 text-sm font-medium text-foreground sm:col-span-2">
                  <input
                    type="checkbox"
                    className="h-4 w-4 rounded-sm border-input"
                    checked={
                      isCreate
                        ? createVariants[0]?.keepUpright ?? false
                        : editPrimaryKeepUpright
                    }
                    onChange={(event) => {
                      if (isCreate) {
                        updateFirstVariant("keepUpright", event.target.checked);
                      } else {
                        setEditPrimaryKeepUpright(event.target.checked);
                      }
                    }}
                    disabled={!canWrite}
                  />
                  Keep upright (fragile / this-side-up)
                </label>
                </>
                ) : null}
                {isCreate ? (
                  <label className="grid min-w-0 grid-cols-1 gap-1.5 text-sm font-medium text-foreground">
                    Opening Stock
                    <input
                      className={`${inputClass} `}
                      type="text"
                      inputMode="numeric"
                      placeholder="Leave blank for 0"
                      aria-label="Opening stock quantity"
                      value={createVariants[0]?.initialQuantity || ""}
                      onChange={(event) =>
                        updateFirstVariant("initialQuantity", event.target.value)
                      }
                      disabled={!canWrite}
                    />
                    <span className="text-xs text-muted-foreground">
                      Whole number. Blank means 0 — the variant is created unsellable until you
                      stock it in Inventory.
                    </span>
                  </label>
                ) : (
                  // Not an input: stock is adjusted on the Inventory screen (so every
                  // change lands in the adjustment ledger). It is shown read-only here
                  // because a merchant editing a product needs to see current stock —
                  // the old disabled, blank, required-marked box showed nothing.
                  <div className="grid min-w-0 grid-cols-1 gap-1.5 text-sm font-medium text-foreground">
                    <span>Stock Quantity</span>
                    <p className="text-sm text-muted-foreground" aria-live="polite">
                      {primaryVariantStock ? (
                        <span className="font-semibold tabular-nums text-foreground">
                          {primaryVariantStock.quantity} on hand
                        </span>
                      ) : primaryVariantStock === null ? (
                        // Distinct from "0 on hand": no inventory row exists yet.
                        "Not stocked yet — no inventory record"
                      ) : (
                        "Loading current stock…"
                      )}
                    </p>
                    <Link
                      href="/admin/inventory"
                      className="inline-flex min-h-11 items-center text-xs font-medium text-primary underline-offset-4 hover:underline"
                    >
                      Adjust stock in Inventory
                    </Link>
                  </div>
                )}

                <label className="grid min-w-0 grid-cols-1 gap-1.5 text-sm font-medium text-foreground">
                  Low Stock Threshold
                  <input
                    className={fieldClassName("lowStockThreshold", `${inputClass} `)}
                    type="number"
                    min="0"
                    step="1"
                    inputMode="numeric"
                    data-admin-field="lowStockThreshold"
                    aria-label="Low stock threshold"
                    placeholder={
                      thresholdDisplay?.kind === "mixed"
                        ? `Varies by variant (${thresholdDisplay.values.join(", ")})`
                        : thresholdDisplay?.kind === "unstocked"
                          ? "Store default (not stocked yet)"
                          : "10"
                    }
                    value={lowStockThreshold}
                    onChange={(event) => {
                      setThresholdTouched(true);
                      clearFieldError("lowStockThreshold");
                      setLowStockThreshold(event.target.value);
                    }}
                    disabled={!canWrite}
                  />
                  {getFieldError("lowStockThreshold") ? (
                    <span className="text-xs text-destructive">
                      {getFieldError("lowStockThreshold")}
                    </span>
                  ) : null}
                  {!isCreate && thresholdDisplay?.kind === "mixed" ? (
                    <span className="text-xs text-muted-foreground">
                      This product&apos;s variants use different thresholds (
                      {thresholdDisplay.values.join(", ")}). Typing a value here replaces all of
                      them; leaving it blank keeps them as they are.
                    </span>
                  ) : null}
                  {!isCreate && thresholdDisplay?.kind === "unstocked" ? (
                    <span className="text-xs text-muted-foreground">
                      No variant has an inventory record yet, so the store default applies. Type a
                      value to set one for every variant.
                    </span>
                  ) : null}
                </label>
              </div>
            </div>

            {/* Product Images Section */}
            <div id="section-images" className="rounded-2xl border border-border bg-card p-5 flex flex-col gap-4">
              <div className="flex flex-col gap-0.5">
                <h3 className="flex items-center gap-2 text-sm font-semibold text-foreground">
                  <ImageIcon className="h-4 w-4 text-muted-foreground" />
                  Product Images
                </h3>
                <p className="text-xs text-muted-foreground">
                  Upload high-quality images of your product. You can drag and
                  drop or click to browse.
                </p>
              </div>

              <div className="grid grid-cols-2 gap-4 sm:grid-cols-5">
                {/* Upload Box Component — at the image limit the dropzone would
                    render a "Browse Files" affordance whose <input> is disabled,
                    so clicks silently do nothing. Show an explicit limit state
                    instead so the dead click is never presented. */}
                {atImageLimit ? (
                  <div className="relative flex flex-col items-center justify-center border-2 border-dashed border-border/40 rounded-xl bg-muted/5 p-4 text-center min-h-[120px]">
                    <UploadCloud className="h-6 w-6 text-muted-foreground/50 mb-1.5" />
                    <span className="text-xs font-bold text-muted-foreground">
                      Maximum {MAX_PRODUCT_IMAGES} images
                    </span>
                    <span className="text-xs text-muted-foreground mt-0.5 font-medium">
                      Remove one to add more
                    </span>
                  </div>
                ) : (
                  <div className="relative flex flex-col items-center justify-center border-2 border-dashed border-border hover:border-primary/50 rounded-xl bg-muted/30 p-4 transition-colors cursor-pointer group text-center min-h-[120px]">
                    <input
                      type="file"
                      accept={PRODUCT_IMAGE_ACCEPT}
                      multiple
                      className="absolute inset-0 opacity-0 cursor-pointer"
                      disabled={saving}
                      onChange={(event) => {
                        if (isCreate) {
                          handleCreateImageUpload(event);
                        } else {
                          const selected = event.target.files
                            ? Array.from(event.target.files)
                            : [];
                          if (selected.length > 0)
                            void uploadImageFiles(selected);
                        }
                      }}
                    />
                    <UploadCloud className="h-6 w-6 text-muted-foreground group-hover:text-primary transition-colors mb-1.5" />
                    <span className="text-xs font-bold text-muted-foreground group-hover:text-foreground">
                      Drag & drop here
                    </span>
                    <span className="text-xs text-muted-foreground mt-0.5 font-medium">
                      or{" "}
                      <span className="text-primary underline font-semibold">
                        Browse Files
                      </span>
                    </span>
                  </div>
                )}

                {/* Rendered Uploaded Images */}
                {isCreate
                  ? createImageFiles.map((entry, index) => (
                      <div
                        key={index}
                        className="relative aspect-square rounded-xl overflow-hidden border border-border group"
                      >
                        <Image
                          src={entry.previewUrl}
                          alt={entry.altText}
                          fill
                          sizes="(max-width: 640px) 50vw, 200px"
                          unoptimized
                          className="object-cover"
                        />
                        {index === 0 && (
                          <span className="absolute top-2 left-2 bg-primary text-xs font-bold text-primary-foreground px-2 py-0.5 rounded-full shadow-sm">
                            Primary
                          </span>
                        )}
                        <button
                          type="button"
                          onClick={() => {
                            URL.revokeObjectURL(entry.previewUrl);
                            setCreateImageFiles((prev) =>
                              prev.filter((_, i) => i !== index),
                            );
                          }}
                          aria-label="Remove image"
                          className="absolute top-2 right-2 flex h-6 w-6 items-center justify-center rounded-full bg-black/60 text-white transition-colors hover:bg-black/80"
                        >
                          <X className="h-3 w-3" />
                        </button>
                      </div>
                    ))
                  : [...(product?.images || [])]
                      .sort((a, b) => a.sortOrder - b.sortOrder)
                      .map((image, index) => (
                        <div
                          key={image.id}
                          className="relative aspect-square rounded-xl overflow-hidden border border-border group"
                        >
                          <Image
                            src={resolveProductImageUrl(image.url)}
                            alt={image.altText}
                            fill
                            sizes="(max-width: 640px) 50vw, 200px"
                            className="object-cover"
                          />
                          {index === 0 && (
                            <span className="absolute top-2 left-2 bg-primary text-xs font-bold text-primary-foreground px-2 py-0.5 rounded-full shadow-sm z-10">
                              Primary
                            </span>
                          )}
                          {canWrite && (
                            <div className="absolute inset-0 bg-black/40 opacity-0 group-hover:opacity-100 group-focus-within:opacity-100 transition-opacity flex items-center justify-center gap-1.5 z-10">
                              <button
                                type="button"
                                onClick={() => void moveImage(image, -1)}
                                className="h-6 w-6 rounded bg-black/70 text-white flex items-center justify-center text-xs hover:bg-black/90 font-bold"
                                title="Move Left"
                      aria-label="Move Left"
                              >
                                ←
                              </button>
                              <button
                                type="button"
                                onClick={() => void moveImage(image, 1)}
                                className="h-6 w-6 rounded bg-black/70 text-white flex items-center justify-center text-xs hover:bg-black/90 font-bold"
                                title="Move Right"
                      aria-label="Move Right"
                              >
                                →
                              </button>
                              <button
                                type="button"
                                onClick={() => void removeImage(image.id)}
                                className="h-6 w-6 rounded bg-destructive text-white flex items-center justify-center text-xs hover:bg-destructive"
                                title="Remove"
                      aria-label="Remove"
                              >
                                <X className="h-3.5 w-3.5" />
                              </button>
                            </div>
                          )}
                        </div>
                      ))}

                {/* Add more placeholder dashed box — hidden at the image limit
                    (its <input> would be disabled, i.e. a silent dead click). */}
                {!atImageLimit &&
                  (isCreate
                    ? createImageFiles.length
                    : product?.images?.length || 0) > 0 && (
                  <div className="relative flex flex-col items-center justify-center border border-dashed border-border/60 rounded-xl bg-muted/5 hover:bg-muted/10 transition-colors text-center aspect-square cursor-pointer">
                    <input
                      type="file"
                      accept={PRODUCT_IMAGE_ACCEPT}
                      multiple
                      className="absolute inset-0 opacity-0 cursor-pointer"
                      disabled={saving}
                      onChange={(event) => {
                        if (isCreate) {
                          handleCreateImageUpload(event);
                        } else {
                          const selected = event.target.files
                            ? Array.from(event.target.files)
                            : [];
                          if (selected.length > 0)
                            void uploadImageFiles(selected);
                        }
                      }}
                    />
                    <Plus className="h-5 w-5 text-muted-foreground mb-1" />
                    <span className="text-xs font-bold text-muted-foreground">
                      Add more
                    </span>
                  </div>
                )}
              </div>
              <span className="text-xs text-muted-foreground font-semibold mt-1 block">
                Upload up to {MAX_PRODUCT_IMAGES} images. Recommended size:
                1200x1200px. Max file size: 5MB each.
              </span>

              {canWrite && !isCreate && (
                <details className="text-xs font-semibold mt-2 text-muted-foreground cursor-pointer select-none">
                  <summary className="hover:text-foreground">
                    Or add external image via HTTPS URL
                  </summary>
                  <div className="mt-2.5 flex gap-2">
                    <input
                      className={`${inputClass} text-xs flex-1`}
                      placeholder="https://example.com/banana.jpg"
                      value={newImage.url}
                      onChange={(e) =>
                        setNewImage({ ...newImage, url: e.target.value })
                      }
                    />
                    <Button
                      variant="outline"
                      size="lg"
                      disabled={saving}
                      onClick={() => void addImageByUrl()}
                      className="px-4"
                    >
                      Add URL
                    </Button>
                  </div>
                </details>
              )}
            </div>

            {/* Variants table for edit mode so we don't lose variant editing capability */}
            {!isCreate && product && (
              <div id="section-variants" className="rounded-2xl border border-border bg-card p-5 flex flex-col gap-4">
                <h3 className="flex items-center gap-2 text-sm font-semibold text-foreground">
                  <Layers className="h-4 w-4 text-muted-foreground" />
                  Manage All Product Variants
                </h3>
                {canWrite ? (
                  <p className="-mt-1 text-xs text-muted-foreground">
                    Drag the{" "}
                    <GripVertical className="inline h-3.5 w-3.5 align-text-bottom" />{" "}
                    handle to reorder variants. This order is saved and used everywhere
                    they appear — the product page and product cards.
                  </p>
                ) : null}
                <AdminTableScroll className="rounded-lg border border-border">
                  <table
                    className={cn(
                      "w-full text-left text-sm",
                      deliveryEnabled ? "min-w-[1220px]" : "min-w-4xl",
                    )}
                  >
                    <thead className="sticky top-0 z-10 border-b border-border bg-card text-xs font-semibold text-muted-foreground uppercase tracking-wide">
                      <tr>
                        <th className="w-8 px-2 py-3" aria-label="Reorder" />
                        <th className="px-3 py-3">SKU</th>
                        <th className="px-3 py-3">Name</th>
                        <th className="px-3 py-3 text-right">Price (₹)</th>
                        <th className="px-3 py-3 text-right">Cmp. At (₹)</th>
                        <th className="px-3 py-3 text-right">Weight (g)</th>
                        {deliveryEnabled ? (
                          <>
                        <th className="px-3 py-3 text-right">L (cm)</th>
                        <th className="px-3 py-3 text-right">W (cm)</th>
                        <th className="px-3 py-3 text-right">H (cm)</th>
                        <th className="px-3 py-3">Upright</th>
                          </>
                        ) : null}
                        <th className="px-3 py-3">Active</th>
                        <th className="px-3 py-3 text-right">Actions</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-border/40">
                      {product.variants.map((variant) => (
                        <VariantEditRow
                          showDeliveryFields={deliveryEnabled}
                          key={variant.id}
                          variant={variant}
                          canWrite={canWrite}
                          saving={saving}
                          onSave={(draft) => void saveVariant(variant, draft)}
                          onDelete={() => void removeVariant(variant.id)}
                          canDelete={product.variants.length > 1}
                          onReorder={(draggedId) =>
                            void reorderVariants(draggedId, variant.id)
                          }
                        />
                      ))}
                    </tbody>
                  </table>
                </AdminTableScroll>
                {canWrite ? (
                  <div className="mt-4 grid grid-cols-1 items-center gap-3 rounded-lg border border-dashed border-border bg-muted/30 p-4 sm:grid-cols-2 md:grid-cols-6">
                    <input
                      className={`${inputClass} font-mono`}
                      placeholder="New SKU"
                      value={newVariant.sku}
                      onChange={(event) =>
                        setNewVariant({
                          ...newVariant,
                          sku: event.target.value,
                        })
                      }
                    />
                    <input
                      className={`${inputClass} `}
                      placeholder="Variant Name"
                      value={newVariant.name}
                      onChange={(event) =>
                        setNewVariant({
                          ...newVariant,
                          name: event.target.value,
                        })
                      }
                    />
                    <div className="relative flex items-center">
                      <span className="absolute left-3 text-muted-foreground font-medium text-sm">
                        ₹
                      </span>
                      <input
                        className={`${inputClass} pl-7`}
                        placeholder="Price"
                        value={newVariant.pricePaise}
                        onChange={(event) =>
                          setNewVariant({
                            ...newVariant,
                            pricePaise: event.target.value,
                          })
                        }
                      />
                    </div>
                    <div className="relative flex items-center">
                      <span className="absolute left-3 text-muted-foreground font-medium text-sm">
                        ₹
                      </span>
                      <input
                        className={`${inputClass} pl-7`}
                        placeholder="Compare-at"
                        value={newVariant.compareAtPricePaise}
                        onChange={(event) =>
                          setNewVariant({
                            ...newVariant,
                            compareAtPricePaise: event.target.value,
                          })
                        }
                      />
                    </div>
                    <input
                      className={`${inputClass} `}
                      type="number"
                      min="1"
                      placeholder="Weight (g)"
                      value={newVariant.weightGrams}
                      onChange={(event) =>
                        setNewVariant({
                          ...newVariant,
                          weightGrams: event.target.value,
                        })
                      }
                    />
                    {deliveryEnabled ? (
                    <>
                    <input
                      className={`${inputClass} `}
                      type="number"
                      min="1"
                      placeholder="Box Length (cm)"
                      value={newVariant.packageLengthCm}
                      onChange={(event) =>
                        setNewVariant({
                          ...newVariant,
                          packageLengthCm: event.target.value,
                        })
                      }
                    />
                    <input
                      className={`${inputClass} `}
                      type="number"
                      min="1"
                      placeholder="Box Width (cm)"
                      value={newVariant.packageWidthCm}
                      onChange={(event) =>
                        setNewVariant({
                          ...newVariant,
                          packageWidthCm: event.target.value,
                        })
                      }
                    />
                    <input
                      className={`${inputClass} `}
                      type="number"
                      min="1"
                      placeholder="Box Height (cm)"
                      value={newVariant.packageHeightCm}
                      onChange={(event) =>
                        setNewVariant({
                          ...newVariant,
                          packageHeightCm: event.target.value,
                        })
                      }
                    />
                    </>
                    ) : null}
                    {/* Opening stock. Without this the variant was created with
                        quantity 0 and the merchant had to go to Inventory and
                        stock it in a second step; the create endpoint has always
                        accepted `quantity`, the form just never sent it. */}
                    <input
                      className={`${inputClass} `}
                      type="number"
                      min="0"
                      step="1"
                      inputMode="numeric"
                      aria-label="Opening stock quantity"
                      title="Whole number. Blank means 0 — stock it later in Inventory."
                      placeholder="Opening stock (blank = 0)"
                      value={newVariant.initialQuantity}
                      onChange={(event) =>
                        setNewVariant({
                          ...newVariant,
                          initialQuantity: event.target.value,
                        })
                      }
                    />
                    {deliveryEnabled ? (
                    <label className="flex items-center gap-2 text-xs font-medium text-muted-foreground">
                      <input
                        type="checkbox"
                        className="h-4 w-4 rounded-sm border-input"
                        checked={newVariant.keepUpright}
                        onChange={(event) =>
                          setNewVariant({
                            ...newVariant,
                            keepUpright: event.target.checked,
                          })
                        }
                      />
                      Keep upright (fragile / this-side-up)
                    </label>
                    ) : null}
                    <Button
                      size="lg"
                      disabled={saving}
                      onClick={() => void addVariant()}
                      className="px-4"
                    >
                      <Plus className="h-4 w-4" />
                      Add Variant
                    </Button>
                  </div>
                ) : null}
              </div>
            )}
          </div>

          {/* Right Column - 1/3 Width */}
          <div className="flex min-w-0 flex-col gap-6 lg:col-span-1">
            {/* Publish Control Card */}
            <div id="section-publish" className="rounded-2xl border border-border bg-card p-5 flex flex-col gap-4">
              <div className="flex items-center justify-between border-b border-border pb-2.5">
                <h3 className="flex items-center gap-2 text-sm font-semibold text-foreground">
                  <Rocket className="h-4 w-4 text-muted-foreground" />
                  Publish
                </h3>
                <ChevronDown className="h-4 w-4 text-muted-foreground" />
              </div>

              <div className="flex flex-col gap-4 text-sm font-semibold">
                <label className="grid min-w-0 grid-cols-1 gap-1 text-muted-foreground">
                  Status
                  <select
                    className={`${inputClass} mt-1.5 font-bold`}
                    value={status}
                    onChange={(e) => setStatus(e.target.value)}
                    disabled={!canWrite}
                  >
                    <option value="Draft">Draft</option>
                    <option value="Active">Active</option>
                  </select>
                </label>

                <div className="flex items-center justify-between">
                  <span className="text-sm font-medium text-foreground">
                    Featured
                  </span>
                  <button
                    type="button"
                    role="switch"
                    aria-checked={isFeatured}
                    onClick={() => setIsFeatured(!isFeatured)}
                    disabled={!canWrite}
                    className={`relative inline-flex h-6 w-11 shrink-0 cursor-pointer rounded-full border-2 border-transparent transition-colors duration-200 ease-in-out focus:outline-none ${
 isFeatured ? "bg-success" : "bg-muted-foreground/30"
                    }`}
                  >
                    <span
                      aria-hidden="true"
                      className={`pointer-events-none inline-block h-5 w-5 transform rounded-full bg-white shadow ring-0 transition duration-200 ease-in-out ${
 isFeatured ? "translate-x-5" : "translate-x-0"
                      }`}
                    />
                  </button>
                </div>

                {/* Local delivery only. Restricts the product to the store's whitelisted
                    pincodes and keeps it away from Delhivery/Shiprocket entirely. */}
                {deliveryEnabled ? (
                <div className="flex flex-col gap-2">
                  <div className="flex items-center justify-between">
                    <span className="text-sm font-medium text-foreground">
                      Local delivery only
                    </span>
                    <button
                      type="button"
                      role="switch"
                      aria-checked={isLocalDeliveryOnly}
                      aria-label="Toggle local delivery only"
                      onClick={() => setIsLocalDeliveryOnly(!isLocalDeliveryOnly)}
                      disabled={!canWrite}
                      className={`relative inline-flex h-6 w-11 shrink-0 cursor-pointer rounded-full border-2 border-transparent transition-colors duration-200 ease-in-out focus:outline-none ${
 isLocalDeliveryOnly ? "bg-info" : "bg-muted-foreground/30"
                      }`}
                    >
                      <span
                        aria-hidden="true"
                        className={`pointer-events-none inline-block h-5 w-5 transform rounded-full bg-white shadow ring-0 transition duration-200 ease-in-out ${
 isLocalDeliveryOnly ? "translate-x-5" : "translate-x-0"
                        }`}
                      />
                    </button>
                  </div>
                  {isLocalDeliveryOnly && (
                    <p className="rounded-lg border border-info-soft bg-info-soft p-3 text-xs font-medium text-info ">
                      Delivered by you, never by a courier. Customers can only buy this to
                      pincodes on your local delivery whitelist. If their cart also has
                      courier items, checkout places two separate orders.
                    </p>
                  )}
                </div>
                ) : null}

                {/* Status helper banner */}
                <div
                  className={`rounded-xl border p-3 flex items-center gap-2 text-xs font-semibold ${
 status === "Active"
                      ? "bg-success/10 border-success/30 text-success"
                      : "bg-warning-soft border-warning-soft text-warning"
                  }`}
                >
                  <Check className="h-4 w-4 shrink-0" />
                  <span>
                    {status === "Active"
                      ? "Product is live and visible on the storefront"
                      : "Product is a draft and hidden from the storefront"}
                  </span>
                </div>
              </div>
            </div>

            {/* Product Live Preview Card */}
            <div className="rounded-2xl border border-border bg-card p-5 flex flex-col gap-4">
              <h3 className="flex items-center gap-2 text-sm font-semibold text-foreground">
                <Eye className="h-4 w-4 text-muted-foreground" />
                Product Preview
              </h3>

              <div className="rounded-xl border border-border/40 bg-background overflow-hidden shadow-sm flex items-center p-3 gap-4">
                <div className="relative h-20 w-20 shrink-0 rounded-lg overflow-hidden border border-border/40 bg-muted/10">
                  {isCreate ? (
                    createImageFiles[0]?.previewUrl ? (
                      <Image
                        src={createImageFiles[0].previewUrl}
                        alt={name}
                        fill
                        sizes="80px"
                        unoptimized
                        className="object-cover"
                      />
                    ) : (
                      <div className="h-full w-full flex items-center justify-center text-xs text-muted-foreground font-semibold">
                        No Image
                      </div>
                    )
                  ) : product?.images[0]?.url ? (
                    <Image
                      src={resolveProductImageUrl(product.images[0].url)}
                      alt={name}
                      fill
                      sizes="80px"
                      className="object-cover"
                    />
                  ) : (
                    <div className="h-full w-full flex items-center justify-center text-xs text-muted-foreground font-semibold">
                      No Image
                    </div>
                  )}
                </div>
                <div className="min-w-0 flex-1">
                  <h4 className="font-semibold text-foreground text-sm truncate">
                    {name || "Banana Bunch"}
                  </h4>
                  <p className="font-bold text-foreground text-sm mt-0.5">
                    ₹
                    {isCreate
                      ? createVariants[0]?.pricePaise
                        ? Number(createVariants[0].pricePaise).toFixed(2)
                        : "0.00"
                      : product?.variants[0]?.price
                        ? (product.variants[0].price / 100).toFixed(2)
                        : "0.00"}
                  </p>

                  <p className="text-xs text-muted-foreground mt-1 line-clamp-2 leading-tight">
                    {shortDesc ||
                      description.slice(0, 100) ||
                      "No description yet."}
                  </p>
                </div>
              </div>
            </div>

            {/* Summary Information Card */}
            <div className="rounded-2xl border border-border bg-card p-5 flex flex-col gap-4">
              <h3 className="flex items-center gap-2 text-sm font-semibold text-foreground">
                <ClipboardList className="h-4 w-4 text-muted-foreground" />
                Summary
              </h3>

              <div className="flex flex-col gap-3.5 text-xs font-bold text-muted-foreground">
                <div className="flex items-center justify-between border-b border-border/10 pb-1.5">
                  <span>Status</span>
                  <Badge variant={status === "Active" ? "success" : "warning"} dot>
                    {status}
                  </Badge>
                </div>

                <div className="flex items-center justify-between border-b border-border/10 pb-1.5">
                  <span>Category</span>
                  <span className="text-foreground">{activeCategoryName}</span>
                </div>

                <div className="flex items-center justify-between border-b border-border/10 pb-1.5">
                  <span>Featured</span>
                  <Badge variant={isFeatured ? "success" : "default"}>
                    {isFeatured ? "Yes" : "No"}
                  </Badge>
                </div>

                {deliveryEnabled ? (
                <div className="flex items-center justify-between border-b border-border/10 pb-1.5">
                  <span>Delivery</span>
                  <Badge variant={isLocalDeliveryOnly ? "info" : "default"}>
                    {isLocalDeliveryOnly ? "Local only" : "Courier"}
                  </Badge>
                </div>
                ) : null}

                <div className="flex items-center justify-between border-b border-border/10 pb-1.5">
                  <span>Tags</span>
                  <span className="text-foreground truncate max-w-[160px]">
                    {tagsText || "—"}
                  </span>
                </div>

                <div className="flex items-center justify-between border-b border-border/10 pb-1.5">
                  <span>Variants</span>
                  <span className="text-foreground">
                    {isCreate
                      ? `${createVariants.length} draft`
                      : `${product?.variants.length ?? 0} variant${(product?.variants.length ?? 0) !== 1 ? "s" : ""}`}
                  </span>
                </div>

                <div className="flex items-center justify-between pb-0">
                  <span>Images</span>
                  <span className="text-foreground">
                    {isCreate
                      ? createImageFiles.length
                      : (product?.images.length ?? 0)}
                  </span>
                </div>
              </div>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

function VariantEditRow({
  variant,
  canWrite,
  saving,
  onSave,
  onDelete,
  canDelete,
  showDeliveryFields,
  onReorder,
}: {
  variant: AdminProductVariant;
  /** Box size and "keep upright" columns; hidden while the store does not deliver. */
  showDeliveryFields: boolean;
  canWrite: boolean;
  saving: boolean;
  onSave: (draft: VariantDraft) => void;
  onDelete: () => void;
  canDelete: boolean;
  onReorder: (draggedId: string) => void;
}) {
  const [dragOver, setDragOver] = useState(false);
  const [draft, setDraft] = useState<VariantDraft>({
    sku: variant.sku,
    name: variant.name,
    pricePaise: String(variant.price / 100),
    compareAtPricePaise:
      variant.compareAtPrice != null && variant.compareAtPrice > 0
        ? String(variant.compareAtPrice / 100)
        : "",
    weightGrams:
      variant.weight !== null ? String(variant.weight) : "",
    packageLengthCm:
      variant.packageLengthCm !== null ? String(variant.packageLengthCm) : "",
    packageWidthCm:
      variant.packageWidthCm !== null ? String(variant.packageWidthCm) : "",
    packageHeightCm:
      variant.packageHeightCm !== null ? String(variant.packageHeightCm) : "",
    keepUpright: variant.keepUpright === true,
    initialQuantity: "",
    isActive: variant.isActive,
  });

  // Re-seed only when the variant's own values actually changed on the server.
  // Keying this on `variant` (object identity) meant every refetch — including
  // ones caused by saving a *different* variant or an image — reset this row,
  // discarding edits the merchant had typed but not yet saved.
  const signature = variantFieldSignature(variant);
  const seededSignatureRef = useRef(signature);
  useEffect(() => {
    if (seededSignatureRef.current === signature) return;
    seededSignatureRef.current = signature;
    setDraft({
      sku: variant.sku,
      name: variant.name,
      pricePaise: String(variant.price / 100),
      compareAtPricePaise:
        variant.compareAtPrice != null && variant.compareAtPrice > 0
          ? String(variant.compareAtPrice / 100)
          : "",
      weightGrams:
        variant.weight !== null ? String(variant.weight) : "",
      packageLengthCm:
        variant.packageLengthCm !== null ? String(variant.packageLengthCm) : "",
      packageWidthCm:
        variant.packageWidthCm !== null ? String(variant.packageWidthCm) : "",
      packageHeightCm:
        variant.packageHeightCm !== null ? String(variant.packageHeightCm) : "",
      keepUpright: variant.keepUpright === true,
      initialQuantity: "",
      isActive: variant.isActive,
    });
  }, [variant, signature]);

  return (
    <tr
      className={cn(
        "border-b border-border transition-colors last:border-0 hover:bg-muted/40",
        dragOver && "bg-primary/5",
      )}
      onDragOver={(event) => {
        if (!canWrite) return;
        event.preventDefault();
        event.dataTransfer.dropEffect = "move";
        setDragOver(true);
      }}
      onDragLeave={() => setDragOver(false)}
      onDrop={(event) => {
        setDragOver(false);
        if (!canWrite) return;
        event.preventDefault();
        const draggedId = event.dataTransfer.getData("text/plain");
        if (draggedId) onReorder(draggedId);
      }}
    >
      <td className="px-2 py-2 text-center align-middle">
        <button
          type="button"
          draggable={canWrite}
          onDragStart={(event) => {
            event.dataTransfer.setData("text/plain", variant.id);
            event.dataTransfer.effectAllowed = "move";
          }}
          disabled={!canWrite || saving}
          aria-label="Drag to reorder variant"
          title="Drag to reorder"
          className="cursor-grab text-muted-foreground hover:text-foreground active:cursor-grabbing disabled:cursor-not-allowed disabled:opacity-40"
        >
          <GripVertical className="h-4 w-4" />
        </button>
      </td>
      <td className="px-3 py-2">
        <input
          className={`${inputClass} h-8 min-w-[110px] font-mono text-xs`}
          value={draft.sku}
          onChange={(event) => setDraft({ ...draft, sku: event.target.value })}
          disabled={!canWrite}
        />
      </td>
      <td className="px-3 py-2">
        <input
          className={`${inputClass} h-8 min-w-[140px]`}
          value={draft.name}
          onChange={(event) => setDraft({ ...draft, name: event.target.value })}
          disabled={!canWrite}
        />
      </td>
      <td className="px-3 py-2">
        <input
          className={`${inputClass} h-8 min-w-[104px] text-right`}
          value={draft.pricePaise}
          onChange={(event) =>
            setDraft({ ...draft, pricePaise: event.target.value })
          }
          disabled={!canWrite}
        />
        <p className="mt-1 text-xs text-muted-foreground">
          {formatPaise(variant.price)}
        </p>
      </td>
      <td className="px-3 py-2">
        <input
          className={`${inputClass} h-8 min-w-[104px] text-right`}
          value={draft.compareAtPricePaise}
          onChange={(event) =>
            setDraft({ ...draft, compareAtPricePaise: event.target.value })
          }
          disabled={!canWrite}
        />
      </td>
      <td className="px-3 py-2">
        <input
          className={`${inputClass} h-8 min-w-[84px] text-right`}
          type="number"
          min="1"
          placeholder="g"
          value={draft.weightGrams}
          onChange={(event) =>
            setDraft({ ...draft, weightGrams: event.target.value })
          }
          disabled={!canWrite}
        />
      </td>
      {showDeliveryFields ? (
      <>
      <td className="px-3 py-2">
        <input
          className={`${inputClass} h-8 min-w-[68px] text-right`}
          type="number"
          min="1"
          placeholder="L"
          value={draft.packageLengthCm}
          onChange={(event) =>
            setDraft({ ...draft, packageLengthCm: event.target.value })
          }
          disabled={!canWrite}
        />
      </td>
      <td className="px-3 py-2">
        <input
          className={`${inputClass} h-8 min-w-[68px] text-right`}
          type="number"
          min="1"
          placeholder="W"
          value={draft.packageWidthCm}
          onChange={(event) =>
            setDraft({ ...draft, packageWidthCm: event.target.value })
          }
          disabled={!canWrite}
        />
      </td>
      <td className="px-3 py-2">
        <input
          className={`${inputClass} h-8 min-w-[68px] text-right`}
          type="number"
          min="1"
          placeholder="H"
          value={draft.packageHeightCm}
          onChange={(event) =>
            setDraft({ ...draft, packageHeightCm: event.target.value })
          }
          disabled={!canWrite}
        />
      </td>
      <td className="px-3 py-2 text-center">
        <input
          type="checkbox"
          aria-label="Keep upright"
          checked={draft.keepUpright}
          onChange={(event) =>
            setDraft({ ...draft, keepUpright: event.target.checked })
          }
          disabled={!canWrite}
        />
      </td>
      </>
      ) : null}
      <td className="px-3 py-2">
        <input
          type="checkbox"
          checked={draft.isActive}
          onChange={(event) =>
            setDraft({ ...draft, isActive: event.target.checked })
          }
          disabled={!canWrite}
        />
      </td>
      <td className="px-3 py-2">
        {canWrite ? (
          <div className="flex flex-wrap justify-end gap-1">
            <Button
              variant="ghost"
              size="sm"
              className="text-primary hover:text-primary"
              disabled={saving}
              onClick={() => onSave(draft)}
            >
              Save
            </Button>
            {canDelete ? (
              <Button
                variant="ghost"
                size="sm"
                className="text-destructive hover:text-destructive"
                disabled={saving}
                onClick={onDelete}
              >
                Delete
              </Button>
            ) : (
              <span className="text-xs text-muted-foreground">
                Last variant
              </span>
            )}
          </div>
        ) : null}
      </td>
    </tr>
  );
}
