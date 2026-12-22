import { afterEach, describe, expect, it, vi } from 'vitest';
import { checkOpsIpAllowlist, isOpsIpAllowlistEnforced, isValidIpAllowlistEntry } from './ops-ip-allowlist';

describe('ops IP allowlist', () => {
  afterEach(() => vi.unstubAllEnvs());

  it.each([
    ['203.0.113.7', ['203.0.113.7'], 'allowed'],
    ['203.0.113.7', ['203.0.113.0/24'], 'allowed'],
    ['203.0.114.7', ['203.0.113.0/24'], 'not_allowed'],
    ['::ffff:203.0.113.7', ['203.0.113.0/24'], 'allowed'],
    ['2001:db8::1', ['2001:db8::/32'], 'allowed'],
    ['2001:db9::1', ['2001:db8::/32', '203.0.113.7'], 'not_allowed'],
    ['203.0.113.7', [], 'unrestricted'],
    ['203.0.113.7', ['  '], 'unrestricted'],
    ['not-an-ip', ['203.0.113.0/24'], 'not_allowed']
  ])('%s against %j is %s', (ip, list, verdict) => {
    expect(checkOpsIpAllowlist(ip, list).verdict).toBe(verdict);
  });

  it('never matches an unreadable stored entry, and reports it', () => {
    expect(checkOpsIpAllowlist('203.0.113.7', ['office', '203.0.113.999'])).toEqual({
      verdict: 'not_allowed',
      invalidEntries: ['office', '203.0.113.999']
    });
  });

  it('validates entries', () => {
    for (const ok of ['203.0.113.7', '10.0.0.0/8', '2001:db8::1', '2001:db8::/32']) expect(isValidIpAllowlistEntry(ok)).toBe(true);
    for (const bad of ['', 'office', '10.1', '10.0.0.0/33', '203.0.113.7,10.0.0.1', '10.1/16']) {
      expect(isValidIpAllowlistEntry(bad)).toBe(false);
    }
  });

  it('is off unless explicitly set to true', () => {
    vi.stubEnv('OPS_IP_ALLOWLIST_ENFORCED', '');
    expect(isOpsIpAllowlistEnforced()).toBe(false);
    vi.stubEnv('OPS_IP_ALLOWLIST_ENFORCED', 'true');
    expect(isOpsIpAllowlistEnforced()).toBe(true);
  });
});
