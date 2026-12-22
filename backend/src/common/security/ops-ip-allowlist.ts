import * as ipaddr from 'ipaddr.js';
import { isIpAllowlisted, parseWebhookIpAllowlist } from './webhook-allowlist';

export type OpsIpAllowlistVerdict = 'unrestricted' | 'allowed' | 'not_allowed';

/**
 * Whether per-operator IP allowlists block requests. Ships OFF: before this setting existed the
 * lists were stored but never checked, so stored values may be wrong.
 */
export function isOpsIpAllowlistEnforced(): boolean {
  return process.env.OPS_IP_ALLOWLIST_ENFORCED?.trim().toLowerCase() === 'true';
}

/** True for a single IPv4/IPv6 address or a CIDR range. */
export function isValidIpAllowlistEntry(entry: string): boolean {
  const value = entry.trim();
  if (!value || /[\s,]/.test(value)) return false;
  // `ipaddr.isValid` also accepts shorthand such as "10.1"; require the full dotted form.
  const [address = ''] = value.split('/');
  if (!address.includes(':') && !ipaddr.IPv4.isValidFourPartDecimal(address)) return false;
  return value.includes('/') ? ipaddr.isValidCIDR(value) : ipaddr.isValid(value);
}

/**
 * Checks a client IP against one operator's stored list. An empty list means unrestricted.
 * Unreadable stored entries match nothing; they are returned so the caller can log them.
 */
export function checkOpsIpAllowlist(
  clientIp: string,
  allowlist: readonly string[] | null | undefined
): { verdict: OpsIpAllowlistVerdict; invalidEntries: string[] } {
  const entries = (allowlist ?? []).map((entry) => entry.trim()).filter(Boolean);
  if (entries.length === 0) return { verdict: 'unrestricted', invalidEntries: [] };

  const valid = entries.filter(isValidIpAllowlistEntry);
  const invalidEntries = entries.filter((entry) => !isValidIpAllowlistEntry(entry));
  // `::ffff:203.0.113.7` is how a dual-stack socket reports an IPv4 client.
  const ip = ipaddr.isValid(clientIp) ? ipaddr.process(clientIp).toString() : clientIp;
  const allowed = valid.length > 0 && isIpAllowlisted(ip, parseWebhookIpAllowlist(valid.join(',')));
  return { verdict: allowed ? 'allowed' : 'not_allowed', invalidEntries };
}
