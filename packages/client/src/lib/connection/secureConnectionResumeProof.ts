import { decrypt, encrypt } from "./nacl-wrapper";

export const GRACE_FULL_SRP_PROTOCOL_VERSION = 2;
export const CURRENT_RESUME_PROTOCOL_VERSION = 3;

export function uint8ToBase64(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) {
    binary += String.fromCharCode(byte);
  }
  return btoa(binary);
}

/**
 * Generate a resume proof bound to the server-issued challenge.
 */
export function generateResumeProof(
  base64SessionKey: string,
  challenge: string,
  sessionId: string,
): string {
  const sessionKeyBytes = Uint8Array.from(atob(base64SessionKey), (c) =>
    c.charCodeAt(0),
  );
  const timestamp = Date.now();
  const proofData = JSON.stringify({ timestamp, challenge, sessionId });
  const { nonce, ciphertext } = encrypt(proofData, sessionKeyBytes);
  return JSON.stringify({ nonce, ciphertext });
}

function decryptProofEnvelope(proof: string, key: Uint8Array): string | null {
  try {
    const proofEnvelope = JSON.parse(proof) as {
      nonce?: unknown;
      ciphertext?: unknown;
    };
    if (
      typeof proofEnvelope.nonce !== "string" ||
      typeof proofEnvelope.ciphertext !== "string"
    ) {
      return null;
    }
    return decrypt(proofEnvelope.nonce, proofEnvelope.ciphertext, key);
  } catch {
    return null;
  }
}

export function verifyResumeServerProof(params: {
  serverProof: string | undefined;
  baseSessionKey: Uint8Array;
  sessionId: string;
  transportNonce: string | undefined;
  pendingClientNonce: string | null;
  pendingServerNonce: string | null;
}): number | null {
  if (
    !params.serverProof ||
    !params.transportNonce ||
    !params.pendingClientNonce ||
    !params.pendingServerNonce ||
    params.transportNonce !== params.pendingServerNonce
  ) {
    return null;
  }

  try {
    const decrypted = decryptProofEnvelope(
      params.serverProof,
      params.baseSessionKey,
    );
    if (!decrypted) {
      return null;
    }

    const proofData = JSON.parse(decrypted) as {
      type?: unknown;
      sessionId?: unknown;
      serverNonce?: unknown;
      clientNonce?: unknown;
      resumeProtocolVersion?: unknown;
    };
    if (
      proofData.type === "srp_resume_server_proof" &&
      proofData.sessionId === params.sessionId &&
      proofData.serverNonce === params.pendingServerNonce &&
      proofData.clientNonce === params.pendingClientNonce
    ) {
      return typeof proofData.resumeProtocolVersion === "number"
        ? proofData.resumeProtocolVersion
        : null;
    }
    return null;
  } catch {
    return null;
  }
}

export function readSrpVerifyServerInfoProof(params: {
  serverInfoProof: string | undefined;
  baseSessionKey: Uint8Array;
  sessionId: string | undefined;
  transportNonce: string | undefined;
}): number | null {
  if (!params.serverInfoProof) {
    return null;
  }
  if (!params.sessionId || !params.transportNonce) {
    return null;
  }

  try {
    const decrypted = decryptProofEnvelope(
      params.serverInfoProof,
      params.baseSessionKey,
    );
    if (!decrypted) {
      return null;
    }
    const proofData = JSON.parse(decrypted) as {
      type?: unknown;
      sessionId?: unknown;
      transportNonce?: unknown;
      resumeProtocolVersion?: unknown;
    };
    if (
      proofData.type !== "srp_verify_server_info" ||
      proofData.sessionId !== params.sessionId ||
      proofData.transportNonce !== params.transportNonce ||
      typeof proofData.resumeProtocolVersion !== "number"
    ) {
      return null;
    }
    return proofData.resumeProtocolVersion;
  } catch {
    return null;
  }
}
