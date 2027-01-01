import type { RelayResponse } from "@yep-anywhere/shared";
import { vi } from "vitest";

interface RelayFileRequest {
  id: string;
  path: string;
  headers?: Record<string, string>;
}

type Answer = Omit<RelayResponse, "id" | "type">;

/** What a current server relays for one range of a file. */
export function rangeAnswer(
  file: Uint8Array,
  contentType: string,
  range: string | undefined,
): Answer {
  const [, from = "0", to = ""] = /^bytes=(\d+)-(\d*)$/.exec(range ?? "") ?? [];
  const start = Number(from);
  const end = Math.min(to ? Number(to) : file.length - 1, file.length - 1);
  return {
    status: 206,
    headers: {
      "content-type": contentType,
      "content-range": `bytes ${start}-${end}/${file.length}`,
      etag: '"v1"',
    },
    body: {
      _binary: true,
      data: Buffer.from(file.subarray(start, end + 1)).toString("base64"),
    } as never,
  };
}

/**
 * Replaces `WebSocket` with a relay whose host answers each request by
 * `answer`; null drops the connection instead.
 */
export function stubRelay(
  answer: (request: RelayFileRequest) => Answer | null | Promise<Answer>,
) {
  const requests: RelayFileRequest[] = [];
  const sockets: RelaySocket[] = [];
  class RelaySocket {
    static OPEN = 1;
    readyState = 0;
    onopen: (() => void) | null = null;
    onmessage: ((event: { data: string }) => void) | null = null;
    onclose: (() => void) | null = null;
    onerror: (() => void) | null = null;
    constructor() {
      sockets.push(this);
      queueMicrotask(() => {
        this.readyState = 1;
        this.onopen?.();
      });
    }
    send(data: string) {
      const message = JSON.parse(data) as RelayFileRequest & { type: string };
      if (message.type !== "request") {
        queueMicrotask(() => this.reply({ type: "client_connected" }));
        return;
      }
      requests.push(message);
      void Promise.resolve(answer(message)).then((response) => {
        if (response)
          this.reply({ type: "response", id: message.id, ...response });
        else this.close();
      });
    }
    reply(message: unknown) {
      this.onmessage?.({ data: JSON.stringify(message) });
    }
    close() {
      this.readyState = 3;
      this.onclose?.();
    }
  }
  vi.stubGlobal("WebSocket", RelaySocket);
  return { requests, sockets };
}
