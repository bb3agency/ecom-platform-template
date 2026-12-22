import * as ipaddr from 'ipaddr.js';
import { isIpAllowlisted, parseWebhookIpAllowlist } from './webhook-allowlist';

/**
 * Cloudflare's published edge ranges (https://www.cloudflare.com/ips/, last changed 2023-09-28).
 * A visitor never connects from these: seeing one as the client address means the real address
 * was lost on the way in.
 */
const CLOUDFLARE_RANGES = parseWebhookIpAllowlist(
  [
    '103.21.244.0/22', '103.22.200.0/22', '103.31.4.0/22', '104.16.0.0/13', '104.24.0.0/14',
    '108.162.192.0/18', '131.0.72.0/22', '141.101.64.0/18', '162.158.0.0/15', '172.64.0.0/13',
    '173.245.48.0/20', '188.114.96.0/20', '190.93.240.0/20', '197.234.240.0/22', '198.41.128.0/17',
    '2400:cb00::/32', '2606:4700::/32', '2803:f800::/32', '2405:b500::/32', '2405:8100::/32',
    '2a06:98c0::/29', '2c0f:f248::/32'
  ].join(',')
);

const INTERNAL_RANGES = new Set(['private', 'loopback', 'linkLocal', 'uniqueLocal', 'carrierGradeNat', 'unspecified']);

/**
 * True when the address is known to belong to infrastructure rather than to one visitor: our own
 * proxy, an internal network or Cloudflare. All visitors then look the same, so a limit counted
 * against the address is a limit on the whole store.
 */
export function isSharedClientAddress(clientIp: string): boolean {
  if (!ipaddr.isValid(clientIp)) return true;
  // `::ffff:10.0.0.1` is how a dual-stack socket reports an IPv4 client.
  const address = ipaddr.process(clientIp);
  if (INTERNAL_RANGES.has(address.range())) return true;

  const ip = address.toString();
  // `isIpAllowlisted` answers true for an empty list.
  const trustedProxies = parseWebhookIpAllowlist(process.env.TRUSTED_PROXY_ALLOWLIST_CIDR);
  return (trustedProxies.length > 0 && isIpAllowlisted(ip, trustedProxies)) || isIpAllowlisted(ip, CLOUDFLARE_RANGES);
}
