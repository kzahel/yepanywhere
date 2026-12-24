/**
 * NaCl secretbox encryption helpers for relay protocol (browser-compatible).
 *
 * Uses TweetNaCl for XSalsa20-Poly1305 authenticated encryption.
 * Supports both JSON envelope format (Phase 2) and binary envelope format (Phase 1).
 * Phase 3 adds gzip compression support using native CompressionStream API.
 */
import {
  BinaryEnvelopeError,
  BinaryFormat,
  type BinaryFormatValue,
  createBinaryEnvelope,
  decompressToString,
  extractFormatAndPayload,
  parseBinaryEnvelope,
  prependFormatByte,
} from "@yep-anywhere/shared";
import nacl from "tweetnacl";

/** Nonce length for secretbox (24 bytes) */
const NONCE_LENGTH = nacl.secretbox.nonceLength;

/** Key length for secretbox (32 bytes) */
const KEY_LENGTH = nacl.secretbox.keyLength;

/** Generate a random 24-byte nonce */
export function generateNonce(): Uint8Array {
  return nacl.randomBytes(NONCE_LENGTH);
}

/**
 * Convert Uint8Array to base64 string (browser-compatible).
 */
function uint8ToBase64(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) {
    binary += String.fromCharCode(byte);
  }
  return btoa(binary);
}

/**
 * Convert base64 string to Uint8Array (browser-compatible).
 */
function base64ToUint8(base64: string): Uint8Array {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

/**
 * Encrypt a plaintext message with NaCl secretbox.
 * @param plaintext - The message to encrypt (UTF-8 string)
 * @param key - The 32-byte secret key
 * @returns Object with base64-encoded nonce and ciphertext
 */
export function encrypt(
  plaintext: string,
  key: Uint8Array,
): { nonce: string; ciphertext: string } {
  if (key.length !== KEY_LENGTH) {
    throw new Error(`Key must be ${KEY_LENGTH} bytes, got ${key.length}`);
  }
  const nonce = generateNonce();
  const message = new TextEncoder().encode(plaintext);
  const ciphertext = nacl.secretbox(message, nonce, key);
  return {
    nonce: uint8ToBase64(nonce),
    ciphertext: uint8ToBase64(ciphertext),
  };
}

/**
 * Decrypt a message encrypted with NaCl secretbox.
 * @param nonce - Base64-encoded nonce
 * @param ciphertext - Base64-encoded ciphertext
 * @param key - The 32-byte secret key
 * @returns Decrypted plaintext string, or null if decryption failed
 */
export function decrypt(
  nonce: string,
  ciphertext: string,
  key: Uint8Array,
): string | null {
  if (key.length !== KEY_LENGTH) {
    throw new Error(`Key must be ${KEY_LENGTH} bytes, got ${key.length}`);
  }
  try {
    const nonceBytes = base64ToUint8(nonce);
    const ciphertextBytes = base64ToUint8(ciphertext);

    if (nonceBytes.length !== NONCE_LENGTH) {
      return null;
    }

    const plaintext = nacl.secretbox.open(ciphertextBytes, nonceBytes, key);
    if (!plaintext) {
      return null;
    }
    return new TextDecoder().decode(plaintext);
  } catch {
    return null;
  }
}

/**
 * Derive a 32-byte secretbox key from an SRP session key.
 *
 * SRP produces a large session key (typically 256+ bytes). We hash it
 * with SHA-512 and take the first 32 bytes for use with secretbox.
 *
 * @param srpSessionKey - The raw session key from SRP
 * @returns 32-byte key suitable for secretbox
 */
export function deriveSecretboxKey(srpSessionKey: Uint8Array): Uint8Array {
  return nacl.hash(srpSessionKey).slice(0, KEY_LENGTH);
}

/**
 * Derive a per-connection traffic key from a long-lived base key plus a
 * server-issued nonce. This prevents ciphertext replay across reconnect/resume
 * boundaries because each connection gets a distinct encryption key.
 */
export function deriveTransportKey(
  baseKey: Uint8Array,
  transportNonceBase64: string,
): Uint8Array {
  if (baseKey.length !== KEY_LENGTH) {
    throw new Error(`Key must be ${KEY_LENGTH} bytes, got ${baseKey.length}`);
  }

  const nonce = base64ToUint8(transportNonceBase64);
  if (nonce.length !== NONCE_LENGTH) {
    throw new Error(
      `Transport nonce must decode to ${NONCE_LENGTH} bytes, got ${nonce.length}`,
    );
  }

  // Domain-separated hash: H("yep-transport-v1" || baseKey || nonce)[0..31]
  const label = new TextEncoder().encode("yep-transport-v1");
  const material = new Uint8Array(label.length + baseKey.length + nonce.length);
  material.set(label, 0);
  material.set(baseKey, label.length);
  material.set(nonce, label.length + baseKey.length);
  return nacl.hash(material).slice(0, KEY_LENGTH);
}

/**
 * Generate a random 32-byte key for testing.
 */
export function generateRandomKey(): Uint8Array {
  return nacl.randomBytes(KEY_LENGTH);
}

// =============================================================================
// Phase 1: Binary Encrypted Envelope
// =============================================================================

/**
 * Encrypt a message to binary envelope format.
 * Wire format: [1 byte: version][24 bytes: nonce][ciphertext]
 * Where ciphertext decrypts to: [1 byte: format][payload]
 *
 * @param plaintext - UTF-8 string to encrypt (will be JSON format 0x01)
 * @param key - 32-byte secret key
 * @returns ArrayBuffer containing the binary envelope
 */
export function encryptToBinaryEnvelope(
  plaintext: string,
  key: Uint8Array,
): ArrayBuffer {
  if (key.length !== KEY_LENGTH) {
    throw new Error(`Key must be ${KEY_LENGTH} bytes, got ${key.length}`);
  }

  const nonce = generateNonce();
  const message = new TextEncoder().encode(plaintext);

  // Prepend format byte (0x01 for JSON)
  const innerPayload = prependFormatByte(BinaryFormat.JSON, message);

  // Encrypt the inner payload
  const ciphertext = nacl.secretbox(innerPayload, nonce, key);

  // Create the binary envelope
  return createBinaryEnvelope(nonce, ciphertext);
}

/**
 * Encrypt raw bytes to binary envelope format with a specified format byte.
 *
 * @param data - Raw bytes to encrypt
 * @param format - Format byte (0x01 = JSON, 0x02 = binary upload, 0x03 = compressed)
 * @param key - 32-byte secret key
 * @returns ArrayBuffer containing the binary envelope
 */
export function encryptBytesToBinaryEnvelope(
  data: Uint8Array,
  format: BinaryFormatValue,
  key: Uint8Array,
): ArrayBuffer {
  if (key.length !== KEY_LENGTH) {
    throw new Error(`Key must be ${KEY_LENGTH} bytes, got ${key.length}`);
  }

  const nonce = generateNonce();

  // Prepend format byte
  const innerPayload = prependFormatByte(format, data);

  // Encrypt the inner payload
  const ciphertext = nacl.secretbox(innerPayload, nonce, key);

  // Create the binary envelope
  return createBinaryEnvelope(nonce, ciphertext);
}

/**
 * Decrypt a binary envelope and return the plaintext string.
 * Expects format byte 0x01 (JSON).
 *
 * @param data - Binary envelope (ArrayBuffer or Uint8Array)
 * @param key - 32-byte secret key
 * @returns Decrypted plaintext string, or null if decryption failed
 * @throws BinaryEnvelopeError if envelope format is invalid or format byte is not 0x01
 */
export function decryptBinaryEnvelope(
  data: ArrayBuffer | Uint8Array,
  key: Uint8Array,
): string | null {
  if (key.length !== KEY_LENGTH) {
    throw new Error(`Key must be ${KEY_LENGTH} bytes, got ${key.length}`);
  }

  // Parse envelope components
  const { nonce, ciphertext } = parseBinaryEnvelope(data);

  // Decrypt
  const decrypted = nacl.secretbox.open(ciphertext, nonce, key);
  if (!decrypted) {
    return null;
  }

  // Extract format byte and payload
  const { format, payload } = extractFormatAndPayload(decrypted);

  // For now, only support JSON format
  if (format !== BinaryFormat.JSON) {
    throw new BinaryEnvelopeError(
      `Expected JSON format (0x01), got 0x${format.toString(16).padStart(2, "0")}`,
      "INVALID_FORMAT",
    );
  }

  // Decode UTF-8 payload
  return new TextDecoder().decode(payload);
}

/**
 * Decrypt a binary envelope and return raw bytes with format info.
 * Supports all format types (JSON, binary upload, compressed).
 *
 * @param data - Binary envelope (ArrayBuffer or Uint8Array)
 * @param key - 32-byte secret key
 * @returns Object with format byte and payload bytes, or null if decryption failed
 * @throws BinaryEnvelopeError if envelope format is invalid
 */
export function decryptBinaryEnvelopeRaw(
  data: ArrayBuffer | Uint8Array,
  key: Uint8Array,
): { format: BinaryFormatValue; payload: Uint8Array } | null {
  if (key.length !== KEY_LENGTH) {
    throw new Error(`Key must be ${KEY_LENGTH} bytes, got ${key.length}`);
  }

  // Parse envelope components
  const { nonce, ciphertext } = parseBinaryEnvelope(data);

  // Decrypt
  const decrypted = nacl.secretbox.open(ciphertext, nonce, key);
  if (!decrypted) {
    return null;
  }

  // Extract format byte and payload
  return extractFormatAndPayload(decrypted);
}

// =============================================================================
// Phase 3: Compression Support
// =============================================================================

/**
 * The JSON text of a decrypted payload, decompressing format 0x03.
 *
 * @throws BinaryEnvelopeError if the format is not JSON (0x01 or 0x03)
 */
export async function decodeJsonEnvelopePayload(
  format: BinaryFormatValue,
  payload: Uint8Array,
): Promise<string> {
  if (format === BinaryFormat.COMPRESSED_JSON) {
    // Decompress gzip payload (format 0x03)
    const decompressed = await decompressToString(payload);
    if (decompressed === null) {
      // Decompression not supported - this shouldn't happen if client sent capabilities
      throw new BinaryEnvelopeError(
        "Received compressed payload but decompression not supported",
        "INVALID_FORMAT",
      );
    }
    return decompressed;
  }

  if (format === BinaryFormat.JSON) {
    // Plain JSON (format 0x01)
    return new TextDecoder().decode(payload);
  }

  // Unsupported format for string decryption
  throw new BinaryEnvelopeError(
    `Expected JSON format (0x01 or 0x03), got 0x${format.toString(16).padStart(2, "0")}`,
    "INVALID_FORMAT",
  );
}
