import type {
  PublicSessionSharePublicMetadata,
  PublicSessionShareResponse,
} from "@yep-anywhere/shared";
import {
  PUBLIC_SHARE_RELAY_METADATA_FRAME_MAX_BYTES,
  type PublicShareConnection,
  fetchPublicShareRelayResponse,
  type PublicShareRelayRequestOptions,
} from "./publicShareRelayConnection";
import { readPublicShareFileBlob } from "./publicShareRawFile";
import {
  buildPublicShareSessionPath,
  parsePublicShareJsonResponse,
  parsePublicShareMetadataResponse,
  parsePublicShareResponse,
} from "./publicShareRelayResponse";

export { fetchPublicShareV2ViaRelay } from "./publicShareFrozenTransfer";
export {
  openPublicShareConnection,
  type PublicShareConnection,
  PublicShareRelayConnection,
  type PublicShareRelayRequestOptions,
} from "./publicShareRelayConnection";
export { PublicShareRelayError } from "./publicShareRelayResponse";

export async function fetchPublicShareJsonViaRelay<T>(
  options: PublicShareRelayRequestOptions,
): Promise<T> {
  return parsePublicShareJsonResponse(
    await fetchPublicShareRelayResponse(options),
  ) as T;
}

/** A share file's original bytes, whatever its size. */
export async function fetchPublicShareBlobViaRelay(
  options: PublicShareRelayRequestOptions,
): Promise<Blob> {
  return await readPublicShareFileBlob(options, options.signal);
}

export async function fetchPublicShareViaRelay(options: {
  afterMessageId?: string;
  beforeMessageId?: string;
  memberKey?: string;
  connection?: PublicShareConnection;
  relayUrl: string;
  relayUsername: string;
  secret: string;
  viewerId: string;
  rawJson?: boolean;
  signal?: AbortSignal;
}): Promise<PublicSessionShareResponse> {
  const path = buildPublicShareSessionPath(options);
  const response = options.connection
    ? await options.connection.request(path)
    : await fetchPublicShareRelayResponse({
        relayUrl: options.relayUrl,
        relayUsername: options.relayUsername,
        path,
        signal: options.signal,
      });
  return parsePublicShareResponse(response);
}

export async function fetchPublicShareMetadataViaRelay(options: {
  relayUrl: string;
  relayUsername: string;
  secret: string;
  viewerId?: string;
}): Promise<PublicSessionSharePublicMetadata> {
  const params = new URLSearchParams();
  if (options.viewerId) params.set("viewerId", options.viewerId);
  const query = params.size > 0 ? `?${params}` : "";
  return parsePublicShareMetadataResponse(
    await fetchPublicShareRelayResponse({
      relayUrl: options.relayUrl,
      relayUsername: options.relayUsername,
      path: `/public-api/shares/${encodeURIComponent(options.secret)}/metadata${query}`,
      maxResponseBytes: PUBLIC_SHARE_RELAY_METADATA_FRAME_MAX_BYTES,
    }),
  );
}
