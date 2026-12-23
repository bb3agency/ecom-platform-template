import { isSignInEmail } from './sign-in-emails';

/** Messages with a one-time code. A newer one replaces the code of the one before. */
const ONE_TIME_CODE_TEMPLATES: ReadonlySet<string> = new Set([
  'OtpVerification',
  'CustomerOtpVerification',
  'OpsActionOtp'
]);

export function isOneTimeCodeMessage(template: string): boolean {
  return ONE_TIME_CODE_TEMPLATES.has(template);
}

/**
 * Until when the code or link in a message works (ms since 1970). Null for every other message, and
 * for one that does not say. `expiresAt` is beside `data`, or inside it when the text shows it too.
 */
export function messageExpiresAt(payload: unknown): number | null {
  if (typeof payload !== 'object' || payload === null) return null;
  const { template, expiresAt, data } = payload as { template?: unknown; expiresAt?: unknown; data?: unknown };
  if (typeof template !== 'string' || !isSignInEmail(template)) return null;
  const value = expiresAt ?? (data as { expiresAt?: unknown } | null | undefined)?.expiresAt;
  const time = typeof value === 'string' ? Date.parse(value) : NaN;
  return Number.isNaN(time) ? null : time;
}
