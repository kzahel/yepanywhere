import type { RelayResponse } from "@yep-anywhere/shared";
import { refusalFields } from "../../api/refusal";

/**
 * What a relayed API response means to the caller: a fetch Response, an API
 * error, or a redirect to follow within the same server's API.
 */

export function getRelayHeader(
  headers: Record<string, string> | undefined,
  name: string,
): string | undefined {
  if (!headers) return undefined;
  const direct = headers[name];
  if (direct !== undefined) return direct;
  const normalizedName = name.toLowerCase();
  return Object.entries(headers).find(
    ([key]) => key.toLowerCase() === normalizedName,
  )?.[1];
}

function getRelayErrorDetail(body: unknown): string | null {
  if (typeof body === "string") {
    const detail = body.trim();
    return detail || null;
  }
  if (body && typeof body === "object" && "error" in body) {
    const detail = String((body as { error: unknown }).error).trim();
    return detail || null;
  }
  return null;
}

export function createRelayApiError(
  response: RelayResponse,
): Error & { setupRequired?: boolean; status: number } {
  const detail = getRelayErrorDetail(response.body);
  const error = new Error(
    detail
      ? `API error: ${response.status}: ${detail}`
      : `API error: ${response.status}`,
  ) as Error & { setupRequired?: boolean; status: number };
  error.status = response.status;
  if (getRelayHeader(response.headers, "X-Setup-Required") === "true") {
    error.setupRequired = true;
  }
  return Object.assign(error, refusalFields(response.body), {
    headers: new Headers(response.headers),
  });
}

/** A Response rebuilt from a relay response's single-message body. */
export function toFetchResponse(
  response: RelayResponse,
  binaryDownload = false,
): Response {
  const headers = new Headers(response.headers);
  let body: BodyInit | null = null;
  if (![204, 205, 304].includes(response.status)) {
    const mediaType =
      headers.get("content-type")?.split(";", 1)[0]?.trim().toLowerCase() ?? "";
    const value = response.body as { _binary?: boolean; data?: string };
    if (
      binaryDownload &&
      value?._binary === true &&
      typeof value.data === "string"
    ) {
      body = Uint8Array.from(atob(value.data), (char) => char.charCodeAt(0));
    } else if (
      mediaType === "application/json" ||
      mediaType.endsWith("+json")
    ) {
      // Match the server's JSON classification before considering a binary
      // envelope: those field names may also occur in an ordinary JSON file.
      body = JSON.stringify(response.body);
    } else if (value?._binary === true && typeof value.data === "string") {
      body = Uint8Array.from(atob(value.data), (char) => char.charCodeAt(0));
    } else if (typeof response.body === "string") body = response.body;
    else if (response.body != null)
      throw new Error("Unexpected relay response body");
  }
  return new Response(body, { status: response.status, headers });
}

export const RELAY_REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
export const MAX_RELAY_REDIRECTS = 5;
const RELAY_REDIRECT_ORIGIN = "https://yep-relay.invalid";

export function resolveRelayRedirectPath(
  currentPath: string,
  location: string | undefined,
): string {
  if (!location) {
    throw new Error("Relay redirect response is missing a Location header");
  }

  const currentUrl = new URL(currentPath, RELAY_REDIRECT_ORIGIN);
  const redirectUrl = new URL(location, currentUrl);
  if (redirectUrl.origin !== RELAY_REDIRECT_ORIGIN) {
    throw new Error("Relay refused a redirect to a different server");
  }
  if (
    redirectUrl.pathname !== "/api" &&
    !redirectUrl.pathname.startsWith("/api/")
  ) {
    throw new Error("Relay refused a redirect outside the API");
  }
  return `${redirectUrl.pathname}${redirectUrl.search}`;
}

export function getRedirectedRequestInit(
  status: number,
  init: RequestInit | undefined,
): RequestInit | undefined {
  const method = (init?.method ?? "GET").toUpperCase();
  if (
    status === 303 ||
    ((status === 301 || status === 302) && method === "POST")
  ) {
    return { ...init, method: "GET", body: undefined };
  }
  return init;
}
