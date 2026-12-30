"use client";

import Image from "next/image";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useCallback, useEffect, useState } from "react";
import { useAdminAuth } from "@/contexts/admin-auth-context";
import { useAuthenticatedApi } from "@/hooks/use-authenticated-api";
import {
  buildAdminQuery,
  fetchAllPaginatedItems,
  type AdminCategoryListItem,
  type AdminCreateCategoryInput,
  type AdminUpdateCategoryInput,
  type PaginatedResponse,
} from "@/lib/admin-api";
import { changedFields } from "@/lib/admin-changed-fields";
import { getApiErrorMessage, getImageUploadErrorMessage } from "@/lib/error-messages";
import { toast } from "@/lib/toast";
import { createIdempotencyKey } from "@/lib/idempotency";
import { createRetryableAction } from "@/lib/retryable-action";
import { notifyAdminDataChanged } from "@/lib/admin-data-refresh";
import { ADMIN_PERMISSIONS, hasAdminPermission } from "@/lib/permissions";
import { useAdminDataRefreshEffect } from "@/hooks/use-admin-data-refresh-effect";
import { AdminFormField } from "@/components/admin/AdminFormField";
import { useAdminFormValidation } from "@/hooks/use-admin-form-validation";
import { resolveProductImageUrl } from "@/lib/media-url";
import { uploadAdminCategoryImage } from "@/lib/admin-product-media";
import { useConfirm } from "@/components/ui/confirm-dialog";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";

const inputClass =
  "h-10 w-full rounded-lg border border-input bg-card px-3 text-sm text-foreground placeholder:text-muted-foreground/60 focus:border-ring focus:outline-none disabled:cursor-not-allowed disabled:opacity-60";

function slugify(value: string): string {
  return value
    .toLowerCase()
    .trim()
    .replace(/[^\w\s-]/g, "")
    .replace(/\s+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-|-$/g, "");
}

/** What the inputs show for a saved category. */
function categoryInputsOf(category: AdminCategoryListItem) {
  return {
    name: category.name,
    slug: category.slug,
    parentId: category.parentId ?? "",
    imageUrl: category.imageUrl ?? "",
    isActive: category.isActive,
  };
}

type CategoryInputs = ReturnType<typeof categoryInputsOf>;

/** The inputs as the server stores them. */
function categoryFieldsOf(inputs: CategoryInputs) {
  return {
    name: inputs.name.trim(),
    slug: inputs.slug.trim(),
    isActive: inputs.isActive,
    parentId: inputs.parentId.trim() || null,
    imageUrl: inputs.imageUrl.trim() || null,
  };
}

interface AdminCategoryEditorProps {
  categoryId?: string;
}

export function AdminCategoryEditor({ categoryId }: AdminCategoryEditorProps) {
  const isCreate = !categoryId;
  const router = useRouter();
  const api = useAuthenticatedApi();
  const { adminUser } = useAdminAuth();
  const canWrite = hasAdminPermission(adminUser, ADMIN_PERMISSIONS.categoriesWrite);

  const [categories, setCategories] = useState<AdminCategoryListItem[]>([]);
  /** The saved category the inputs were filled from. A save sends only what differs from it. */
  const [category, setCategory] = useState<AdminCategoryListItem | null>(null);
  const [loading, setLoading] = useState(!isCreate);
  const [saving, setSaving] = useState(false);
  // Pressing Save again after a timeout or a server error repeats the same create request.
  const [createAction] = useState(() => createRetryableAction());
  const { confirm, confirmDialog } = useConfirm();
  const [error, setError] = useState<string | null>(null);
  const [success, setSuccess] = useState<string | null>(null);

  // Surface transient error/success as global toast popups instead of large in-panel banners.
  useEffect(() => {
    if (error) toast.error(error);
  }, [error]);
  useEffect(() => {
    if (success) toast.success(success);
  }, [success]);
  const {
    clearFieldErrors,
    clearFieldError,
    fieldClassName,
    getFieldError,
    validateRequired,
    handleSubmitError
  } = useAdminFormValidation();

  const [name, setName] = useState("");
  const [slug, setSlug] = useState("");
  const [slugTouched, setSlugTouched] = useState(false);
  const [parentId, setParentId] = useState("");
  const [imageUrl, setImageUrl] = useState("");
  const [isActive, setIsActive] = useState(true);
  // Direct file upload (single optional image, stored via the same provider as
  // product images — local disk or Cloudflare R2). In edit mode the file
  // uploads immediately; in create mode it is held and uploaded right after
  // the category is created (no id exists before that).
  const [pendingImageFile, setPendingImageFile] = useState<File | null>(null);
  const [pendingPreviewUrl, setPendingPreviewUrl] = useState<string | null>(null);
  const [uploadingImage, setUploadingImage] = useState(false);

  async function handleImageFileSelected(file: File | null) {
    if (!file) return;
    if (isCreate || !categoryId) {
      setPendingImageFile(file);
      setPendingPreviewUrl((prev) => {
        if (prev) URL.revokeObjectURL(prev);
        return URL.createObjectURL(file);
      });
      return;
    }
    setUploadingImage(true);
    setError(null);
    try {
      const uploadedUrl = await uploadAdminCategoryImage(api, categoryId, file);
      setImageUrl(uploadedUrl);
      setCategory((prev) => (prev ? { ...prev, imageUrl: uploadedUrl } : prev));
      setSuccess("Category image uploaded.");
      notifyAdminDataChanged(["categories", "products", "dashboard"]);
    } catch (err) {
      setError(getImageUploadErrorMessage(err));
    } finally {
      setUploadingImage(false);
    }
  }

  /**
   * Fill the inputs from the server. After a save, `sent` is what they held then: an input
   * changed since keeps what was typed.
   */
  const showCategory = useCallback((saved: AdminCategoryListItem, sent?: CategoryInputs) => {
    const next = categoryInputsOf(saved);
    const fill =
      <K extends keyof CategoryInputs>(key: K) =>
      (current: CategoryInputs[K]) =>
        !sent || current === sent[key] ? next[key] : current;
    setCategory(saved);
    setName(fill("name"));
    setSlug(fill("slug"));
    setParentId(fill("parentId"));
    setImageUrl(fill("imageUrl"));
    setIsActive(fill("isActive"));
  }, []);

  const loadCategories = useCallback(async () => {
    try {
      const all = await fetchAllPaginatedItems<AdminCategoryListItem>(
        async (page, limit) =>
          api<PaginatedResponse<AdminCategoryListItem>>(
            // A new category goes under an active one; an existing one may have a deactivated parent.
            `/admin/categories${buildAdminQuery({ page, limit, ...(isCreate ? { isActive: true } : {}) })}`,
          ),
      );
      setCategories(all);
    } catch {
      // non-fatal
    }
  }, [api, isCreate]);

  const loadCategory = useCallback(async () => {
    if (!categoryId) return;
    setLoading(true);
    setError(null);
    try {
      const [found, all] = await Promise.all([
        api<AdminCategoryListItem>(`/admin/categories/${categoryId}`),
        fetchAllPaginatedItems<AdminCategoryListItem>(async (page, limit) =>
          api<PaginatedResponse<AdminCategoryListItem>>(
            `/admin/categories${buildAdminQuery({ page, limit })}`,
          ),
        ),
      ]);
      setCategories(all);
      showCategory(found);
      setSlugTouched(true);
    } catch (err) {
      setError(getApiErrorMessage(err));
      setCategory(null);
    } finally {
      setLoading(false);
    }
  }, [api, categoryId, showCategory]);

  useEffect(() => {
    if (isCreate) {
      void loadCategories();
    } else {
      void loadCategory();
    }
  }, [isCreate, loadCategories, loadCategory]);

  // Only the parent list: reloading the category itself would drop unsaved input, and this
  // form's own image upload sends the signal too.
  useAdminDataRefreshEffect(loadCategories, "categories");

  useEffect(() => {
    if (isCreate && !canWrite && adminUser) {
      router.replace("/admin/categories");
    }
  }, [isCreate, canWrite, adminUser, router]);

  useEffect(() => {
    if (isCreate && !slugTouched && name) {
      setSlug(slugify(name));
    }
  }, [isCreate, name, slugTouched]);

  async function handleSave() {
    if (!canWrite) return;
    setSaving(true);
    setError(null);
    setSuccess(null);
    clearFieldErrors();

    const requiredResult = validateRequired([
        { field: "name", label: "Name", isEmpty: () => !name.trim() },
        { field: "slug", label: "Slug", isEmpty: () => !slug.trim() },
      ]);
    if (!requiredResult.valid) {
      setError(requiredResult.message);
      setSaving(false);
      return;
    }

    try {
      if (isCreate) {
        const payload: AdminCreateCategoryInput = {
          name: name.trim(),
          slug: slug.trim(),
          isActive,
          ...(parentId.trim() ? { parentId: parentId.trim() } : {}),
          ...(imageUrl.trim() ? { imageUrl: imageUrl.trim() } : {}),
        };
        const created = await createAction.run(payload, (idempotencyKey) =>
          api<AdminCategoryListItem>("/admin/categories", {
            method: "POST",
            idempotencyKey,
            body: JSON.stringify(payload),
          }),
        );
        // Upload the held image file now that the category has an id. A failed
        // upload must not roll back the created category — surface it instead.
        if (pendingImageFile && created?.id) {
          try {
            await uploadAdminCategoryImage(api, created.id, pendingImageFile);
          } catch (uploadErr) {
            toast.error(
              `Category created, but the image upload failed: ${getImageUploadErrorMessage(uploadErr)}`,
            );
          }
        }
        notifyAdminDataChanged(["categories", "products", "dashboard"]);
        router.push("/admin/categories");
      } else if (category) {
        const inputs: CategoryInputs = { name, slug, parentId, imageUrl, isActive };
        // Only what was changed here, so a value or picture someone else saved meanwhile stays.
        const changes: AdminUpdateCategoryInput = changedFields(
          categoryFieldsOf(categoryInputsOf(category)),
          categoryFieldsOf(inputs),
        );
        if (Object.keys(changes).length === 0) {
          toast.info("No changes to save.");
          return;
        }
        const updated = await api<AdminCategoryListItem>(
          `/admin/categories/${category.id}`,
          {
            method: "PATCH",
            idempotencyKey: createIdempotencyKey(),
            body: JSON.stringify(changes),
          },
        );
        showCategory(updated, inputs);
        setSuccess("Category saved.");
        notifyAdminDataChanged(["categories", "products", "dashboard"]);
      }
    } catch (err) {
      setError(handleSubmitError(err));
    } finally {
      setSaving(false);
    }
  }

  async function handleDelete() {
    if (!canWrite || !categoryId) return;
    const ok = await confirm({
      title: "Deactivate Category?",
      description: "It will be hidden from the storefront. You can restore it later.",
      confirmLabel: "Deactivate",
      tone: "primary",
    });
    if (!ok) return;
    setSaving(true);
    setError(null);
    try {
      await api(`/admin/categories/${categoryId}`, {
        method: "DELETE",
        idempotencyKey: createIdempotencyKey(),
      });
      notifyAdminDataChanged(["categories", "products", "dashboard"]);
      router.push("/admin/categories");
    } catch (err) {
      setError(getApiErrorMessage(err));
      setSaving(false);
    }
  }

  async function handleRestore() {
    if (!canWrite || !categoryId) return;
    setSaving(true);
    setError(null);
    setSuccess(null);
    try {
      await api(`/admin/categories/${categoryId}`, {
        method: "PATCH",
        idempotencyKey: createIdempotencyKey(),
        body: JSON.stringify({ isActive: true }),
      });
      setIsActive(true);
      setCategory((prev) => (prev ? { ...prev, isActive: true } : prev));
      setSuccess("Category restored.");
      notifyAdminDataChanged(["categories", "products", "dashboard"]);
    } catch (err) {
      setError(getApiErrorMessage(err));
    } finally {
      setSaving(false);
    }
  }

  if (loading) {
    return (
      <div className="flex flex-col gap-4 rounded-2xl border border-border bg-card p-5">
        <Skeleton className="h-5 w-40" />
        <Skeleton className="h-10 w-full" />
        <Skeleton className="h-10 w-full" />
        <Skeleton className="h-10 w-2/3" />
      </div>
    );
  }

  if (!isCreate && !category && error) {
    return (
      <div className="rounded-md bg-destructive/10 px-4 py-3 text-sm text-destructive">
        {error}
      </div>
    );
  }

  const inputsDisabled = !canWrite;

  return (
    <div className="flex flex-col gap-6">
      {confirmDialog}
      <div className="flex items-center gap-2 text-sm text-muted-foreground">
        <Link href="/admin" className="hover:text-foreground transition-colors">
          Dashboard
        </Link>
        <span className="text-muted-foreground/60">&gt;</span>
        <Link href="/admin/categories" className="hover:text-foreground transition-colors">
          Categories
        </Link>
        <span className="text-muted-foreground/60">&gt;</span>
        <span className="font-medium text-foreground">
          {isCreate ? "New Category" : (category?.name ?? categoryId)}
        </span>
      </div>

      <div className="rounded-2xl border border-border bg-card">
        <div className="border-b border-border px-5 py-4">
          <h2 className="text-sm font-semibold text-foreground">
            {isCreate ? "New Category" : "Edit Category"}
          </h2>
          <p className="text-xs text-muted-foreground mt-0.5">
            {inputsDisabled
              ? "View-only — you do not have permission to edit categories."
              : "Manage product taxonomy."}
          </p>
        </div>

        <div className="p-5 grid gap-5 sm:grid-cols-2">
          <AdminFormField
            label="Name"
            field="name"
            required
            error={getFieldError("name")}
          >
            <input
              id="category-name"
              data-admin-field="name"
              aria-invalid={Boolean(getFieldError("name"))}
              className={fieldClassName("name", inputClass)}
              value={name}
              disabled={inputsDisabled}
              placeholder="Name shown to customers"
              onChange={(e) => {
                clearFieldError("name");
                setName(e.target.value);
                if (!slugTouched) setSlug(slugify(e.target.value));
              }}
            />
          </AdminFormField>

          <AdminFormField
            label="Slug"
            field="slug"
            required
            error={getFieldError("slug")}
          >
            <input
              id="category-slug"
              data-admin-field="slug"
              aria-invalid={Boolean(getFieldError("slug"))}
              className={fieldClassName("slug", inputClass)}
              value={slug}
              disabled={inputsDisabled}
              placeholder="e.g. your-category-name"
              onChange={(e) => {
                clearFieldError("slug");
                setSlugTouched(true);
                setSlug(e.target.value);
              }}
            />
          </AdminFormField>

          <AdminFormField label="Parent Category" field="parentId">
            <select
              data-admin-field="parentId"
              className={fieldClassName("parentId", inputClass)}
              value={parentId}
              disabled={inputsDisabled}
              onChange={(e) => setParentId(e.target.value)}
            >
              <option value="">None (top-level)</option>
              {categories
                .filter((c) => c.id !== categoryId)
                .map((c) => (
                  <option key={c.id} value={c.id}>
                    {c.name}
                  </option>
                ))}
            </select>
          </AdminFormField>

          {/* Category image — direct file upload only (same pipeline as product
              images: validated, stored on local disk or Cloudflare R2). */}
          <div className="sm:col-span-2 grid min-w-0 grid-cols-1 gap-2">
            <span className="text-sm font-semibold text-foreground">Category image</span>

            {pendingPreviewUrl || imageUrl.trim() ? (
              <div className="flex flex-wrap items-start gap-3">
                <div className="relative h-24 w-24 shrink-0 overflow-hidden rounded-lg border border-border">
                  <Image
                    src={pendingPreviewUrl ?? resolveProductImageUrl(imageUrl.trim())}
                    alt={name || "Category image preview"}
                    fill
                    sizes="96px"
                    className="object-cover"
                    unoptimized={Boolean(pendingPreviewUrl)}
                  />
                </div>
                <div className="grid min-w-0 grid-cols-1 gap-1.5">
                  <span className="text-xs text-muted-foreground">
                    {pendingPreviewUrl
                      ? "Uploads when the category is created."
                      : "Stored on the CDN. Uploading a new file replaces it."}
                  </span>
                  <button
                    type="button"
                    disabled={inputsDisabled || uploadingImage || saving}
                    className="w-fit rounded-md border border-border px-2.5 py-1 text-xs font-medium text-muted-foreground hover:border-destructive hover:text-destructive disabled:opacity-60"
                    onClick={() => {
                      // Clearing removes the pending file, or marks the saved image
                      // for removal (PATCH sends imageUrl: null on Save).
                      setPendingImageFile(null);
                      setPendingPreviewUrl((prev) => {
                        if (prev) URL.revokeObjectURL(prev);
                        return null;
                      });
                      setImageUrl("");
                    }}
                  >
                    Remove image
                  </button>
                </div>
              </div>
            ) : null}

            <input
              type="file"
              accept="image/jpeg,image/png,image/webp,image/avif"
              disabled={inputsDisabled || uploadingImage}
              className="block w-full text-sm text-muted-foreground file:mr-3 file:rounded-md file:border-0 file:bg-muted file:px-3 file:py-1.5 file:text-sm file:font-medium file:text-foreground hover:file:bg-muted/70 disabled:opacity-60"
              aria-label="Upload category image"
              onChange={(e) => {
                void handleImageFileSelected(e.target.files?.[0] ?? null);
                e.target.value = "";
              }}
            />
            <span className="text-xs text-muted-foreground">
              Optional — JPEG/PNG/WebP/AVIF, one image per category.
              {isCreate ? " Uploads after the category is created." : uploadingImage ? " Uploading…" : " Uploads immediately."}
            </span>
          </div>

          <div className="sm:col-span-2">
            <label className="flex items-center gap-3 cursor-pointer">
              <input
                type="checkbox"
                className="h-4 w-4 rounded border-border text-primary focus:ring-ring disabled:opacity-60"
                checked={isActive}
                disabled={inputsDisabled}
                onChange={(e) => setIsActive(e.target.checked)}
              />
              <span className="text-sm font-medium">Active (visible on storefront)</span>
            </label>
          </div>
        </div>

        <div className="border-t border-border px-5 py-4 flex flex-wrap gap-2 justify-between">
          <div className="flex flex-wrap gap-2">
            {canWrite && (
              <Button
                size="lg"
                loading={saving}
                onClick={() => void handleSave()}
              >
                {saving ? "Saving…" : isCreate ? "Create Category" : "Save Changes"}
              </Button>
            )}
            <Link href="/admin/categories">
              <Button size="lg" variant="outline">
                Back to Categories
              </Button>
            </Link>
          </div>

          {canWrite && !isCreate && category && (
            category.isActive ? (
              <Button
                size="lg"
                variant="destructive"
                disabled={saving}
                onClick={() => void handleDelete()}
              >
                Deactivate
              </Button>
            ) : (
              <Button
                size="lg"
                variant="outline"
                disabled={saving}
                onClick={() => void handleRestore()}
              >
                Restore
              </Button>
            )
          )}
        </div>
      </div>
    </div>
  );
}
