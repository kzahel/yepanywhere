import type { BinaryFormatValue } from "@yep-anywhere/shared";
import type { SecureConnectionSocket } from "./SecureConnectionSocket";
import type { CryptoReply, CryptoRequest, CryptoResult } from "./cryptoWorker";
import {
  decryptBinaryEnvelopeRaw,
  encryptBytesToBinaryEnvelope,
  encryptToBinaryEnvelope,
} from "./nacl-wrapper";

type Plaintext = string | { data: Uint8Array; format: BinaryFormatValue };

type CryptoJob = {
  resolve: (result: CryptoResult) => void;
  reject: (error: Error) => void;
};

export class CryptoWorkerClient {
  private sessionKey: Uint8Array | null = null;
  private worker: Worker | null = null;
  private workerFailed = false;
  private readonly pending = new Map<number, CryptoJob>();
  private nextId = 0;
  private outbound: Promise<void> | null = null;
  private pendingBinaryBytes = 0;

  get bufferedBytes(): number {
    return this.pendingBinaryBytes;
  }

  get key(): Uint8Array | null {
    return this.sessionKey;
  }

  setKey(key: Uint8Array | null): void {
    this.sessionKey = key?.slice() ?? null;
    this.workerFailed = false;
    this.outbound = null;
    this.pendingBinaryBytes = 0;
    const worker = this.worker;
    try {
      worker?.postMessage({
        type: "setKey",
        key: null,
      } satisfies CryptoRequest);
    } catch {
      // Termination also disposes of the worker's key.
    }
    this.terminateWorker();
    for (const job of this.pending.values()) {
      job.reject(new Error("Secure transport key changed"));
    }
    this.pending.clear();
  }

  async decrypt(
    data: Uint8Array,
  ): Promise<ReturnType<typeof decryptBinaryEnvelopeRaw>> {
    const key = this.requireKey();
    const worker = this.getWorker(key);
    if (worker) {
      // Keep the original available if the worker fails after transfer.
      const copy = Uint8Array.from(data);
      const reply = await this.post(
        worker,
        { type: "decrypt", id: this.nextId++, data: copy },
        [copy.buffer],
      );
      if (reply.type === "decrypted") return reply.envelope;
    }
    return decryptBinaryEnvelopeRaw(data, key);
  }

  send(
    socket: SecureConnectionSocket,
    plaintext: Plaintext,
  ): void | Promise<void> {
    const key = this.requireKey();
    const worker = this.getWorker(key);
    if (!worker && !this.outbound) {
      socket.send(this.encryptLocally(plaintext, key));
      return;
    }

    const transmit = async () => {
      this.checkTransport(socket, key);
      const envelope = await this.encrypt(plaintext, key);
      this.checkTransport(socket, key);
      socket.send(envelope);
    };
    const bytes = typeof plaintext === "string" ? 0 : plaintext.data.byteLength;
    this.pendingBinaryBytes += bytes;
    const sent =
      this.outbound !== null ? this.outbound.then(transmit) : transmit();
    this.outbound = sent;
    const release = () => {
      if (this.key === key) this.pendingBinaryBytes -= bytes;
    };
    // Synchronous callers observe async send failures through normal socket teardown.
    void sent.then(
      () => {
        release();
        if (this.outbound === sent) this.outbound = null;
      },
      () => {
        release();
        if (this.key === key && socket.readyState === 1) {
          try {
            socket.close(4005, "Encrypted send failed");
          } catch {
            this.setKey(null);
          }
        }
      },
    );
    return sent;
  }

  private requireKey(): Uint8Array {
    if (!this.key) throw new Error("Not authenticated");
    return this.key;
  }

  private checkTransport(
    socket: SecureConnectionSocket,
    key: Uint8Array,
  ): void {
    if (this.key !== key || socket.readyState !== 1) {
      throw new Error("WebSocket not connected");
    }
  }

  private async encrypt(
    plaintext: Plaintext,
    key: Uint8Array,
  ): Promise<ArrayBuffer> {
    const worker = this.getWorker(key);
    if (worker) {
      const id = this.nextId++;
      const reply =
        typeof plaintext === "string"
          ? await this.post(worker, { type: "encrypt", id, plaintext }, [])
          : await this.encryptBytes(worker, id, plaintext);
      if (reply.type === "encrypted") return reply.envelope;
    }
    return this.encryptLocally(plaintext, key);
  }

  private encryptBytes(
    worker: Worker,
    id: number,
    plaintext: Exclude<Plaintext, string>,
  ): Promise<CryptoResult> {
    const copy = Uint8Array.from(plaintext.data);
    return this.post(
      worker,
      { type: "encryptBytes", id, data: copy, format: plaintext.format },
      [copy.buffer],
    );
  }

  private encryptLocally(plaintext: Plaintext, key: Uint8Array): ArrayBuffer {
    return typeof plaintext === "string"
      ? encryptToBinaryEnvelope(plaintext, key)
      : encryptBytesToBinaryEnvelope(plaintext.data, plaintext.format, key);
  }

  private getWorker(key: Uint8Array): Worker | null {
    if (this.worker || this.workerFailed || typeof Worker === "undefined")
      return this.worker;
    try {
      const worker = new Worker(new URL("./cryptoWorker.ts", import.meta.url), {
        type: "module",
      });
      this.worker = worker;
      worker.onmessage = ({ data }: MessageEvent<CryptoReply>) => {
        if (this.worker !== worker) return;
        this.pending.get(data.id)?.resolve(data);
        this.pending.delete(data.id);
      };
      worker.onerror = (event) => {
        event.preventDefault();
        this.fallBack(worker);
      };
      worker.onmessageerror = () => this.fallBack(worker);
      const copy = Uint8Array.from(key).buffer;
      worker.postMessage(
        { type: "setKey", key: copy } satisfies CryptoRequest,
        [copy],
      );
    } catch {
      this.workerFailed = true;
      this.terminateWorker();
    }
    return this.worker;
  }

  private post(
    worker: Worker,
    request: CryptoRequest & { id: number },
    transfer: Transferable[],
  ): Promise<CryptoResult> {
    return new Promise((resolve, reject) => {
      this.pending.set(request.id, { resolve, reject });
      try {
        worker.postMessage(request, transfer);
      } catch {
        this.fallBack(worker);
      }
    });
  }

  private fallBack(worker: Worker): void {
    if (this.worker !== worker) return;
    this.workerFailed = true;
    this.terminateWorker();
    for (const job of this.pending.values()) job.resolve({ type: "failed" });
    this.pending.clear();
  }

  private terminateWorker(): void {
    const worker = this.worker;
    this.worker = null;
    worker?.terminate();
  }
}
