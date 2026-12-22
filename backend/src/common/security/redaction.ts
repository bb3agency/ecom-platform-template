const SENSITIVE_KEY_PATTERN =
  /(authorization|token|secret|password|cookie|session|signature|api[_-]?key|bearer|refresh|csrf|credential|private[_-]?key|client[_-]?secret|set-cookie|otp|passcode)/i;

/**
 * Keys the pattern above matches that are not credentials. They identify a resource to
 * its own owner, and clients need them back when an idempotent response is replayed.
 */
const REPLAY_SAFE_KEYS = new Set(['checkoutSessionId', 'pickupTokenNumber']);

function redactStringValue(value: string, maxLength = 512): string {
  const trimmed = value.trim();
  if (trimmed.length <= maxLength) {
    return trimmed;
  }
  return `${trimmed.slice(0, maxLength)}…`;
}

/**
 * Redaction for a response that will be sent to the client again (idempotency replay).
 * Credentials are still never stored, but everything else must survive byte for byte:
 * redactSensitiveData also trims, truncates long strings and cuts deep objects, which is
 * right for logs and corrupts a replayed response.
 */
export function redactForReplay(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map((entry) => redactForReplay(entry));
  }
  if (value === null || typeof value !== 'object') {
    return value;
  }
  const sanitized: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(value)) {
    // A boolean or null under a matching key (`mobileOtpSignupEnabled`) is a setting, not a secret.
    const carriesNoSecret = entry === null || typeof entry === 'boolean' || REPLAY_SAFE_KEYS.has(key);
    sanitized[key] =
      SENSITIVE_KEY_PATTERN.test(key) && !carriesNoSecret ? '[REDACTED]' : redactForReplay(entry);
  }
  return sanitized;
}

export function redactSensitiveData(value: unknown, depth = 0): unknown {
  if (depth > 5) {
    return '[REDACTED_DEPTH_LIMIT]';
  }

  if (value === null || value === undefined) {
    return value;
  }

  if (typeof value === 'string') {
    return redactStringValue(value);
  }

  if (typeof value !== 'object') {
    return value;
  }

  if (Array.isArray(value)) {
    return value.map((entry) => redactSensitiveData(entry, depth + 1));
  }

  const sanitized: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(value)) {
    if (SENSITIVE_KEY_PATTERN.test(key)) {
      sanitized[key] = '[REDACTED]';
      continue;
    }
    sanitized[key] = redactSensitiveData(entry, depth + 1);
  }
  return sanitized;
}
