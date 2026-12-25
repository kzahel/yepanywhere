import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { z } from "zod";

const CURSOR_LIFETIME_MS = 30 * 60_000;
const IV_BYTES = 12;
const AUTH_TAG_BYTES = 16;

const cursorSchema = z.object({
  key: z.string(),
  expires: z.number(),
  reader: z.string(),
  ordinal: z.number().int().nonnegative(),
  sourceVersion: z.string(),
  tail: z.boolean().optional(),
});

/** Where a content search stopped, as the next request resumes it. */
export interface ContentSearchPosition {
  /** Position within the provider's transcript reader. */
  reader: string;
  /** Messages already counted, including those that did not match. */
  ordinal: number;
  sourceVersion: string;
  /** The search had reached the end, so a changed transcript only appends. */
  tail: boolean;
}

/**
 * Seals search positions into opaque client cursors. The server keeps no
 * record of them: a cursor opens only in this process, for the query `key` it
 * was sealed with, and until it expires.
 */
export class ContentSearchCursors {
  private readonly secret = randomBytes(32);

  seal(key: string, position: ContentSearchPosition): string {
    const iv = randomBytes(IV_BYTES);
    const cipher = createCipheriv("aes-256-gcm", this.secret, iv);
    const encrypted = Buffer.concat([
      cipher.update(
        JSON.stringify({
          key,
          expires: Date.now() + CURSOR_LIFETIME_MS,
          ...position,
        }),
      ),
      cipher.final(),
    ]);
    return Buffer.concat([iv, cipher.getAuthTag(), encrypted]).toString(
      "base64url",
    );
  }

  /** Null for a cursor that is forged, expired or from another query. */
  open(key: string, cursor: string): ContentSearchPosition | null {
    try {
      const bytes = Buffer.from(cursor, "base64url");
      const bodyStart = IV_BYTES + AUTH_TAG_BYTES;
      const decipher = createDecipheriv(
        "aes-256-gcm",
        this.secret,
        bytes.subarray(0, IV_BYTES),
      );
      decipher.setAuthTag(bytes.subarray(IV_BYTES, bodyStart));
      const clear = Buffer.concat([
        decipher.update(bytes.subarray(bodyStart)),
        decipher.final(),
      ]);
      const decoded = cursorSchema.parse(JSON.parse(clear.toString("utf8")));
      if (decoded.key !== key || decoded.expires < Date.now()) return null;
      return {
        reader: decoded.reader,
        ordinal: decoded.ordinal,
        sourceVersion: decoded.sourceVersion,
        tail: decoded.tail === true,
      };
    } catch {
      return null;
    }
  }
}
