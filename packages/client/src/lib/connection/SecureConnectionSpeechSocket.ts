import type { RelaySpeechEvent } from "@yep-anywhere/shared";
import type { ConnectionSpeechSocket } from "./types";

/** The dedicated connection a speech socket sends over and closes. */
export interface SecureSpeechConnection {
  onSpeechEvent(
    handler: (message: RelaySpeechEvent["message"]) => void,
  ): () => void;
  getSpeechSocketReadyState(): number;
  getSpeechSocketBufferedAmount(): number;
  sendSpeechControlMessage(message: unknown): void;
  sendSpeechAudioFrame(data: ArrayBuffer | Uint8Array | ArrayBufferView): void;
  close(): void;
}

export class SecureConnectionSpeechSocket implements ConnectionSpeechSocket {
  onopen: (() => void) | null = null;
  onmessage: ((event: { data: unknown }) => void) | null = null;
  onerror: ((event?: unknown) => void) | null = null;
  onclose: (() => void) | null = null;

  private readonly unsubscribeSpeech: () => void;
  private closed = false;

  constructor(private readonly connection: SecureSpeechConnection) {
    this.unsubscribeSpeech = connection.onSpeechEvent((message) => {
      this.onmessage?.({ data: JSON.stringify(message) });
    });
  }

  get readyState(): number {
    return this.connection.getSpeechSocketReadyState();
  }

  get bufferedAmount(): number {
    return this.connection.getSpeechSocketBufferedAmount();
  }

  send(data: string | ArrayBuffer | Uint8Array | ArrayBufferView): void {
    if (this.closed) {
      throw new Error("Speech socket is closed");
    }
    try {
      if (typeof data === "string") {
        this.connection.sendSpeechControlMessage(JSON.parse(data));
        return;
      }
      this.connection.sendSpeechAudioFrame(data);
    } catch (err) {
      this.onerror?.(err);
      throw err;
    }
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.unsubscribeSpeech();
    this.connection.close();
    this.onclose?.();
  }

  handleDisconnect(error: Error): void {
    if (this.closed) return;
    this.closed = true;
    this.unsubscribeSpeech();
    this.onerror?.(error);
    this.onclose?.();
  }
}
