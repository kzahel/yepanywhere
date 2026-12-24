// NaCl encryption helpers (JSON envelope format)
export {
  encrypt,
  decrypt,
  deriveSecretboxKey,
  deriveTransportKey,
  // Binary envelope format (Phase 1)
  encryptToBinaryEnvelope,
  encryptBytesToBinaryEnvelope,
  decryptBinaryEnvelope,
  decryptBinaryEnvelopeRaw,
  // Compression support (Phase 3)
  decompressGzip,
  encryptToBinaryEnvelopeWithCompression,
  encryptBytesToBinaryEnvelopeWithCompression,
} from "./nacl-wrapper.js";

// SRP server helpers
export { SrpServerSession } from "./srp-server.js";
