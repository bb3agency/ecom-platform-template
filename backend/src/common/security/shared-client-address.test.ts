import { afterEach, describe, expect, it, vi } from 'vitest';
import { isSharedClientAddress } from './shared-client-address';

describe('isSharedClientAddress', () => {
  afterEach(() => vi.unstubAllEnvs());

  it('recognises internal, Cloudflare and unreadable addresses', () => {
    vi.stubEnv('TRUSTED_PROXY_ALLOWLIST_CIDR', '');
    for (const ip of ['127.0.0.1', '::1', '172.18.0.1', '::ffff:10.0.0.4', 'fd00::1', '172.68.1.9', '2606:4700::1', 'unknown']) {
      expect(isSharedClientAddress(ip), ip).toBe(true);
    }
  });

  it('treats a public visitor as one visitor, with or without a trusted-proxy list', () => {
    for (const list of ['', '198.51.100.0/24']) {
      vi.stubEnv('TRUSTED_PROXY_ALLOWLIST_CIDR', list);
      expect(isSharedClientAddress('49.205.10.20')).toBe(false);
      expect(isSharedClientAddress('2401:4900::7')).toBe(false);
    }
    expect(isSharedClientAddress('198.51.100.8')).toBe(true);
  });
});
