import type { AdminStoreProfile } from "@/lib/admin-api";

/** Store profile fields edited as text on the settings page. The logo has its own controls. */
const STORE_PROFILE_FIELDS = [
  "storeName",
  "sellerLegalName",
  "sellerAddress",
  "sellerState",
  "contactPhone",
  "contactEmail",
  "gstin",
  "fssaiNumber",
  "facebookUrl",
  "instagramUrl",
] as const;

export type StoreProfileField = (typeof STORE_PROFILE_FIELDS)[number];

/**
 * Body of PATCH /admin/settings/store: only the fields the admin changed, with null for one
 * they emptied. A field they did not touch is never sent, so it can never be cleared.
 */
export function buildStoreProfileUpdate(
  saved: Pick<AdminStoreProfile, StoreProfileField>,
  form: Record<StoreProfileField, string>,
): Partial<Record<StoreProfileField, string | null>> {
  const update: Partial<Record<StoreProfileField, string | null>> = {};
  for (const field of STORE_PROFILE_FIELDS) {
    const value = form[field].trim();
    if (value === (saved[field] ?? "").trim()) continue;
    update[field] = (field === "gstin" ? value.toUpperCase() : value) || null;
  }
  return update;
}

function isWebAddress(value: string): boolean {
  try {
    return ["http:", "https:"].includes(new URL(value).protocol);
  } catch {
    return false;
  }
}

function isPhoneNumber(value: string): boolean {
  const digits = value.replace(/\D/g, "").length;
  return /^\+?[\d\s()-]+$/.test(value) && digits >= 7 && digits <= 15;
}

const WEB_ADDRESS_MESSAGE = "Enter the full address, starting with https://.";

/** What the server accepts, field by field. */
const FIELD_CHECKS: Partial<Record<StoreProfileField, { ok: (value: string) => boolean; message: string }>> = {
  gstin: {
    ok: (value) => /^[0-9]{2}[A-Z]{5}[0-9]{4}[A-Z][0-9A-Z]Z[0-9A-Z]$/.test(value),
    message: "This is not a valid GSTIN. It has 15 characters, for example 29AAAAA1111A1Z1.",
  },
  fssaiNumber: { ok: (value) => /^\d{14}$/.test(value), message: "An FSSAI number has 14 digits." },
  contactPhone: {
    ok: isPhoneNumber,
    message: "Enter a phone number with 7 to 15 digits, for example +91 98765 43210.",
  },
  facebookUrl: { ok: isWebAddress, message: WEB_ADDRESS_MESSAGE },
  instagramUrl: { ok: isWebAddress, message: WEB_ADDRESS_MESSAGE },
};

/**
 * Problems in the fields about to be sent, by field. Emptied fields are fine, and a field the
 * admin did not touch is not checked, so an older odd value never blocks another change.
 */
export function checkStoreProfileUpdate(
  update: Partial<Record<StoreProfileField, string | null>>,
): Partial<Record<StoreProfileField, string>> {
  const errors: Partial<Record<StoreProfileField, string>> = {};
  for (const field of STORE_PROFILE_FIELDS) {
    const value = update[field];
    const check = FIELD_CHECKS[field];
    if (value && check && !check.ok(value)) errors[field] = check.message;
  }
  return errors;
}
