"use client";

import { useCallback, useEffect, useState } from "react";
import { Plus, Trash2 } from "lucide-react";
import { AdminFormField } from "@/components/admin/AdminFormField";
import { SettingsLoadError } from "@/components/admin/SettingsLoadError";
import { useConfirm } from "@/components/ui/confirm-dialog";
import { useAuthenticatedApi } from "@/hooks/use-authenticated-api";
import {
  type AdminBoxPresetsSettings,
  type BoxPreset,
} from "@/lib/admin-api";
import { getApiErrorMessage } from "@/lib/error-messages";
import { toast } from "@/lib/toast";
import { createIdempotencyKey } from "@/lib/idempotency";
import { cn } from "@/lib/utils";

interface BoxPresetsPanelProps {
  canWrite: boolean;
}

const isSameBox = (a: BoxPreset, b: BoxPreset) =>
  a.name === b.name &&
  a.lengthCm === b.lengthCm &&
  a.widthCm === b.widthCm &&
  a.heightCm === b.heightCm &&
  (a.boxWeightGrams ?? null) === (b.boxWeightGrams ?? null);

/** Whole grams. Blank is null (automatic); undefined when it is not a number of 1 or more. */
function parseGrams(raw: string): number | null | undefined {
  if (!raw.trim()) return null;
  const grams = Math.floor(Number(raw));
  return Number.isFinite(grams) && grams >= 1 ? grams : undefined;
}

const inputClass =
  "h-10 w-full rounded-md border border-border/50 bg-background px-3 text-sm focus:outline-none focus:ring-1 focus:ring-ring";

export function BoxPresetsPanel({ canWrite }: BoxPresetsPanelProps) {
  const api = useAuthenticatedApi();
  const [presets, setPresets] = useState<BoxPreset[]>([]);
  const [loading, setLoading] = useState(true);
  /** Saving sends the whole list, so nothing can be saved before it has loaded. */
  const [loaded, setLoaded] = useState(false);
  const [saving, setSaving] = useState(false);
  const { confirm, confirmDialog } = useConfirm();
  const [error, setErrorState] = useState<string | null>(null);
  const [success, setSuccess] = useState<string | null>(null);

  // Surface transient error/success as global toast popups instead of large in-panel banners.
  // The error is shown where it is set: the same mistake twice in a row is not a state change.
  const setError = useCallback((message: string | null) => {
    setErrorState(message);
    if (message) toast.error(message);
  }, []);
  useEffect(() => {
    if (success) toast.success(success);
  }, [success]);
  const [newPreset, setNewPreset] = useState<Partial<BoxPreset>>({
    name: "",
    lengthCm: undefined,
    widthCm: undefined,
    heightCm: undefined,
  });
  // Kept as typed, so that a weight that cannot be read is not taken as left blank.
  const [newBoxWeight, setNewBoxWeight] = useState("");
  // Store-level flat packaging weight override (grams). Empty = automatic estimate.
  const [packagingWeightInput, setPackagingWeightInput] = useState<string>("");

  const loadPresets = useCallback(async () => {
    try {
      setLoading(true);
      const result = await api<AdminBoxPresetsSettings>(
        "/admin/settings/box-presets"
      );
      setPresets(result.presets || []);
      setLoaded(true);
      setPackagingWeightInput(
        result.packagingWeightGrams != null ? String(result.packagingWeightGrams) : "",
      );
      setError(null);
    } catch (err) {
      setError(getApiErrorMessage(err));
    } finally {
      setLoading(false);
    }
  }, [api, setError]);

  useEffect(() => {
    void loadPresets();
  }, [loadPresets]);

  /** The whole list is saved at once, so `change` is applied to the list as it is stored now, not as this page loaded it. */
  const savePresets = useCallback(
    async (change: (stored: BoxPreset[]) => BoxPreset[], packagingWeightGrams?: number | null): Promise<boolean> => {
      try {
        setSaving(true);
        setError(null);
        setSuccess(null);
        const stored = await api<AdminBoxPresetsSettings>("/admin/settings/box-presets");
        const updatedPresets = change(stored.presets || []);
        const result = await api<AdminBoxPresetsSettings>("/admin/settings/box-presets", {
          method: "PATCH",
          idempotencyKey: createIdempotencyKey(),
          body: JSON.stringify({
            presets: updatedPresets,
            // Omit the field entirely to leave the override unchanged; null clears it.
            ...(packagingWeightGrams !== undefined ? { packagingWeightGrams } : {}),
          }),
        });
        setPresets(result.presets || updatedPresets);
        setPackagingWeightInput(
          result.packagingWeightGrams != null ? String(result.packagingWeightGrams) : "",
        );
        setSuccess("Packing settings updated successfully.");
        return true;
      } catch (err) {
        setError(getApiErrorMessage(err));
        return false;
      } finally {
        setSaving(false);
      }
    },
    [api, setError]
  );

  const addPreset = async () => {
    if (
      !newPreset.name?.trim() ||
      !newPreset.lengthCm ||
      !newPreset.widthCm ||
      !newPreset.heightCm
    ) {
      setError("Name and dimensions are required for a new preset.");
      return;
    }

    const boxWeightGrams = parseGrams(newBoxWeight);
    if (boxWeightGrams === undefined) {
      setError("Box weight must be a positive number of grams (or empty for automatic).");
      return;
    }

    const added: BoxPreset = {
      name: newPreset.name.trim(),
      lengthCm: Math.floor(newPreset.lengthCm),
      widthCm: Math.floor(newPreset.widthCm),
      heightCm: Math.floor(newPreset.heightCm),
      ...(boxWeightGrams !== null ? { boxWeightGrams } : {}),
    };

    if (await savePresets((stored) => [...stored, added])) {
      setNewPreset({
        name: "",
        lengthCm: undefined,
        widthCm: undefined,
        heightCm: undefined,
      });
      setNewBoxWeight("");
    }
  };

  const savePackagingWeight = async () => {
    const grams = parseGrams(packagingWeightInput);
    if (grams === undefined) {
      setError("Packaging weight must be a positive number of grams (or empty for automatic).");
      return;
    }
    await savePresets((stored) => stored, grams);
  };

  const removePreset = async (preset: BoxPreset) => {
    const ok = await confirm({
      title: `Remove box ${preset.name}?`,
      description: "New shipments are no longer packed in this box size.",
      confirmLabel: "Remove box",
    });
    if (!ok) return;
    await savePresets((stored) => {
      const index = stored.findIndex((box) => isSameBox(box, preset));
      return stored.filter((_, i) => i !== index);
    });
  };

  if (loading) {
    return <div className="text-sm text-muted-foreground">Loading...</div>;
  }

  if (!loaded) {
    return <SettingsLoadError message={error ?? ""} onRetry={() => void loadPresets()} />;
  }

  return (
    <div className="rounded-xl border border-border/40 bg-card p-5 shadow-sm flex flex-col gap-4">
      {confirmDialog}
      <div className="flex items-center justify-between border-b border-border/20 pb-2.5">
        <h3 className="font-heading text-base font-bold text-foreground">
          Packaging Box Presets
        </h3>
      </div>

      <p className="text-xs leading-relaxed text-muted-foreground">
        These are the real carton sizes you stock. At shipping, the system 3D-packs each
        order&apos;s items and picks the <strong>smallest preset they physically fit into</strong>,
        then sends that box&apos;s dimensions to the courier (couriers bill on volumetric weight =
        L × W × H ÷ 5000). If no preset fits — or none is configured — it falls back to a
        <strong> computed bounding box</strong> around the items with a small safety padding (+1 cm
        per side). Items marked <strong>&ldquo;Keep upright&rdquo;</strong> in the product editor are
        only rotated about their vertical axis so the packed box reflects how they really ship.
        Accuracy depends on each product variant having correct box dimensions set in the product
        editor.
      </p>

      {/* Existing Presets Table */}
      {presets.length > 0 && (
        <div className="overflow-x-auto border border-border/20 rounded-lg">
          <table className="w-full text-sm">
            <thead>
              <tr className="border-b border-border/20 bg-muted/30">
                <th className="px-4 py-2 text-left font-semibold text-muted-foreground">
                  Name
                </th>
                <th className="px-4 py-2 text-left font-semibold text-muted-foreground">
                  L × W × H (cm)
                </th>
                <th className="px-4 py-2 text-left font-semibold text-muted-foreground">
                  Volume (cm³)
                </th>
                <th className="px-4 py-2 text-left font-semibold text-muted-foreground">
                  Box weight (g)
                </th>
                <th className="px-4 py-2 text-center font-semibold text-muted-foreground">
                  Action
                </th>
              </tr>
            </thead>
            <tbody>
              {presets.map((preset, idx) => {
                const volume = preset.lengthCm * preset.widthCm * preset.heightCm;
                return (
                  <tr
                    key={idx}
                    className="border-b border-border/20 hover:bg-muted/20 transition-colors"
                  >
                    <td className="px-4 py-3 text-foreground font-medium">
                      {preset.name}
                    </td>
                    <td className="px-4 py-3 text-muted-foreground font-mono text-xs">
                      {preset.lengthCm} × {preset.widthCm} × {preset.heightCm}
                    </td>
                    <td className="px-4 py-3 text-muted-foreground font-mono text-xs">
                      {volume.toLocaleString()}
                    </td>
                    <td className="px-4 py-3 text-muted-foreground font-mono text-xs">
                      {preset.boxWeightGrams != null ? preset.boxWeightGrams : "auto"}
                    </td>
                    <td className="px-4 py-3 text-center">
                      <button
                        type="button"
                        aria-label={`Remove box ${preset.name}`}
                        onClick={() => void removePreset(preset)}
                        disabled={saving || !canWrite}
                        className={cn(
                          "inline-flex items-center gap-1 px-2 py-1 rounded text-sm transition-colors",
                          canWrite && !saving
                            ? "text-destructive hover:bg-destructive/10"
                            : "text-muted-foreground opacity-50 cursor-not-allowed"
                        )}
                      >
                        <Trash2 className="h-4 w-4" aria-hidden />
                      </button>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}

      {/* Add New Preset Form */}
      {canWrite && (
        <div className="pt-4 border-t border-border/20 flex flex-col gap-3">
          <p className="text-xs font-bold text-muted-foreground uppercase tracking-wider">
            Add New Box Preset
          </p>
          <div className="grid grid-cols-2 items-end gap-3 md:grid-cols-6">
            <AdminFormField label="Name">
              <input
                className={inputClass}
                type="text"
                placeholder="e.g. Small"
                value={newPreset.name || ""}
                onChange={(e) =>
                  setNewPreset({ ...newPreset, name: e.target.value })
                }
                disabled={saving}
              />
            </AdminFormField>
            <AdminFormField label="Length (cm)">
              <input
                className={inputClass}
                type="number"
                min="1"
                value={newPreset.lengthCm || ""}
                onChange={(e) =>
                  setNewPreset({
                    ...newPreset,
                    lengthCm: e.target.value ? Number(e.target.value) : undefined,
                  })
                }
                disabled={saving}
              />
            </AdminFormField>
            <AdminFormField label="Width (cm)">
              <input
                className={inputClass}
                type="number"
                min="1"
                value={newPreset.widthCm || ""}
                onChange={(e) =>
                  setNewPreset({
                    ...newPreset,
                    widthCm: e.target.value ? Number(e.target.value) : undefined,
                  })
                }
                disabled={saving}
              />
            </AdminFormField>
            <AdminFormField label="Height (cm)">
              <input
                className={inputClass}
                type="number"
                min="1"
                value={newPreset.heightCm || ""}
                onChange={(e) =>
                  setNewPreset({
                    ...newPreset,
                    heightCm: e.target.value ? Number(e.target.value) : undefined,
                  })
                }
                disabled={saving}
              />
            </AdminFormField>
            <AdminFormField label="Box weight (g)">
              <input
                className={inputClass}
                type="text"
                inputMode="numeric"
                placeholder="Auto"
                value={newBoxWeight}
                onChange={(e) => setNewBoxWeight(e.target.value)}
                disabled={saving}
              />
            </AdminFormField>
            <button
              onClick={() => void addPreset()}
              disabled={saving}
              className="h-10 rounded-md bg-foreground px-3 text-sm font-semibold text-white shadow-sm transition-colors hover:bg-foreground disabled:opacity-60 flex items-center justify-center gap-1.5"
            >
              <Plus className="h-4 w-4" />
              Add
            </button>
          </div>
          <p className="text-xs leading-relaxed text-muted-foreground">
            <strong>Box weight (g)</strong> is the weight of the empty carton plus tape and
            void fill — weigh a packed-but-empty box once and enter it here. It is optional:
            when blank, the system estimates it from the box&apos;s surface area.
          </p>
        </div>
      )}

      {/* Packaging weight override */}
      <div className="pt-4 border-t border-border/20 flex flex-col gap-3">
        <p className="text-xs font-bold text-muted-foreground uppercase tracking-wider">
          Packaging Weight
        </p>
        <p className="text-xs leading-relaxed text-muted-foreground">
          Couriers weigh the <strong>sealed parcel</strong> — products plus carton, tape and
          void fill. This packaging weight is included in every rate quote and shipment
          booking. By default it is <strong>estimated automatically</strong> from the shipping
          box&apos;s surface area; set a flat gram value here to override the estimate for all
          boxes without their own box weight. Leave empty for automatic.
        </p>
        <div className="flex flex-col gap-3 sm:flex-row sm:items-center">
          <input
            className={cn(inputClass, "sm:max-w-56")}
            type="text"
            inputMode="numeric"
            placeholder="Automatic (estimated)"
            aria-label="Flat packaging weight override in grams"
            value={packagingWeightInput}
            onChange={(e) => setPackagingWeightInput(e.target.value)}
            disabled={saving || !canWrite}
          />
          {canWrite && (
            <button
              onClick={() => void savePackagingWeight()}
              disabled={saving}
              className="h-10 rounded-md bg-foreground px-4 text-sm font-semibold text-white shadow-sm transition-colors hover:bg-foreground disabled:opacity-60"
            >
              Save packaging weight
            </button>
          )}
        </div>
      </div>

      {presets.length === 0 && !canWrite && (
        <p className="text-sm text-muted-foreground">No box presets configured.</p>
      )}
    </div>
  );
}
