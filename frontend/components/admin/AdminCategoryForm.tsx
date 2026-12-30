"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import {
  X,
  CheckCircle2,
  AlertCircle,
  Loader2,
  Tag,
  FolderTree,
} from "lucide-react";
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
import { uploadAdminCategoryImage } from "@/lib/admin-product-media";
import { resolveProductImageUrl } from "@/lib/media-url";
import Image from "next/image";
import { useAuthenticatedApi } from "@/hooks/use-authenticated-api";
import { useModalFocus } from "@/hooks/use-modal-focus";
import { cn } from "@/lib/utils";
import { Button } from "@/components/ui/button";

// ── Helpers ───────────────────────────────────────────────────────────────────

function slugify(value: string): string {
  return value
    .toLowerCase()
    .trim()
    .replace(/[^\w\s-]/g, "")
    .replace(/\s+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-|-$/g, "");
}

// ── Field sub-component ───────────────────────────────────────────────────────

interface FieldProps {
  label: string;
  required?: boolean;
  hint?: string;
  error?: string;
  children: React.ReactNode;
}

function Field({ label, required, hint, error, children }: FieldProps) {
  return (
    <div className="flex flex-col gap-1.5">
      <label className="flex items-center gap-1 text-xs font-semibold uppercase tracking-wider text-muted-foreground">
        {label}
        {required && <span className="text-destructive">*</span>}
      </label>
      {children}
      {hint && !error && <p className="text-xs text-muted-foreground/70">{hint}</p>}
      {error && (
        <p className="flex items-center gap-1 text-xs font-semibold text-destructive">
          <AlertCircle className="h-3 w-3 shrink-0" />
          {error}
        </p>
      )}
    </div>
  );
}

const inputClass =
  "h-10 w-full rounded-lg border border-input bg-card px-3 text-sm text-foreground placeholder:text-muted-foreground/60 focus:border-ring focus:outline-none focus:ring-2 focus:ring-ring/20 disabled:opacity-50 transition-colors";

// ── Toggle switch ─────────────────────────────────────────────────────────────

function Toggle({ checked, onChange }: { checked: boolean; onChange: (v: boolean) => void }) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      onClick={() => onChange(!checked)}
      className={cn(
        "relative inline-flex h-6 w-11 shrink-0 cursor-pointer rounded-full border-2 border-transparent transition-colors focus:outline-none focus:ring-2 focus:ring-ring/30",
        checked ? "bg-primary" : "bg-muted",
      )}
    >
      <span
        className={cn(
          "pointer-events-none inline-block h-5 w-5 transform rounded-full bg-background shadow-md transition-transform",
          checked ? "translate-x-5" : "translate-x-0",
        )}
      />
    </button>
  );
}

// ── Props ─────────────────────────────────────────────────────────────────────

interface AdminCategoryFormProps {
  open: boolean;
  category?: AdminCategoryListItem | null;
  onSaved: () => void;
  onClose: () => void;
}

// ── Main component ────────────────────────────────────────────────────────────

export function AdminCategoryForm({ open, category, onSaved, onClose }: AdminCategoryFormProps) {
  const api = useAuthenticatedApi();
  const isEdit = Boolean(category);

  const [categories, setCategories] = useState<AdminCategoryListItem[]>([]);
  const [name, setName] = useState("");
  const [slug, setSlug] = useState("");
  const [slugTouched, setSlugTouched] = useState(false);
  const [parentId, setParentId] = useState("");
  const [imageUrl, setImageUrl] = useState("");
  /** The picture the server holds: the one the form opened with, or one uploaded since. */
  const [savedImageUrl, setSavedImageUrl] = useState("");
  // Direct file upload — mirrors the product image pipeline. Edit mode uploads
  // immediately; create mode holds the file and uploads right after POST.
  const [pendingImageFile, setPendingImageFile] = useState<File | null>(null);
  const [pendingPreviewUrl, setPendingPreviewUrl] = useState<string | null>(null);
  const [uploadingImage, setUploadingImage] = useState(false);
  const [isActive, setIsActive] = useState(true);
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [submitError, setSubmitError] = useState<string | null>(null);
  const [success, setSuccess] = useState(false);
  const [saving, setSaving] = useState(false);
  // Pressing Save again after a timeout or a server error repeats the same create request.
  const [createAction] = useState(() => createRetryableAction());

  // Surface transient error/success as global toast popups instead of in-modal banners.
  useEffect(() => {
    if (submitError) toast.error(submitError);
  }, [submitError]);
  useEffect(() => {
    if (success) toast.success(`Category ${isEdit ? "updated" : "created"} successfully!`);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [success]);

  const nameRef = useRef<HTMLInputElement>(null);
  /** Counts openings of the drawer, so a save that ends later acts only on the one it belongs to. */
  const openings = useRef(0);
  const { panelRef, trapFocus } = useModalFocus<HTMLDivElement>(open);

  // Load all categories for parent selector
  const loadCategories = useCallback(async () => {
    try {
      const all = await fetchAllPaginatedItems<AdminCategoryListItem>(
        async (page, limit) =>
          api<PaginatedResponse<AdminCategoryListItem>>(
            `/admin/categories${buildAdminQuery({ page, limit })}`,
          ),
      );
      setCategories(all);
    } catch {
      // non-fatal
    }
  }, [api]);

  // Reset form when opened or category changes
  useEffect(() => {
    if (!open) return;
    openings.current += 1;
    setErrors({});
    setSubmitError(null);
    setSuccess(false);
    setSaving(false);
    // The drawer stays mounted, so a picked image would otherwise go to the next category.
    setPendingImageFile(null);
    setPendingPreviewUrl((prev) => {
      if (prev) URL.revokeObjectURL(prev);
      return null;
    });
    setSavedImageUrl(category?.imageUrl ?? "");
    void loadCategories();

    if (category) {
      setName(category.name);
      setSlug(category.slug);
      setSlugTouched(true);
      setParentId(category.parentId ?? "");
      setImageUrl(category.imageUrl ?? "");
      setIsActive(category.isActive);
    } else {
      setName("");
      setSlug("");
      setSlugTouched(false);
      setParentId("");
      setImageUrl("");
      setIsActive(true);
    }

    setTimeout(() => nameRef.current?.focus(), 50);
  }, [open, category, loadCategories]);

  // Auto-slug from name
  useEffect(() => {
    if (!slugTouched && name) {
      setSlug(slugify(name));
    }
  }, [name, slugTouched]);

  // Esc key
  useEffect(() => {
    if (!open) return;
    const handler = (e: KeyboardEvent) => { if (e.key === "Escape") onClose(); };
    document.addEventListener("keydown", handler);
    return () => document.removeEventListener("keydown", handler);
  }, [open, onClose]);

  function validate(): boolean {
    const next: Record<string, string> = {};
    if (!name.trim()) next.name = "Name is required.";
    if (!slug.trim()) next.slug = "Slug is required.";
    setErrors(next);
    return Object.keys(next).length === 0;
  }

  async function handleImageFileSelected(file: File | null) {
    if (!file) return;
    if (isEdit && category) {
      setUploadingImage(true);
      try {
        const uploadedUrl = await uploadAdminCategoryImage(api, category.id, file);
        setImageUrl(uploadedUrl);
        setSavedImageUrl(uploadedUrl);
        toast.success("Category image uploaded.");
        notifyAdminDataChanged(["categories", "products", "dashboard"]);
      } catch (err) {
        setSubmitError(getImageUploadErrorMessage(err));
      } finally {
        setUploadingImage(false);
      }
      return;
    }
    setPendingImageFile(file);
    setPendingPreviewUrl((prev) => {
      if (prev) URL.revokeObjectURL(prev);
      return URL.createObjectURL(file);
    });
  }

  async function handleSubmit() {
    if (!validate()) return;
    // Only what was changed here, so a value or picture someone else saved meanwhile stays.
    const changes: AdminUpdateCategoryInput = category
      ? changedFields(
          {
            name: category.name.trim(),
            slug: category.slug.trim(),
            isActive: category.isActive,
            parentId: category.parentId,
            imageUrl: savedImageUrl.trim() || null,
          },
          {
            name: name.trim(),
            slug: slug.trim(),
            isActive,
            parentId: parentId.trim() || null,
            imageUrl: imageUrl.trim() || null,
          },
        )
      : {};
    if (category && Object.keys(changes).length === 0) {
      toast.info("No changes to save.");
      return;
    }
    setSaving(true);
    setSubmitError(null);
    const opening = openings.current;
    const stillOpen = () => openings.current === opening;

    try {
      if (category) {
        await api(`/admin/categories/${category.id}`, {
          method: "PATCH",
          idempotencyKey: createIdempotencyKey(),
          body: JSON.stringify(changes),
        });
      } else {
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
        // Upload the held image now that the category has an id — a failed
        // upload must not roll back the created category.
        if (pendingImageFile && created?.id) {
          try {
            await uploadAdminCategoryImage(api, created.id, pendingImageFile);
          } catch (uploadErr) {
            toast.error(
              `Category created, but the image upload failed: ${getImageUploadErrorMessage(uploadErr)}`,
            );
          }
        }
      }

      notifyAdminDataChanged(["categories", "products", "dashboard"]);
      if (stillOpen()) setSuccess(true);
      setTimeout(() => {
        onSaved();
        if (stillOpen()) onClose();
      }, 600);
    } catch (err) {
      setSubmitError(getApiErrorMessage(err));
    } finally {
      if (stillOpen()) setSaving(false);
    }
  }

  if (!open) return null;

  const availableParents = categories.filter((c) => c.id !== category?.id);

  return (
    <>
      {/* Backdrop */}
      <div
        className="fixed inset-0 z-40 bg-black/40 backdrop-blur-sm"
        onClick={onClose}
        aria-hidden="true"
      />

      {/* Drawer */}
      <div
        ref={panelRef}
        onKeyDown={trapFocus}
        role="dialog"
        aria-modal="true"
        aria-label={isEdit ? "Edit Category" : "New Category"}
        className="fixed inset-y-0 right-0 z-50 flex w-full flex-col bg-card shadow-2xl sm:w-[440px] sm:rounded-l-2xl"
      >
        {/* Header */}
        <div className="flex shrink-0 items-center justify-between border-b border-border px-5 py-4">
          <div className="flex items-center gap-2.5">
            <div className="flex h-8 w-8 items-center justify-center rounded-lg bg-muted">
              <FolderTree className="h-4 w-4 text-muted-foreground" />
            </div>
            <div>
              <h2 className="text-sm font-semibold text-foreground">
                {isEdit ? "Edit Category" : "New Category"}
              </h2>
              <p className="text-xs text-muted-foreground">
                {isEdit ? "Update category details" : "Add a new product category"}
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close"
            className="flex h-8 w-8 items-center justify-center rounded-lg border border-border text-muted-foreground hover:bg-muted hover:text-foreground transition-colors"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <form
          noValidate
          className="flex min-h-0 flex-1 flex-col"
          onSubmit={(event) => {
            event.preventDefault();
            void handleSubmit();
          }}
        >
        {/* Scrollable body */}
        <div className="flex-1 overflow-y-auto px-5 py-5">
          <div className="flex flex-col gap-5">
            {/* Name & Slug */}
            <div className="flex flex-col gap-1.5 rounded-2xl border border-border bg-muted/30 px-4 py-4">
              <div className="mb-2 flex items-center gap-1.5">
                <Tag className="h-3.5 w-3.5 text-muted-foreground" />
                <span className="text-xs font-semibold text-muted-foreground uppercase tracking-wider">Identity</span>
              </div>
              <div className="flex flex-col gap-4">
                <Field label="Name" required error={errors.name}>
                  <input
                    ref={nameRef}
                    className={cn(inputClass, errors.name && "border-destructive ring-2 ring-destructive/20")}
                    placeholder="Name shown to customers"
                    value={name}
                    onChange={(e) => {
                      setName(e.target.value);
                      setErrors((prev) => ({ ...prev, name: "" }));
                    }}
                  />
                </Field>

                <Field
                  label="Slug"
                  required
                  hint="Used in URLs. Auto-generated from name."
                  error={errors.slug}
                >
                  <input
                    className={cn(inputClass, "font-mono text-xs", errors.slug && "border-destructive ring-2 ring-destructive/20")}
                    placeholder="e.g. your-category-name"
                    value={slug}
                    onChange={(e) => {
                      setSlugTouched(true);
                      setSlug(e.target.value);
                      setErrors((prev) => ({ ...prev, slug: "" }));
                    }}
                  />
                </Field>
              </div>
            </div>

            {/* Parent & Image */}
            <div className="flex flex-col gap-4">
              <Field label="Parent Category" hint="Leave empty to make this a top-level category">
                <select
                  className={inputClass}
                  value={parentId}
                  onChange={(e) => setParentId(e.target.value)}
                >
                  <option value="">None (top-level)</option>
                  {availableParents.map((c) => (
                    <option key={c.id} value={c.id}>
                      {c.name}
                    </option>
                  ))}
                </select>
              </Field>

              <Field
                label="Category image"
                hint={
                  isEdit
                    ? uploadingImage
                      ? "Uploading…"
                      : "Optional. Uploads immediately; replaces any existing image."
                    : "Optional. Uploads right after the category is created."
                }
              >
                <div className="grid min-w-0 grid-cols-1 gap-2">
                  {pendingPreviewUrl || imageUrl.trim() ? (
                    <div className="flex items-center gap-3">
                      <div className="relative h-16 w-16 shrink-0 overflow-hidden rounded-lg border border-border">
                        <Image
                          src={pendingPreviewUrl ?? resolveProductImageUrl(imageUrl.trim())}
                          alt={name || "Category image preview"}
                          fill
                          sizes="64px"
                          className="object-cover"
                          unoptimized={Boolean(pendingPreviewUrl)}
                        />
                      </div>
                      <button
                        type="button"
                        disabled={saving || uploadingImage}
                        className="rounded-md border border-border px-2.5 py-1 text-xs font-medium text-muted-foreground hover:border-destructive hover:text-destructive disabled:opacity-60"
                        onClick={() => {
                          setPendingImageFile(null);
                          setPendingPreviewUrl((prev) => {
                            if (prev) URL.revokeObjectURL(prev);
                            return null;
                          });
                          setImageUrl("");
                        }}
                      >
                        Remove
                      </button>
                    </div>
                  ) : null}
                  <input
                    type="file"
                    accept="image/jpeg,image/png,image/webp,image/avif"
                    disabled={saving || uploadingImage}
                    className="block w-full text-sm text-muted-foreground file:mr-3 file:rounded-md file:border-0 file:bg-muted file:px-3 file:py-1.5 file:text-sm file:font-medium file:text-foreground hover:file:bg-muted/70 disabled:opacity-60"
                    aria-label="Upload category image"
                    onChange={(e) => {
                      void handleImageFileSelected(e.target.files?.[0] ?? null);
                      e.target.value = "";
                    }}
                  />
                </div>
              </Field>
            </div>

            {/* Active toggle */}
            <div className="flex items-center justify-between rounded-2xl border border-border bg-muted/30 px-4 py-3.5">
              <div>
                <p className="text-sm font-semibold text-foreground">Active</p>
                <p className="text-xs text-muted-foreground">
                  {isActive ? "Visible on storefront" : "Hidden from storefront"}
                </p>
              </div>
              <Toggle checked={isActive} onChange={setIsActive} />
            </div>

            {/* Error/success feedback surfaces via global toast popups (mirror effects above). */}
          </div>
        </div>

        {/* Footer */}
        <div className="shrink-0 border-t border-border px-5 py-4 flex items-center justify-between gap-3">
          <Button variant="outline" size="lg" onClick={onClose}>
            Cancel
          </Button>
          <Button
            type="submit"
            size="lg"
            className="min-w-32"
            disabled={saving || success}
          >
            {saving ? (
              <>
                <Loader2 className="h-4 w-4 animate-spin" />
                Saving…
              </>
            ) : success ? (
              <>
                <CheckCircle2 className="h-4 w-4" />
                Saved!
              </>
            ) : (
              isEdit ? "Save Changes" : "Create Category"
            )}
          </Button>
        </div>
        </form>
      </div>
    </>
  );
}
