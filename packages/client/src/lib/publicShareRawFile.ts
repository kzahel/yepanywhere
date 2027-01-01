/**
 * A public share's file bytes. A relayed share answers at most 8 MiB in one
 * message, so a file is read there as consecutive HTTP ranges over one
 * connection. A server too old to honor `Range` answers the first one with
 * the whole file, or with its own refusal of a file too large for that.
 * Without a relay the browser reads the same route itself.
 */
import type { RelayResponse } from "@yep-anywhere/shared";
import {
  fetchPublicShareDirect,
  isDirectPublicShare,
  readPublicShareDirectJson,
} from "./publicShareDirectConnection";
import {
  openPublicShareConnection,
  type PublicShareConnection,
  publicShareAbortError,
  PublicShareTimeoutError,
} from "./publicShareRelayConnection";
import {
  PublicShareRelayError,
  publicShareResponseError,
} from "./publicShareRelayResponse";

/** One relayed range, which as base64 fits a relay that takes 1 MiB messages. */
export const PUBLIC_SHARE_FILE_CHUNK_BYTES = 720 * 1024;
/** How long one range may take, on the slowest link worth waiting for. */
const CHUNK_TIMEOUT_MS = 120_000;
const CHUNK_ATTEMPTS = 3;

/** A share's raw file route and the server that answers it. */
export interface PublicShareFileLocation {
  path: string;
  relayUrl: string;
  relayUsername: string;
}

export interface PublicShareFileChunk {
  bytes: Uint8Array<ArrayBuffer>;
  start: number;
  /** The whole file's size. */
  total: number;
  contentType: string;
}

/** The route's attachment form, which every server relays as exact bytes. */
export function publicShareDownloadPath(path: string): string {
  return `${path}&download=true`;
}

function responseHeader(
  response: RelayResponse,
  name: string,
): string | undefined {
  return Object.entries(response.headers ?? {}).find(
    ([key]) => key.toLowerCase() === name,
  )?.[1];
}

function responseBytes(body: unknown): Uint8Array<ArrayBuffer> {
  const binary = body as { _binary?: unknown; data?: unknown } | null;
  if (binary?._binary === true && typeof binary.data === "string") {
    const decoded = atob(binary.data);
    const bytes = new Uint8Array(decoded.length);
    for (let i = 0; i < decoded.length; i += 1)
      bytes[i] = decoded.charCodeAt(i);
    return bytes;
  }
  const text = typeof body === "string" ? body : JSON.stringify(body ?? null);
  return new Uint8Array(new TextEncoder().encode(text));
}

const fileChanged = () =>
  new PublicShareRelayError(
    "The file changed while it was being read",
    409,
    true,
  );

const invalidRange = () => new Error("Share returned an invalid file range");

/**
 * Reads ranges of one relayed file, one at a time, checking they fit together.
 * The newest waiting read goes first, so a reader who seeks does not wait for
 * the places already left.
 */
export class PublicShareFileReader {
  private connection: PublicShareConnection | null = null;
  private reading = false;
  private readonly waiting: (() => Promise<void>)[] = [];
  /** What the first range said the file was. */
  private version: { total: number; etag: string | undefined } | null = null;

  constructor(
    private readonly location: PublicShareFileLocation,
    private readonly signal: AbortSignal,
  ) {
    signal.addEventListener("abort", () => this.connection?.close(), {
      once: true,
    });
  }

  /** At most one chunk from `start`, and no further than `end`. */
  read(
    start: number,
    end = Number.POSITIVE_INFINITY,
  ): Promise<PublicShareFileChunk> {
    const last = Math.min(end, start + PUBLIC_SHARE_FILE_CHUNK_BYTES - 1);
    return new Promise((resolve, reject) => {
      this.waiting.push(() => this.readNow(start, last).then(resolve, reject));
      this.readNext();
    });
  }

  /** Ends the connection; a later read would open another. */
  close(): void {
    this.connection?.close();
    this.connection = null;
  }

  private readNext(): void {
    if (this.reading) return;
    const read = this.waiting.pop();
    if (!read) return;
    this.reading = true;
    void read().then(() => {
      this.reading = false;
      this.readNext();
    });
  }

  private async readNow(
    start: number,
    last: number,
  ): Promise<PublicShareFileChunk> {
    for (let attempt = 1; ; attempt += 1) {
      if (this.signal.aborted) throw publicShareAbortError();
      // The server closes a connection left idle, as a paused player does.
      if (!this.connection || this.connection.isTerminal()) {
        this.connection?.close();
        this.connection = openPublicShareConnection(
          this.location.relayUrl,
          this.location.relayUsername,
          this.signal,
        );
      }
      const { connection } = this;
      let response: RelayResponse;
      try {
        response = await connection.request(
          publicShareDownloadPath(this.location.path),
          undefined,
          {
            headers: { Range: `bytes=${start}-${last}` },
            timeoutMs: CHUNK_TIMEOUT_MS,
          },
        );
      } catch (error) {
        // A lost connection loses only this range. One that ran out its time
        // has used all that whoever asked will wait.
        if (
          !(error instanceof PublicShareTimeoutError) &&
          attempt < CHUNK_ATTEMPTS &&
          !this.signal.aborted &&
          connection.isTerminal()
        )
          continue;
        throw error;
      }
      return this.accept(response, start, last);
    }
  }

  private accept(
    response: RelayResponse,
    start: number,
    last: number,
  ): PublicShareFileChunk {
    const contentType =
      responseHeader(response, "content-type") ?? "application/octet-stream";
    const range = responseHeader(response, "content-range");
    // No range of an empty file can be satisfied.
    if (response.status === 416 && start === 0 && range === "bytes */0")
      return { bytes: new Uint8Array(), start, total: 0, contentType };
    if (response.status === 416) throw fileChanged();
    if (response.status >= 400) throw publicShareResponseError(response);

    const bytes = responseBytes(response.body);
    let total = bytes.length;
    if (response.status === 206) {
      const match = /^bytes (\d+)-(\d+)\/(\d+)$/.exec(range ?? "");
      const end = Number(match?.[2]);
      if (
        !match ||
        Number(match[1]) !== start ||
        end < start ||
        end > last ||
        end >= Number(match[3]) ||
        end - start + 1 !== bytes.length
      )
        throw invalidRange();
      total = Number(match[3]);
    } else if (response.status !== 200) {
      throw invalidRange();
    } else if (start !== 0) {
      // Only a server that ignores ranges sends the whole file, and it would
      // have done so for the first one.
      throw fileChanged();
    }

    const etag = responseHeader(response, "etag");
    this.version ??= { total, etag };
    if (this.version.total !== total || this.version.etag !== etag)
      throw fileChanged();
    return { bytes, start, total, contentType };
  }
}

/** The chunks of a whole relayed file, closing its connection afterwards. */
async function* readWholeFile(
  location: PublicShareFileLocation,
  signal: AbortSignal,
): AsyncGenerator<PublicShareFileChunk, void> {
  const reader = new PublicShareFileReader(location, signal);
  try {
    let next = 0;
    let total: number;
    do {
      const chunk = await reader.read(next);
      next += chunk.bytes.length;
      total = chunk.total;
      yield chunk;
    } while (next < total);
  } finally {
    reader.close();
  }
}

async function readDirectFile(
  path: string,
  signal: AbortSignal | undefined,
): Promise<Blob> {
  const response = await fetchPublicShareDirect(path, { signal });
  if (response.ok) return await response.blob();
  const json = await readPublicShareDirectJson(response);
  throw publicShareResponseError({ status: response.status, body: json.body });
}

/** The whole file, for a viewer that needs its bytes. */
export async function readPublicShareFileBlob(
  location: PublicShareFileLocation,
  signal: AbortSignal = new AbortController().signal,
): Promise<Blob> {
  if (isDirectPublicShare(location))
    return await readDirectFile(location.path, signal);
  const parts: Uint8Array<ArrayBuffer>[] = [];
  let type = "";
  for await (const chunk of readWholeFile(location, signal)) {
    parts.push(chunk.bytes);
    type = chunk.contentType;
  }
  return new Blob(parts, { type });
}

/**
 * A relayed file as a response whose body fetches each range only once the
 * last is consumed. Rejects if the share refuses the file.
 */
export async function streamPublicShareFile(
  location: PublicShareFileLocation,
): Promise<Response> {
  const controller = new AbortController();
  const chunks = readWholeFile(location, controller.signal);
  const first = await chunks.next();
  if (first.done) throw invalidRange();
  let pending: PublicShareFileChunk | null = first.value;
  const stop = async () => {
    controller.abort();
    await chunks.return();
  };
  const body = new ReadableStream<Uint8Array<ArrayBuffer>>(
    {
      async pull(sink) {
        const chunk = pending ?? (await chunks.next()).value;
        pending = null;
        if (!chunk) sink.close();
        else if (chunk.bytes.length > 0) sink.enqueue(chunk.bytes);
        else {
          // An empty file's one chunk is empty, which a stream may not carry.
          await stop();
          sink.close();
        }
      },
      cancel: stop,
    },
    { highWaterMark: 0 },
  );
  return new Response(body, {
    headers: {
      "content-type": first.value.contentType,
      "content-length": String(first.value.total),
    },
  });
}
