import { ApiError } from "@/lib/api";

/**
 * True when a request failed for a reason that says nothing about the caller's
 * session or input: no response at all (`fetch` rejects with a TypeError), our own
 * client-side timeout (408), rate limiting (429) or a server/proxy failure (5xx).
 *
 * Used where "the request failed" must not be read as "the user is signed out".
 */
export function isTransientRequestError(error: unknown): boolean {
  if (error instanceof ApiError) {
    return error.status === 408 || error.status === 429 || error.status >= 500;
  }
  return error instanceof TypeError;
}
