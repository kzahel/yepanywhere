import type { RawData } from "ws";
import { z } from "zod";
import { CoreApiError } from "../core-api/errors.js";
import { PEER_ENVELOPE_VERSION } from "../core-api/http-contracts.js";
import { decrypt } from "../crypto/nacl-wrapper.js";
import { PEER_AUTHENTICATION } from "./authentication-contracts.js";
import {
  PEER_HANDSHAKE_BYTES,
  PEER_PROTOCOL,
  PEER_REFRESH_PROTOCOL,
  peerServerInfo,
  type peerVerify,
  wireBytes,
} from "./srp-protocol.js";
import type { PeerInvitation } from "./state.js";

export type PeerHandshakeProtocol =
  | typeof PEER_PROTOCOL
  | typeof PEER_REFRESH_PROTOCOL;

const proofEnvelope = z
  .object({ nonce: z.string().max(128), ciphertext: z.string().max(4096) })
  .strict();

/** One plaintext handshake frame; a server's refusal becomes its error. */
export function readHandshakeFrame(data: RawData, isBinary: boolean): unknown {
  const bytes = wireBytes(data);
  if (isBinary || bytes.length > PEER_HANDSHAKE_BYTES)
    throw new CoreApiError(
      "peer_unsupported",
      "Invalid peer handshake frame",
      501,
    );
  const value: unknown = JSON.parse(
    new TextDecoder("utf-8", { fatal: true }).decode(bytes),
  );
  if (
    value &&
    typeof value === "object" &&
    "type" in value &&
    value.type === "srp_error"
  )
    throw new CoreApiError("unauthorized", "Peer authentication failed", 401);
  return value;
}

/** Whom the invitation says must answer, and how. */
interface ExpectedPeer {
  serverId: string;
  invitation: PeerInvitation;
  protocol: PeerHandshakeProtocol;
  /** The connection presents an Identity Service grant. */
  fleet: boolean;
}

function matchesInvitation(
  info: z.infer<typeof peerServerInfo>,
  { serverId, invitation, protocol, fleet }: ExpectedPeer,
): boolean {
  if (
    info.serverId !== serverId ||
    info.credentialId !== invitation.credentialId ||
    info.generation !== invitation.generation ||
    info.protocol !== protocol
  )
    return false;
  if (
    protocol === PEER_REFRESH_PROTOCOL &&
    info.sourceServerId !== invitation.sourceServerId
  )
    return false;
  if (protocol === PEER_PROTOCOL && info.expiresAt !== invitation.expiresAt)
    return false;
  if (invitation.authentication && info.authentication !== PEER_AUTHENTICATION)
    return false;
  return info.expiresAt > Date.now() && info.fleet === (fleet ? 1 : undefined);
}

/** Decrypt the server's proof of its metadata and hold it to the invitation. */
export function openServerInfo(
  verified: z.infer<typeof peerVerify>,
  key: Uint8Array,
  expected: ExpectedPeer,
): z.infer<typeof peerServerInfo> {
  const envelope = proofEnvelope.parse(JSON.parse(verified.serverInfoProof));
  const decoded = decrypt(envelope.nonce, envelope.ciphertext, key);
  if (!decoded)
    throw new CoreApiError(
      "peer_identity_mismatch",
      "Peer server metadata proof failed",
      502,
    );
  const infoValue = JSON.parse(decoded);
  if (infoValue.envelopeVersion !== PEER_ENVELOPE_VERSION)
    throw new CoreApiError(
      "peer_incompatible",
      `Peer envelope ${infoValue.envelopeVersion ?? "unknown"}; this build requires ${PEER_ENVELOPE_VERSION}`,
      501,
    );
  const info = peerServerInfo.parse(infoValue);
  if (
    !matchesInvitation(info, expected) ||
    info.transportNonce !== verified.transportNonce
  )
    throw new CoreApiError(
      "peer_identity_mismatch",
      "Authenticated peer identity does not match the invitation",
      502,
    );
  return info;
}
