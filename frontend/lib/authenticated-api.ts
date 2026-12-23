import { apiClient, ApiError, type ApiClientOptions } from "@/lib/api";
import { refreshAccessTokenOnce } from "@/lib/restore-auth-session";
import { shouldAttemptTokenRefresh, shouldForceLogin } from "@/lib/error-messages";
import { isTransientRequestError } from "@/lib/transient-error";
import { isTokenOfAccount, parseAccessTokenClaims } from "@/lib/jwt-utils";

export interface AuthenticatedApiDeps {
  getAccessToken: () => string | null;
  setAccessToken: (token: string) => void;
  onAuthFailure: () => void;
}

type AuthenticatedOptions = ApiClientOptions & {
  _retryAfterRefresh?: boolean;
  _retriedAfterRateLimit?: boolean;
};

const RATE_LIMIT_RETRY_DELAY_MS = 1200;

/**
 * Refresh the session after a 401 and store the new token. Rejects with the error the
 * caller should see: the refresh problem itself when it was transient (the session may be
 * fine, so the user stays signed in), otherwise `originalError` after ending the session.
 *
 * `usedToken` is the token of the refused request. When the refresh cookie now belongs to another
 * account (a sign-in in another tab), the request must not be repeated there: `originalError` too.
 */
export async function refreshSessionToken(
  deps: AuthenticatedApiDeps,
  originalError: unknown,
  usedToken: string | null,
): Promise<string> {
  let refreshedToken: string;
  try {
    // Single-flight: concurrent 401s (parallel admin GETs at token expiry)
    // collapse into ONE /auth/refresh call — see refreshAccessTokenOnce.
    refreshedToken = (await refreshAccessTokenOnce()).accessToken;
  } catch (refreshError) {
    // A timeout, 429 or 5xx on /auth/refresh does not mean the session is gone:
    // keep it and report the real problem, so the caller can simply retry.
    if (isTransientRequestError(refreshError)) {
      throw refreshError;
    }
    deps.onAuthFailure();
    throw originalError;
  }
  deps.setAccessToken(refreshedToken);
  const usedClaims = usedToken ? parseAccessTokenClaims(usedToken) : null;
  if (usedClaims && !isTokenOfAccount(refreshedToken, { id: usedClaims.sub, role: usedClaims.role })) {
    throw originalError;
  }
  return refreshedToken;
}

/** `apiClient` with the current session: a 401 refreshes once and repeats the same request. */
export type AuthenticatedApiClient = <T>(endpoint: string, options?: ApiClientOptions) => Promise<T>;

export function createAuthenticatedApiClient(deps: AuthenticatedApiDeps): AuthenticatedApiClient {
  return async function authenticatedApiClient<T>(
    endpoint: string,
    options: AuthenticatedOptions = {},
  ): Promise<T> {
    const { _retryAfterRefresh, _retriedAfterRateLimit, accessToken, ...rest } = options;
    const token = accessToken ?? deps.getAccessToken();

    try {
      return await apiClient<T>(endpoint, {
        ...rest,
        accessToken: token,
      });
    } catch (error) {
      if (!(error instanceof ApiError)) {
        throw error;
      }

      if (
        shouldAttemptTokenRefresh(error) &&
        !_retryAfterRefresh
      ) {
        const refreshedToken = await refreshSessionToken(deps, error, token);
        // An error from the retried request (409 PRICE_CHANGED, 422, timeout…) belongs
        // to the caller. It is not a refresh failure, so it must neither sign the user
        // out nor be masked by the 401.
        return authenticatedApiClient<T>(endpoint, {
          ...rest,
          accessToken: refreshedToken,
          _retryAfterRefresh: true,
        });
      }

      // Rapidly switching admin sections can burst past the per-minute rate
      // limit; a single delayed retry for idempotent GETs turns those panels'
      // "Something went wrong" flashes into a barely-noticeable pause.
      const isGet = !rest.method || rest.method.toUpperCase() === "GET";
      if (error.status === 429 && isGet && !_retriedAfterRateLimit) {
        await new Promise((resolve) => setTimeout(resolve, RATE_LIMIT_RETRY_DELAY_MS));
        return authenticatedApiClient<T>(endpoint, {
          ...rest,
          ...(token ? { accessToken: token } : {}),
          _retriedAfterRateLimit: true,
        });
      }

      if (shouldForceLogin(error) || (error.status === 401 && _retryAfterRefresh)) {
        deps.onAuthFailure();
      }

      throw error;
    }
  };
}
