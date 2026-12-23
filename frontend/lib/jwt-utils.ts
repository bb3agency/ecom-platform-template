export interface AccessTokenClaims {
  sub?: string;
  role?: string;
  permissions?: string[];
  iat?: number;
  exp?: number;
}

export function parseAccessTokenClaims(token: string): AccessTokenClaims | null {
  const parts = token.split(".");
  if (parts.length < 2) {
    return null;
  }

  try {
    const payload = parts[1].replace(/-/g, "+").replace(/_/g, "/");
    const padded = payload.padEnd(payload.length + ((4 - (payload.length % 4)) % 4), "=");
    return JSON.parse(atob(padded)) as AccessTokenClaims;
  } catch {
    return null;
  }
}

/** Whether the token was issued to this account. What either side does not say is not compared. */
export function isTokenOfAccount(
  token: string,
  account: { id?: string; role?: string },
): boolean {
  const claims = parseAccessTokenClaims(token);
  const differs = (a?: string, b?: string) => Boolean(a && b && a !== b);
  return !differs(claims?.sub, account.id) && !differs(claims?.role, account.role);
}

/** The session's token and when this device received it. */
let received: { token: string; atMs: number } | null = null;

export function noteAccessTokenReceived(token: string): void {
  if (received?.token !== token) received = { token, atMs: Date.now() };
}

/**
 * When the token expires, on this device's clock. For the session's token that is its lifetime
 * counted from its arrival, because the device clock may differ from the server's by any amount.
 */
export function getAccessTokenExpiryMs(token: string): number | null {
  const claims = parseAccessTokenClaims(token);
  if (typeof claims?.exp !== "number") {
    return null;
  }
  if (received?.token === token && typeof claims.iat === "number") {
    return received.atMs + (claims.exp - claims.iat) * 1000;
  }
  return claims.exp * 1000;
}

/** True when the JWT is not expired (with a few seconds to spare for the next request). */
export function isAccessTokenUsable(
  token: string,
  nowMs: number = Date.now(),
): boolean {
  const expMs = getAccessTokenExpiryMs(token);
  if (expMs === null) {
    return false;
  }
  return expMs > nowMs + 5_000;
}
