import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

/** Which location of the nginx template takes an address, by the rules of nginx itself. */

type Location = { modifier: string; pattern: string; body: string };

const template = readFileSync(path.resolve(__dirname, '../../../nginx/client.conf.template'), 'utf8');
const locations: Location[] = [...template.matchAll(/^ {2}location (?:(=|\^~|~\*?) )?(\/\S*|\^\S+) \{\n([\s\S]*?)^ {2}\}/gm)].map(
  ([, modifier = '', pattern = '', body = '']) => ({ modifier, pattern, body })
);

/** nginx compares the decoded path, with double slashes and dot segments resolved. */
function comparedPath(address: string): string {
  const decoded = decodeURIComponent(address.split('?')[0]!).replace(/\/{2,}/g, '/');
  return path.posix.normalize(decoded);
}

/** `=`, then the longest prefix if it is a `^~`, then the first regular expression, then the longest prefix. */
function locationFor(address: string): Location {
  const uri = comparedPath(address);
  const exact = locations.find(({ modifier, pattern }) => modifier === '=' && pattern === uri);
  if (exact) return exact;
  const prefix = locations
    .filter(({ modifier, pattern }) => (modifier === '' || modifier === '^~') && uri.startsWith(pattern))
    .sort((a, b) => b.pattern.length - a.pattern.length)[0]!;
  if (prefix.modifier === '^~') return prefix;
  return (
    locations.find(({ modifier, pattern }) => modifier.startsWith('~') && new RegExp(pattern, modifier === '~*' ? 'i' : '').test(uri)) ??
    prefix
  );
}

const zoneFor = (address: string) => /limit_req zone=(\w+)/.exec(locationFor(address).body)?.[1];

describe('nginx locations', () => {
  it('are all read from the template', () => {
    expect(locations).toHaveLength(template.match(/^ {2}location (?!@)/gm)!.length);
  });

  it.each([
    ['/api/v1/health', 'api_health'],
    ['/api/v1/auth/refresh', 'api_default'],
    ['/api/v1/auth/otp-channel', 'api_default'],
    ['/api/v1/auth/login', 'api_auth'],
    ['/api/v1/auth/send-otp', 'api_auth'],
    ['/api/v1/auth/admin/otp-channel', 'api_auth'],
    ['/api/v1/orders', 'api_checkout'],
    ['/api/v1/payments/confirm-prepaid', 'api_checkout'],
    ['/api/v1/admin/gallery', 'api_admin'],
    ['/api/v1/admin/orders', 'api_admin'],
    ['/api/v1/products/honey', 'api_catalog'],
    ['/api/v1/cart/items', 'api_cart'],
    ['/api/v1/cart', 'api_cart'],
    ['/api/v1/cart?x=1', 'api_cart'],
    ['/api/v1/wishlist', 'api_cart'],
    ['/api/v1/users/me', 'api_cart'],
    ['/api/v1/users/me/addresses', 'api_cart'],
    ['/api/v1/cartoon', 'api_default'],
    ['/api/v1/maintenance/status', 'api_default'],
    ['/api/v1/payments/webhook', 'api_webhook'],
    ['/api/v1/shipping/webhook', 'api_webhook'],
    ['/api/v1/ops/session', 'api_admin'],
    ['/api/v1/store/config', 'api_default'],
    ['//api/v1/auth/login', 'api_auth'],
    ['/%61pi/v1/auth/login', 'api_auth'],
    ['/api%2Fv1/auth/login', 'api_auth'],
    ['/x/%2e%2e/api/v1/auth/login', 'api_auth']
  ])('%s is counted in %s', (address, zone) => {
    expect(zoneFor(address)).toBe(zone);
  });

  it.each(['/api/v1/cart', '/api/v1/wishlist', '/api/v1/users/me', '/api/v1/cart/items'])(
    '%s asks the maintenance gate first',
    (address) => {
      const { body } = locationFor(address);
      expect(body).toContain('auth_request /_maintenance_gate;');
      expect(body).toContain('error_page 401 =503 /maintenance.html;');
    }
  );

  // Measured on the stand (L9): up to 20 calls a minute per shopper, and one address can stand for many.
  it.each([
    ['api_default', 40 * 20],
    ['api_cart', 40 * 10],
    ['api_catalog', 40 * 10],
    ['api_checkout', 40 * 2]
  ])('%s has room for 40 shoppers behind one address', (zone, calls) => {
    const zones = readFileSync(path.resolve(__dirname, '../../../nginx/rate-zones.conf.template'), 'utf8');
    expect(Number(new RegExp(`zone=${zone}:\\d+m rate=(\\d+)r/m;`).exec(zones)?.[1])).toBeGreaterThanOrEqual(calls);
  });

  it('gives a busy backend time to answer the maintenance gate, but less than the shop waits for an answer', () => {
    const { body } = locationFor('/_maintenance_gate');
    const seconds = (name: string) => Number(new RegExp(`${name} (\\d+)s;`).exec(body)?.[1]);
    expect(seconds('proxy_connect_timeout')).toBe(5);
    expect(seconds('proxy_send_timeout')).toBe(10);
    // The browser gives up after 30 seconds (frontend/lib/api.ts).
    expect(seconds('proxy_read_timeout')).toBe(15);
  });

  it.each(['/API/v1/auth/login', '/Api/v1/health', '/%41PI/v1/orders', '//aPI//v1/cart', '/_next/data/build/api/v1/health.json', '/_next/data/'])(
    '%s is answered with a 404',
    (address) => {
      expect(locationFor(address).body.trim()).toBe('return 404;');
    }
  );

  it.each([
    ['/', '/'],
    ['/products/API', '/'],
    ['/apiary', '/'],
    ['/API', '/'],
    ['/Products', '/'],
    ['/_next/image?url=%2Fapi%2Fv1%2Fmedia%2Fa.png', '/'],
    ['/_next/static/chunks/a.js', '/'],
    ['/admin/orders', '/'],
    ['/ops', '/ops'],
    ['/ops/login', '/ops']
  ])('%s goes to the shop', (address, pattern) => {
    const location = locationFor(address);
    expect(location.pattern).toBe(pattern);
    expect(location.body).toContain('proxy_pass http://127.0.0.1:${STOREFRONT_PORT};');
  });
});
