import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  fetchPublicStoreConfigClient,
  getPublicStoreConfig,
  parsePublicStoreConfig,
} from "@/lib/storefront-settings";

const STORE_FIELDS = {
  storeName: null,
  storeAddress: null,
  storeState: null,
  contactEmail: null,
  contactPhone: null,
  facebookUrl: null,
  instagramUrl: null,
};

const FAIL_CLOSED_EXPECTED = {
  isCodEnabled: false,
  minOrderValuePaise: 0,
  mobileOtpSignupEnabled: false,
  couponsEnabled: false,
  reviewsEnabled: false,
  galleryEnabled: false,
  returnsEnabled: false,
  deliveryEnabled: true, // the one flag that fails OPEN
  selfDeliveryChargePaise: 0,
  wishlistEnabled: false,
  gstInvoicingEnabled: false,
  ...STORE_FIELDS,
  authChallenge: { required: false, provider: "turnstile", siteKey: null },
  configAvailable: false,
};

describe("storefront-settings", () => {
  const originalFetch = global.fetch;
  const originalApiBase = process.env.NEXT_PUBLIC_API_BASE_URL;

  beforeEach(() => {
    process.env.NEXT_PUBLIC_API_BASE_URL = "http://localhost:3101/api/v1";
  });

  afterEach(() => {
    global.fetch = originalFetch;
    if (originalApiBase === undefined) {
      delete process.env.NEXT_PUBLIC_API_BASE_URL;
    } else {
      process.env.NEXT_PUBLIC_API_BASE_URL = originalApiBase;
    }
    vi.restoreAllMocks();
  });

  it("returns fail-closed defaults when fetch fails", async () => {
    global.fetch = vi.fn().mockRejectedValue(new Error("network down")) as typeof fetch;
    await expect(getPublicStoreConfig()).resolves.toEqual(FAIL_CLOSED_EXPECTED);
  });

  it("parses enveloped store config responses", async () => {
    global.fetch = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({
        success: true,
        data: {
          isCodEnabled: true,
          minOrderValuePaise: 50000,
          mobileOtpSignupEnabled: true,
          couponsEnabled: true,
          reviewsEnabled: false,
          galleryEnabled: false,
          returnsEnabled: false,
          wishlistEnabled: true,
          gstInvoicingEnabled: true,
        },
      }),
    }) as typeof fetch;

    await expect(getPublicStoreConfig()).resolves.toEqual({
      isCodEnabled: true,
      minOrderValuePaise: 50000,
      mobileOtpSignupEnabled: true,
      couponsEnabled: true,
      reviewsEnabled: false,
      galleryEnabled: false,
      returnsEnabled: false,
      deliveryEnabled: true, // not sent by an older backend
      selfDeliveryChargePaise: 0,
      wishlistEnabled: true,
      gstInvoicingEnabled: true,
      ...STORE_FIELDS,
      authChallenge: { required: false, provider: "turnstile", siteKey: null },
      configAvailable: true,
    });
  });

  it("returns fail-closed defaults for non-OK responses", async () => {
    global.fetch = vi.fn().mockResolvedValue({
      ok: false,
      json: async () => ({ error: "down" }),
    }) as typeof fetch;

    await expect(getPublicStoreConfig()).resolves.toEqual(FAIL_CLOSED_EXPECTED);
  });

  it("parsePublicStoreConfig handles raw responses", () => {
    expect(
      parsePublicStoreConfig({
        isCodEnabled: true,
        minOrderValuePaise: 25000,
        mobileOtpSignupEnabled: false,
        couponsEnabled: true,
        reviewsEnabled: true,
        galleryEnabled: false,
        returnsEnabled: false,
        wishlistEnabled: false,
        gstInvoicingEnabled: false,
      }),
    ).toEqual({
      isCodEnabled: true,
      minOrderValuePaise: 25000,
      mobileOtpSignupEnabled: false,
      couponsEnabled: true,
      reviewsEnabled: true,
      galleryEnabled: false,
      returnsEnabled: false,
      deliveryEnabled: true, // not sent by an older backend
      selfDeliveryChargePaise: 0,
      wishlistEnabled: false,
      gstInvoicingEnabled: false,
      ...STORE_FIELDS,
      authChallenge: { required: false, provider: "turnstile", siteKey: null },
      configAvailable: true,
    });
  });

  it("fetchPublicStoreConfigClient uses browser API base", async () => {
    global.fetch = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({
        data: {
          isCodEnabled: false,
          minOrderValuePaise: 0,
          mobileOtpSignupEnabled: true,
          couponsEnabled: false,
          reviewsEnabled: false,
          galleryEnabled: false,
          returnsEnabled: false,
          wishlistEnabled: false,
          gstInvoicingEnabled: false,
        },
      }),
    }) as typeof fetch;

    await expect(fetchPublicStoreConfigClient()).resolves.toEqual({
      isCodEnabled: false,
      minOrderValuePaise: 0,
      mobileOtpSignupEnabled: true,
      couponsEnabled: false,
      reviewsEnabled: false,
      galleryEnabled: false,
      returnsEnabled: false,
      deliveryEnabled: true, // not sent by an older backend
      selfDeliveryChargePaise: 0,
      wishlistEnabled: false,
      gstInvoicingEnabled: false,
      ...STORE_FIELDS,
      authChallenge: { required: false, provider: "turnstile", siteKey: null },
      configAvailable: true,
    });
    expect(global.fetch).toHaveBeenCalledWith(
      "http://localhost:3101/api/v1/store/config",
      { cache: "no-store" },
    );
  });

  describe("deliveryEnabled", () => {
    it("is off only when the backend says false", () => {
      expect(parsePublicStoreConfig({ deliveryEnabled: false }).deliveryEnabled).toBe(false);
      expect(parsePublicStoreConfig({ deliveryEnabled: true }).deliveryEnabled).toBe(true);
    });

    it("stays on for a missing, null or malformed value", () => {
      expect(parsePublicStoreConfig({}).deliveryEnabled).toBe(true);
      expect(parsePublicStoreConfig({ deliveryEnabled: null }).deliveryEnabled).toBe(true);
      expect(parsePublicStoreConfig({ deliveryEnabled: "false" }).deliveryEnabled).toBe(true);
    });

    it("reads the owner's delivery charge only while delivery is off", () => {
      const charge = (body: unknown) => parsePublicStoreConfig(body).selfDeliveryChargePaise;
      expect(charge({ deliveryEnabled: false, selfDeliveryChargePaise: 5_000 })).toBe(5_000);
      expect(charge({ deliveryEnabled: true, selfDeliveryChargePaise: 5_000 })).toBe(0);
      expect(charge({ deliveryEnabled: false })).toBe(0);
      expect(charge({ deliveryEnabled: false, selfDeliveryChargePaise: -1 })).toBe(0);
    });

    it("stays on when the settings cannot be reached", async () => {
      global.fetch = vi.fn().mockRejectedValue(new Error("network down")) as typeof fetch;
      await expect(fetchPublicStoreConfigClient()).resolves.toMatchObject({
        deliveryEnabled: true,
        configAvailable: false,
      });
    });
  });
});
