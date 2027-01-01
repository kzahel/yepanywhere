import {
  type RelayRequest,
  TRANSPORT_REASSEMBLY_MAX_BYTES,
} from "@yep-anywhere/shared";
import { getLogger } from "../logging/logger.js";
import {
  LEGACY_PUBLIC_SHARE_RELAY_MAX_BYTES,
  LEGACY_PUBLIC_SHARE_RESPONSE_CHUNK_MAX_BYTES,
} from "../services/PublicShareService.js";
import type {
  RequestResponseFrameMode,
  SendFn,
} from "./ws-relay-connection-state.js";
import {
  cancelOversizedResponseBody,
  readResponseBody,
} from "./ws-relay-response-body.js";

/**
 * Turns a routed HTTP response into the one message a relayed request is
 * answered with: how its body is encoded, how large it may be, and what the
 * client is told when it is larger.
 */

function isJsonMediaType(contentType: string): boolean {
  const mediaType = contentType.split(";", 1)[0]?.trim().toLowerCase() ?? "";
  return mediaType === "application/json" || mediaType.endsWith("+json");
}

const relayJsonDecoder = new TextDecoder("utf-8", { fatal: true });

function parseRelayJsonBody(
  bytes: Uint8Array,
): { valid: true; text: string; value: unknown } | { valid: false } {
  try {
    const text = relayJsonDecoder.decode(bytes);
    return { valid: true, text, value: JSON.parse(text) };
  } catch {
    return { valid: false };
  }
}

export interface RelayResponseSerializationStats {
  eligibleJsonResponses: number;
  rawFastPathHits: number;
  rawBodyBytes: number;
  fallbackResponses: number;
  invalidJsonFallbacks: number;
  unsupportedSenderFallbacks: number;
  rawSendFailures: number;
}

export const relayResponseSerializationStats: RelayResponseSerializationStats =
  {
    eligibleJsonResponses: 0,
    rawFastPathHits: 0,
    rawBodyBytes: 0,
    fallbackResponses: 0,
    invalidJsonFallbacks: 0,
    unsupportedSenderFallbacks: 0,
    rawSendFailures: 0,
  };

export function relayResponseSerializationDiagnostics(): RelayResponseSerializationStats {
  return { ...relayResponseSerializationStats };
}

export const __relayResponseSerializationTest = {
  reset(): void {
    for (const key of Object.keys(relayResponseSerializationStats) as Array<
      keyof RelayResponseSerializationStats
    >) {
      relayResponseSerializationStats[key] = 0;
    }
  },
};

/**
 * Largest file body relayed as one response. A relayed file arrives whole in
 * one transport message, so a body past the reassembly limit cannot be
 * delivered; refusing it before reading also bounds what the server buffers.
 */
export const RELAY_BINARY_RESPONSE_MAX_BYTES = TRANSPORT_REASSEMBLY_MAX_BYTES;

export const RELAY_RESPONSE_TOO_LARGE_ERROR =
  "This file is too large to transfer over a relay connection; open Yep Anywhere directly to download it";

/** Media types relayed as base64 bytes rather than decoded as text. */
function isRelayBinaryMediaType(contentType: string): boolean {
  return (
    contentType.startsWith("image/") ||
    contentType.startsWith("audio/") ||
    contentType.startsWith("video/") ||
    contentType.startsWith("font/") ||
    contentType === "application/pdf" ||
    contentType === "application/octet-stream"
  );
}

function declaredResponseExceedsLimit(
  response: Response,
  maxBytes: number,
): boolean {
  const contentLength = response.headers.get("Content-Length");
  if (!contentLength || !/^\d+$/.test(contentLength)) return false;
  return Number(contentLength) > maxBytes;
}

/**
 * The response headers a relayed response carries to the client, if any. Only
 * a HEAD keeps its `Content-Length`: there it is the answer, while a relayed
 * body already has its own length.
 */
export function relayedResponseHeaders(
  response: Response,
  method: string,
): Record<string, string> | undefined {
  const headers: Record<string, string> = {};
  for (const [key, value] of response.headers.entries()) {
    const normalizedKey = key.toLowerCase();
    if (
      normalizedKey.startsWith("x-") ||
      normalizedKey === "content-type" ||
      (normalizedKey === "content-length" && method === "HEAD") ||
      normalizedKey === "content-range" ||
      normalizedKey === "accept-ranges" ||
      normalizedKey === "etag" ||
      normalizedKey === "location" ||
      normalizedKey === "server-timing"
    ) {
      headers[key] = value;
    }
  }
  return Object.keys(headers).length > 0 ? headers : undefined;
}

/** How a relayed body is written into the response message. */
export type RelayBodyEncoding = "text" | "json" | "base64";

export function relayBodyEncoding(
  response: Response,
  url: URL,
  legacyPublicShareRequest: boolean,
): RelayBodyEncoding {
  const contentType = response.headers.get("Content-Type") ?? "";
  const json = isJsonMediaType(contentType);
  if (legacyPublicShareRequest && !json) return "text";
  // Downloads preserve original bytes, including JSON formatting and
  // integers that parsing would round. Keep errors on their normal path.
  if (isDownload(response, url)) return "base64";
  if (json) return "json";
  return isRelayBinaryMediaType(contentType) ? "base64" : "text";
}

function isDownload(response: Response, url: URL): boolean {
  return (
    response.ok &&
    (url.searchParams.get("download") === "true" ||
      response.headers
        .get("Content-Disposition")
        ?.split(";", 1)[0]
        ?.trim()
        .toLowerCase() === "attachment")
  );
}

/**
 * Whose size limits a response has: an unauthenticated public share viewer's,
 * either the whole legacy session or one of its resources, or everyone else's.
 */
export type RelayResponseAudience =
  | "legacy-session"
  | "public-resource"
  | "file";

const OVERFLOW_BODIES: Record<RelayResponseAudience, object> = {
  file: { error: RELAY_RESPONSE_TOO_LARGE_ERROR, retryable: false },
  "legacy-session": {
    error:
      "This public share is too large for the legacy relay response; update the public viewer and YA server",
    retryable: false,
    updateRequired: true,
  },
  "public-resource": {
    error:
      "This public share resource is too large for relay access; use a direct connection or request a smaller file",
    retryable: false,
  },
};

type RelayResponseBody = Awaited<ReturnType<typeof readResponseBody>>;

/**
 * Reads the body up to its limit; a declared overflow is never read. A HEAD
 * describes a body it does not send, so its declared length has no limit.
 */
export async function readRelayResponseBody(
  method: string,
  response: Response,
  encoding: RelayBodyEncoding,
  audience: RelayResponseAudience,
  signal: AbortSignal | undefined,
): Promise<RelayResponseBody> {
  if (method === "HEAD") {
    void response.body?.cancel().catch(() => undefined);
    return { bytes: new Uint8Array(), overflow: false, observedBytes: 0 };
  }
  let maxBytes: number | undefined;
  if (audience !== "file") maxBytes = LEGACY_PUBLIC_SHARE_RELAY_MAX_BYTES;
  else if (encoding === "base64") maxBytes = RELAY_BINARY_RESPONSE_MAX_BYTES;

  if (
    maxBytes !== undefined &&
    declaredResponseExceedsLimit(response, maxBytes)
  ) {
    await cancelOversizedResponseBody(response);
    return {
      bytes: new Uint8Array(),
      overflow: true,
      observedBytes: Number(response.headers.get("Content-Length")),
    };
  }
  return readResponseBody(response, {
    ...(maxBytes !== undefined ? { maxBytes } : {}),
    ...(audience === "legacy-session"
      ? { maxProducerChunkBytes: LEGACY_PUBLIC_SHARE_RESPONSE_CHUNK_MAX_BYTES }
      : {}),
    signal,
  });
}

/** `jsonText` is set only for a valid JSON body, which `body` then parses. */
function decodeRelayBody(
  bytes: Uint8Array,
  encoding: RelayBodyEncoding,
): { body: unknown; jsonText?: string } {
  switch (encoding) {
    case "base64":
      return {
        body: { _binary: true, data: Buffer.from(bytes).toString("base64") },
      };
    case "text":
      return { body: new TextDecoder().decode(bytes) || null };
    case "json": {
      const parsed = parseRelayJsonBody(bytes);
      return parsed.valid
        ? { body: parsed.value, jsonText: parsed.text }
        : { body: null };
    }
  }
}

/** Sends the response, or a 413 in its place when the body overflowed. */
export function sendRelayResponse(
  request: RelayRequest,
  response: Response,
  { bytes, overflow, observedBytes }: RelayResponseBody,
  encoding: RelayBodyEncoding,
  audience: RelayResponseAudience,
  send: SendFn,
  frameMode: RequestResponseFrameMode,
): void {
  const headers = relayedResponseHeaders(response, request.method);
  if (overflow) {
    getLogger().warn(
      `[WS Relay] ${audience === "file" ? "File" : "Public share"} response capped: method=${request.method}, kind=${audience}, status=${response.status}, bytes=${observedBytes}`,
    );
    send(
      {
        type: "response",
        id: request.id,
        status: 413,
        headers: {
          ...headers,
          "content-type": "application/json; charset=UTF-8",
        },
        body: OVERFLOW_BODIES[audience],
      },
      frameMode,
    );
    return;
  }

  // A share viewer reads a file in ranges and can check each one's length.
  const contentLength =
    audience === "public-resource" && response.headers.get("Content-Length");
  const message = {
    type: "response" as const,
    id: request.id,
    status: response.status,
    headers: contentLength
      ? { ...headers, "content-length": contentLength }
      : headers,
  };
  const stats = relayResponseSerializationStats;
  const { body, jsonText } = decodeRelayBody(bytes, encoding);
  if (encoding === "json") stats.eligibleJsonResponses += 1;
  if (jsonText !== undefined && send.sendValidatedJsonResponse) {
    stats.rawFastPathHits += 1;
    stats.rawBodyBytes += bytes.byteLength;
    send.sendValidatedJsonResponse(
      { ...message, bodyBytes: bytes, bodyText: jsonText },
      frameMode,
    );
    return;
  }
  if (encoding === "json") {
    stats.fallbackResponses += 1;
    if (jsonText === undefined) stats.invalidJsonFallbacks += 1;
    else stats.unsupportedSenderFallbacks += 1;
  }
  send({ ...message, body }, frameMode);
}
