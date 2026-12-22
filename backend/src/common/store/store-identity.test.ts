import { afterEach, describe, expect, it, vi } from 'vitest';
import { findMissingStoreDetails, resolveStoreWebsiteUrl } from './store-identity';

const labels = (settings: Parameters<typeof findMissingStoreDetails>[0]) =>
  findMissingStoreDetails(settings).map((item) => item.label);
const complete = { storeName: 'Acme', sellerLegalName: 'Acme LLP', sellerAddress: '1 Road', sellerState: 'Kerala' };

describe('store identity', () => {
  afterEach(() => vi.unstubAllEnvs());

  it('uses the deployed address when none is saved, and prefers a saved one', () => {
    vi.stubEnv('STOREFRONT_URL', 'https://deployed.test');
    expect(resolveStoreWebsiteUrl(null)).toBe('https://deployed.test');
    expect(resolveStoreWebsiteUrl({ websiteUrl: '  ' })).toBe('https://deployed.test');
    expect(resolveStoreWebsiteUrl({ websiteUrl: 'https://saved.test' })).toBe('https://saved.test');
  });

  it('asks for nothing once the details an invoice needs are there', () => {
    expect(labels(complete)).toEqual([]);
    // An invoice falls back to the store name when there is no legal name.
    expect(labels({ ...complete, sellerLegalName: null })).toEqual([]);
    expect(labels({ ...complete, sellerAddress: ' ' })).toEqual(['Store Address']);
  });

  it('asks for every detail on a store that was never set up', () => {
    expect(labels(null)).toEqual([
      'Store Name',
      'Seller Legal Name',
      'Store Address',
      'Operating State'
    ]);
  });
});
