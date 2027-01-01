import { expect, it } from "vitest";
import {
  RELAY_BINARY_RESPONSE_MAX_BYTES,
  readRelayResponseBody,
  relayBodyEncoding,
} from "../../src/routes/ws-relay-response-payload.js";
import { LEGACY_PUBLIC_SHARE_RELAY_MAX_BYTES } from "../../src/services/PublicShareService.js";

const response = (headers: Record<string, string>, status = 200) =>
  new Response("body", { status, headers });
const url = (search = "") => new URL(`http://relay.internal/api/file${search}`);

it.each([
  ["application/problem+json; charset=utf-8", "", 200, false, "json"],
  ["image/png", "", 200, false, "base64"],
  ["text/html", "", 200, false, "text"],
  // A download keeps its original bytes, but an error stays readable.
  ["application/json", "?download=true", 200, false, "base64"],
  ["application/json", "?download=true", 404, false, "json"],
  // The legacy viewer only understands JSON or text.
  ["image/png", "?download=true", 200, true, "text"],
  ["application/json", "", 200, true, "json"],
])(
  "encodes %s%s with status %i (legacy share: %s) as %s",
  (contentType, search, status, legacyPublicShare, encoding) => {
    expect(
      relayBodyEncoding(
        response({ "Content-Type": contentType }, status),
        url(search),
        legacyPublicShare,
      ),
    ).toBe(encoding);
  },
);

it("refuses a declared overflow unread, by who is asking", async () => {
  const declaring = (bytes: number) =>
    response({ "Content-Length": String(bytes) });
  const overflows = async (
    bytes: number,
    ...[encoding, audience]: [
      Parameters<typeof readRelayResponseBody>[2],
      Parameters<typeof readRelayResponseBody>[3],
    ]
  ) =>
    (
      await readRelayResponseBody(
        "GET",
        declaring(bytes),
        encoding,
        audience,
        undefined,
      )
    ).overflow;

  const overShare = LEGACY_PUBLIC_SHARE_RELAY_MAX_BYTES + 1;
  const overFile = RELAY_BINARY_RESPONSE_MAX_BYTES + 1;
  expect(await overflows(overShare, "json", "legacy-session")).toBe(true);
  expect(await overflows(overShare, "text", "public-resource")).toBe(true);
  expect(await overflows(overShare, "base64", "file")).toBe(false);
  expect(await overflows(overFile, "base64", "file")).toBe(true);
  // Only binary bodies are capped for an authenticated client.
  expect(await overflows(overFile, "json", "file")).toBe(false);
});
