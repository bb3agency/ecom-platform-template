import { ApiError, parseApiErrorFromResponse } from "@/lib/api";
import { getBrowserApiBaseUrl } from "@/lib/api-base";
import { refreshSessionToken, type AuthenticatedApiDeps } from "@/lib/authenticated-api";
import { resolveDownloadFilename } from "@/lib/download-filename";
import { shouldAttemptTokenRefresh, shouldForceLogin } from "@/lib/error-messages";

export interface FileDownloader {
  /**
   * GET a file with the current session. On an expired token it refreshes once and tries
   * again, exactly like the JSON client. Resolves only with a successful response.
   */
  fetch: (endpoint: string, failureMessage: string, accessToken?: string) => Promise<Response>;
}

/**
 * Invoice PDFs and CSV exports cannot go through `apiClient` (it parses JSON). Raw `fetch`
 * calls sent the token captured at render time, so on a page left open past the token's
 * 15 minutes every download failed until something else refreshed the session.
 */
export function createFileDownloader(deps: AuthenticatedApiDeps): FileDownloader {
  return {
    async fetch(endpoint, failureMessage, accessToken) {
      const send = async (token: string | null) => {
        const response = await fetch(`${getBrowserApiBaseUrl()}${endpoint}`, {
          headers: token ? { Authorization: `Bearer ${token}` } : {},
          credentials: "include",
        });
        if (!response.ok) throw await parseApiErrorFromResponse(response, failureMessage);
        return response;
      };

      const usedToken = accessToken ?? deps.getAccessToken();
      try {
        return await send(usedToken);
      } catch (error) {
        if (!(error instanceof ApiError)) throw error;
        if (!shouldAttemptTokenRefresh(error)) throw error;
        const freshToken = await refreshSessionToken(deps, error, usedToken);
        try {
          return await send(freshToken);
        } catch (retryError) {
          if (retryError instanceof ApiError && shouldForceLogin(retryError)) deps.onAuthFailure();
          throw retryError;
        }
      }
    },
  };
}

export interface SaveFileOptions {
  /** Used when the server does not name the file. */
  fallback: string;
  /** Use this name whatever the server says (exports named after their date range). */
  filename?: string;
}

/** Hand a downloaded file to the browser's save dialog. */
export async function saveFile(response: Response, { fallback, filename }: SaveFileOptions): Promise<void> {
  const objectUrl = URL.createObjectURL(await response.blob());
  const anchor = document.createElement("a");
  anchor.href = objectUrl;
  anchor.download = filename ?? resolveDownloadFilename(response, fallback);
  anchor.click();
  // Deferred: revoking synchronously can abort the save in Firefox/Safari.
  setTimeout(() => URL.revokeObjectURL(objectUrl), 60_000);
}
