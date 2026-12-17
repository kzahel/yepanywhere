import { z } from "zod";
import { CoreApiError } from "./errors.js";

export const PEER_ENVELOPE_VERSION = "2";
export const RECEIPT_HEADER = "X-YA-Receipt";
export const httpRequestSchema = z
  .object({
    method: z.enum(["GET", "POST"]),
    contentType: z.string().max(128).optional(),
    path: z
      .string()
      .min(1)
      .max(16 * 1024),
    body: z
      .string()
      .max(256 * 1024)
      .optional(),
    key: z
      .string()
      .min(8)
      .max(128)
      .regex(/^[A-Za-z0-9._:-]+$/)
      .optional(),
  })
  .strict();
export const httpReplySchema = z
  .object({
    status: z.number().int().min(100).max(599),
    headers: z.record(z.string(), z.string()),
    body: z.string().max(2 * 1024 * 1024),
  })
  .strict();
export type ApiHttpRequest = z.infer<typeof httpRequestSchema>;
export type ApiHttpReply = z.infer<typeof httpReplySchema>;

/** One target's v0 namespace only. Reject encoding ambiguity before URL normalization. */
export function assertTargetPath(path: string, serverId: string) {
  const root = `/v0/servers/${encodeURIComponent(serverId)}`;
  if (!isPathUnder(path, root) || /%2f|%5c|%25/i.test(path.split("?")[0]!))
    throw new CoreApiError("invalid_request", "Invalid target v0 path", 400);
}

/**
 * The whole v0 namespace a launch adapter forwards to its controller. Encoded
 * separators stay allowed: both sides decode them with the same v0 routes.
 */
export function assertAgentV0Path(path: string) {
  if (
    !isPathUnder(path, "/v0") ||
    /\s/.test(path) ||
    new URL(path, "http://agent.internal").search !==
      (path.includes("?") ? path.slice(path.indexOf("?")) : "")
  )
    throw new CoreApiError("invalid_request", "Invalid v0 path", 400);
}

/** Throws only for malformed percent-encoding, which no route can decode. */
function isPathUnder(path: string, root: string) {
  const pathname = path.split("?")[0]!;
  let decoded: string;
  try {
    decoded = decodeURIComponent(pathname);
  } catch {
    throw new CoreApiError("invalid_request", "Invalid path encoding", 400);
  }
  return (
    (pathname === root || pathname.startsWith(`${root}/`)) &&
    !/[\\#]/.test(path) &&
    ![...path].some((char) => char.charCodeAt(0) < 32) &&
    !decoded.split("/").some((part) => part === "." || part === "..") &&
    new URL(path, "http://peer.internal").pathname === pathname
  );
}
