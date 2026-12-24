import { resolveApiBaseUrl } from "@/lib/api-base";
import type { ApiEnvelope, ApiErrorBody } from "@/types/api";

export class ApiError extends Error {
  constructor(
    public code: string,
    message: string,
    public status: number,
    public details?: ApiErrorBody["details"],
  ) {
    super(message);
    this.name = "ApiError";
  }
}

/**
 * Build an ApiError from a non-OK raw `fetch` Response by parsing the backend
 * error envelope. For binary endpoints (invoice/label PDFs, CSV exports) that
 * bypass `apiClient`, this preserves the backend's `error.code` and crafted
 * message — e.g. the actionable "Invoice generation is not configured: …" copy —
 * instead of collapsing every failure to a generic string.
 */
export async function parseApiErrorFromResponse(
  response: Response,
  fallbackMessage: string,
): Promise<ApiError> {
  let body: unknown = null;
  try {
    body = await response.json();
  } catch {
    body = null;
  }
  return parseApiError(body, response.status, fallbackMessage);
}

export interface ApiClientOptions extends RequestInit {
  accessToken?: string | null;
  idempotencyKey?: string;
}

function getApiBase(): string {
  const base = resolveApiBaseUrl();
  if (!base) {
    throw new Error(
      "NEXT_PUBLIC_API_BASE_URL is not set. Configure frontend/.env.local.",
    );
  }
  return base;
}

function isEnvelope<T>(body: unknown): body is ApiEnvelope<T> {
  return (
    typeof body === "object" &&
    body !== null &&
    "success" in body &&
    "data" in body
  );
}

/** ApiError from an already-read error body (code + crafted message + details). */
export function parseApiError(
  body: unknown,
  status: number,
  fallbackMessage = "Request failed",
): ApiError {
  if (typeof body === "object" && body !== null && "error" in body) {
    const err = (body as { error?: ApiErrorBody }).error;
    return new ApiError(
      err?.code ?? "UNKNOWN_ERROR",
      err?.message ?? fallbackMessage,
      status,
      err?.details,
    );
  }
  return new ApiError("UNKNOWN_ERROR", fallbackMessage, status);
}

/** Photos over a phone connection: the 30 s of a JSON call would cut a healthy upload off. */
const UPLOAD_TIMEOUT_MS = 300_000;

function requestTimeoutMs(path: string, isUpload: boolean): number {
  if (isUpload) return UPLOAD_TIMEOUT_MS;
  if (path.startsWith("/auth/")) {
    return 12_000;
  }
  return 30_000;
}

/**
 * Sends the request and reads its answer. The limit counts until the headers are there, and then
 * anew from each piece of the body: an answer that stops arriving is given up, and a large one
 * on a slow line may take as long as it needs.
 */
async function fetchWithTimeout(
  url: string,
  init: RequestInit,
  timeoutMs: number,
): Promise<{ response: Response; body: unknown }> {
  const controller = new AbortController();
  const external = init.signal;

  if (external) {
    if (external.aborted) {
      controller.abort();
    } else {
      external.addEventListener("abort", () => controller.abort(), {
        once: true,
      });
    }
  }

  const giveUp = () => controller.abort();
  let timeoutId = setTimeout(giveUp, timeoutMs);
  const restartLimit = () => {
    clearTimeout(timeoutId);
    timeoutId = setTimeout(giveUp, timeoutMs);
  };
  const timedOut = () => new ApiError("REQUEST_TIMEOUT", "Request timed out", 408);

  try {
    let response: Response;
    try {
      response = await fetch(url, { ...init, signal: controller.signal });
    } catch (error) {
      throw controller.signal.aborted ? timedOut() : error;
    }
    restartLimit();
    try {
      return { response, body: await readBody(response, restartLimit) };
    } catch (error) {
      if (external?.aborted) throw error;
      if (controller.signal.aborted) throw timedOut();
      throw new TypeError("The answer broke off before it was complete", { cause: error });
    }
  } finally {
    clearTimeout(timeoutId);
  }
}

/**
 * The JSON body of an answer. A success whose body cannot be read is a lost answer, not an
 * empty one: `fetchWithTimeout` throws it as a timeout, or as the TypeError `fetch` uses for a
 * lost connection, so callers retry with the same idempotency key. Only a 204 is empty by
 * design. An error answer without a readable body still has its status.
 */
async function readBody(response: Response, onPiece: () => void): Promise<unknown> {
  if (response.status === 204) return {};
  try {
    if (!response.body) return await response.json();
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let text = "";
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return JSON.parse(text + decoder.decode());
      onPiece();
      text += decoder.decode(value, { stream: true });
    }
  } catch (error) {
    if (!response.ok) return {};
    throw error;
  }
}

export async function apiClient<T>(
  endpoint: string,
  options: ApiClientOptions = {},
): Promise<T> {
  const { accessToken, idempotencyKey, headers, ...init } = options;
  const path = endpoint.startsWith("/") ? endpoint : `/${endpoint}`;
  const url = `${getApiBase()}${path}`;

  const isFormData = init.body instanceof FormData;

  const hasBody = init.body !== undefined && init.body !== null;

  const { response, body } = await fetchWithTimeout(
    url,
    {
      ...init,
      credentials: "include",
      headers: {
        ...(hasBody && !isFormData ? { "Content-Type": "application/json" } : {}),
        ...(accessToken ? { Authorization: `Bearer ${accessToken}` } : {}),
        ...(idempotencyKey ? { "idempotency-key": idempotencyKey } : {}),
        ...headers,
      },
    },
    requestTimeoutMs(path, isFormData),
  );

  if (isEnvelope<T>(body)) {
    if (!body.success) {
      throw parseApiError(body, response.status);
    }
    const envelope = body as ApiEnvelope<T>;
    const meta = envelope.meta;
    if (
      Array.isArray(envelope.data) &&
      meta &&
      typeof meta === "object" &&
      typeof meta.page === "number" &&
      typeof meta.limit === "number" &&
      typeof meta.total === "number" &&
      typeof meta.totalPages === "number"
    ) {
      return {
        items: envelope.data,
        meta: {
          page: meta.page,
          limit: meta.limit,
          total: meta.total,
          totalPages: meta.totalPages,
        },
      } as T;
    }
    return envelope.data as T;
  }

  if (!response.ok) {
    throw parseApiError(body, response.status);
  }

  return body as T;
}
