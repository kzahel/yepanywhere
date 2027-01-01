import { generateUUID } from "./uuid";

/**
 * Path under the service worker's scope that plays media this page reads.
 * `public/sw.js` answers it; keep the two in step.
 */
const SERVICE_WORKER_MEDIA_PATH = "__ya-page-media";
/** An older worker never answers the greeting. */
const GREETING_TIMEOUT_MS = 2_000;

/** A piece of a media file, starting where it was asked to. */
interface MediaPiece {
  bytes: Uint8Array<ArrayBuffer>;
  start: number;
  total: number;
  contentType: string;
}

/** Reads some of the file from `start`, and no further than `end`. */
type ReadMediaPiece = (
  start: number,
  end: number | undefined,
) => Promise<MediaPiece>;

interface MediaReadRequest {
  type: "media-read";
  id: string;
  /** Absent for the file's last `suffix` bytes. */
  start?: number;
  end?: number;
  suffix?: number;
}

interface ServedMedia {
  read: ReadMediaPiece;
  total: number;
}

/**
 * What this page is playing, by id. The worker keeps nothing: a browser stops
 * an idle worker at will, and the next seek must still find the file.
 */
const served = new Map<string, ServedMedia>();
let listening = false;

async function answerRead(
  request: MediaReadRequest,
  port: MessagePort,
): Promise<void> {
  const media = served.get(request.id);
  if (!media) {
    port.postMessage({ type: "gone" });
    return;
  }
  // The worker waits only briefly to learn whose media this is.
  port.postMessage({ type: "claimed" });
  const { read, total } = media;
  const start = request.start ?? Math.max(0, total - (request.suffix ?? 0));
  if (start >= total) {
    port.postMessage({ type: "unsatisfiable", total });
    return;
  }
  try {
    const piece = await read(start, request.end);
    const bytes = piece.bytes.slice();
    port.postMessage({ type: "piece", ...piece, bytes }, [bytes.buffer]);
  } catch (error) {
    port.postMessage({
      type: "error",
      message: error instanceof Error ? error.message : String(error),
    });
  }
}

function listenForReads(container: ServiceWorkerContainer): void {
  if (listening) return;
  listening = true;
  container.addEventListener("message", (event) => {
    const [port] = event.ports;
    if (event.data?.type === "media-read" && port)
      void answerRead(event.data as MediaReadRequest, port);
  });
  container.startMessages();
}

function greetWorker(worker: ServiceWorker): Promise<boolean> {
  return new Promise((resolve) => {
    const { port1, port2 } = new MessageChannel();
    const settle = (ready: boolean) => {
      clearTimeout(timer);
      port1.close();
      resolve(ready);
    };
    const timer = setTimeout(() => settle(false), GREETING_TIMEOUT_MS);
    port1.onmessage = (event) => settle(event.data?.type === "media-ready");
    worker.postMessage({ type: "media-hello" }, [port2]);
  });
}

/**
 * A URL at which this page's service worker plays a file the page reads piece
 * by piece, so that a player starts at once and seeks by range. Null when no
 * worker that can do so controls the page. Releasing it, or closing the page,
 * ends the URL.
 */
export async function serveMediaThroughWorker(
  fileName: string,
  media: ServedMedia,
): Promise<{ url: string; release: () => void } | null> {
  const container =
    typeof navigator === "undefined" ? undefined : navigator.serviceWorker;
  const worker = container?.controller;
  if (!worker || typeof MessageChannel !== "function") return null;
  if (!(await greetWorker(worker))) return null;
  const { scope } = await container.ready;
  listenForReads(container);
  const id = generateUUID();
  served.set(id, media);
  return {
    url: new URL(
      `${SERVICE_WORKER_MEDIA_PATH}/${id}/${encodeURIComponent(fileName)}`,
      scope,
    ).href,
    release: () => served.delete(id),
  };
}
