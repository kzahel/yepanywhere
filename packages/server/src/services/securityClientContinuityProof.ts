/**
 * Continuity-key cryptography: P-256 public key import and fingerprinting, and
 * verification of the signed registration and check-in transcripts.
 */

import {
  createHash,
  createPublicKey,
  verify as verifySignature,
  type KeyObject,
} from "node:crypto";
import { buildSecurityClientProofTranscript } from "@yep-anywhere/shared";
import type { AuthenticatedSrpTransportContext } from "../middleware/authenticated-transport.js";
import { SecurityClientServiceError } from "./securityClientServiceError.js";

export function sha256Base64Url(value: string | Uint8Array): string {
  return createHash("sha256").update(value).digest("base64url");
}

export function importP256PublicKey(publicKeySpki: string): {
  key: KeyObject;
  fingerprint: string;
} {
  try {
    const der = Buffer.from(publicKeySpki, "base64url");
    const key = createPublicKey({ key: der, format: "der", type: "spki" });
    if (
      key.asymmetricKeyType !== "ec" ||
      key.asymmetricKeyDetails?.namedCurve !== "prime256v1"
    ) {
      throw new Error("Expected a P-256 public key");
    }
    const normalized = key.export({ format: "der", type: "spki" });
    return {
      key,
      fingerprint: sha256Base64Url(normalized),
    };
  } catch {
    throw new SecurityClientServiceError(
      "security_client_proof_invalid",
      400,
      "Invalid P-256 public key",
    );
  }
}

export function verifyProof(params: {
  key: KeyObject;
  signature: string;
  operation: "register" | "check-in";
  route: string;
  subjectId: string;
  bodyDigest: Uint8Array;
  transport: AuthenticatedSrpTransportContext;
}): boolean {
  try {
    const transcript = buildSecurityClientProofTranscript({
      operation: params.operation,
      route: params.route,
      sessionId: params.transport.sessionId,
      transportNonce: params.transport.transportNonce,
      subjectId: params.subjectId,
      bodyDigest: params.bodyDigest,
    });
    return verifySignature(
      "sha256",
      transcript,
      { key: params.key, dsaEncoding: "der" },
      Buffer.from(params.signature, "base64url"),
    );
  } catch {
    return false;
  }
}
