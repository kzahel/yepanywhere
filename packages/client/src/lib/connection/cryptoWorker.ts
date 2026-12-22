import type { BinaryFormatValue } from "@yep-anywhere/shared";
import {
  decryptBinaryEnvelopeRaw,
  encryptBytesToBinaryEnvelope,
  encryptToBinaryEnvelope,
} from "./nacl-wrapper";

type CryptoOperation =
  | { type: "decrypt"; data: Uint8Array<ArrayBuffer> }
  | { type: "encrypt"; plaintext: string }
  | {
      type: "encryptBytes";
      data: Uint8Array<ArrayBuffer>;
      format: BinaryFormatValue;
    };

export type CryptoRequest =
  | { type: "setKey"; key: ArrayBuffer | null }
  | (CryptoOperation & { id: number });

export type CryptoResult =
  | { type: "decrypted"; envelope: ReturnType<typeof decryptBinaryEnvelopeRaw> }
  | { type: "encrypted"; envelope: ArrayBuffer }
  | { type: "failed" };

export type CryptoReply = CryptoResult & { id: number };

export function createCryptoWorkerHandler(
  reply: (message: CryptoReply, transfer: Transferable[]) => void,
): (request: CryptoRequest) => void {
  let key: Uint8Array | null = null;
  return (request) => {
    if (request.type === "setKey") {
      key?.fill(0);
      key = request.key && new Uint8Array(request.key);
      return;
    }
    const { id } = request;
    try {
      if (!key) throw new Error("Not authenticated");
      if (request.type === "decrypt") {
        const envelope = decryptBinaryEnvelopeRaw(request.data, key);
        reply(
          { type: "decrypted", id, envelope },
          envelope ? [envelope.payload.buffer] : [],
        );
      } else {
        const envelope =
          request.type === "encrypt"
            ? encryptToBinaryEnvelope(request.plaintext, key)
            : encryptBytesToBinaryEnvelope(request.data, request.format, key);
        reply({ type: "encrypted", id, envelope }, [envelope]);
      }
    } catch {
      reply({ type: "failed", id }, []);
    }
  };
}

if (typeof self !== "undefined" && typeof document === "undefined") {
  const handle = createCryptoWorkerHandler((reply, transfer) =>
    self.postMessage(reply, { transfer }),
  );
  self.onmessage = (event: MessageEvent<CryptoRequest>) => handle(event.data);
}
