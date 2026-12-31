/** Shown to customers when the merchant has not entered a store name. */
export const DEFAULT_STORE_NAME = 'Our Store';

export type StoreIdentitySettings = {
  storeName?: string | null;
  websiteUrl?: string | null;
  sellerLegalName?: string | null;
  sellerAddress?: string | null;
  sellerState?: string | null;
} | null;

export type MissingStoreDetail = {
  /** Field label exactly as Admin > Settings > Store shows it. */
  label: string;
  /** What does not work until it is filled in. */
  effect: string;
};

const isBlank = (value: string | null | undefined): boolean => (value ?? '').trim().length === 0;

/**
 * The store's public address: the saved value, else STOREFRONT_URL, which every production
 * deployment must set (see app.config.ts). No admin screen edits the saved value.
 */
export function resolveStoreWebsiteUrl(settings: StoreIdentitySettings): string {
  return (settings?.websiteUrl ?? '').trim() || (process.env.STOREFRONT_URL ?? '').trim();
}

/**
 * Email data with the saved store name, which the templates show as the sender. Without a saved
 * name the data stays as it is, and the templates use their own name for the store.
 *
 * @param data - What the sender of the email passed on.
 * @param savedName - `StoreSettings.storeName`.
 * @returns The data to render the email with.
 */
export function withSavedStoreName(
  data: Record<string, unknown>,
  savedName: string | null | undefined
): Record<string, unknown> {
  const storeName = (savedName ?? '').trim();
  return storeName ? { ...data, storeName } : data;
}

/**
 * Store details the merchant still has to enter. The seller rules mirror what invoice
 * generation refuses to work without. They do not depend on the GST switch: with it off, an
 * order still gets a plain invoice. GSTIN and FSSAI are optional there, so they are here.
 */
export function findMissingStoreDetails(settings: StoreIdentitySettings): MissingStoreDetail[] {
  const missing: MissingStoreDetail[] = [];
  if (isBlank(settings?.storeName)) {
    missing.push({
      label: 'Store Name',
      effect: `Customer emails and messages say "${DEFAULT_STORE_NAME}" instead of your store's name.`
    });
  }
  const effect = 'Invoices cannot be created without it.';
  if (isBlank(settings?.sellerLegalName) && isBlank(settings?.storeName)) {
    missing.push({ label: 'Seller Legal Name', effect });
  }
  if (isBlank(settings?.sellerAddress)) missing.push({ label: 'Store Address', effect });
  if (isBlank(settings?.sellerState)) missing.push({ label: 'Operating State', effect });
  return missing;
}
