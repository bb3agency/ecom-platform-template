/** Shown on the queue screen in place of a one-time code, a token or a password. */
export const HIDDEN = '[hidden]';

const SECRET_KEY = /otp|token|password|passcode|secret/i;
/** Job ids and names can contain "otp" and are needed to act on the job. */
const PLAIN_KEYS = new Set(['id', 'jobId', 'name']);

function hideInText(text: string): string {
  return (
    text
      // ...?token=abc in a link
      .replace(/([?&#][^=&\s"]*(?:otp|token|code|secret)[^=&\s"]*=)[^&#\s"'<>\\]+/gi, `$1${HIDDEN}`)
      // "token":"abc" in JSON kept as text
      .replace(/("[^"\\]*(?:otp|token|password|passcode|secret)[^"\\]*"\s*:\s*")[^"\\]+/gi, `$1${HIDDEN}`)
      // OTP 123456, code: 123456
      .replace(/\b(otp|code)\b([^\d\n]{0,20})\d{6}\b/gi, `$1$2${HIDDEN}`)
  );
}

function isSecretField(key: string, value: unknown): boolean {
  if (typeof value !== 'string' && typeof value !== 'number') return false;
  // `code` is also the name of error codes such as P2002; a one-time code is six digits.
  return SECRET_KEY.test(key) || (key === 'code' && /^\d{6}$/.test(String(value)));
}

/** A copy of what the queue screen is about to show, without one-time codes, tokens, passwords or links that carry them. */
export function hideOneTimeSecrets(value: unknown): unknown {
  if (typeof value === 'string') return hideInText(value);
  if (Array.isArray(value)) return value.map(hideOneTimeSecrets);
  if (typeof value !== 'object' || value === null) return value;
  const prototype: unknown = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) return value;
  return Object.fromEntries(
    Object.entries(value).map(([key, item]) => {
      if (PLAIN_KEYS.has(key) && typeof item === 'string') return [key, item];
      return [key, isSecretField(key, item) ? HIDDEN : hideOneTimeSecrets(item)];
    })
  );
}
