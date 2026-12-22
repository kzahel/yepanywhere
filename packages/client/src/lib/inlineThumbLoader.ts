import { mediaThumbCache, mediaThumbCacheKey } from "./mediaThumbCache";
import { toSourceTransportApiPath } from "./sourceTransportPaths";
import type { SourceTransport } from "./transport";

/** Requested pixels per surface: its widest layout on a dense screen. */
export const THUMB_WIDTH = { chip: 360, strip: 480, inline: 720 } as const;

const FETCHES_PER_SOURCE = 4;

interface QueuedRead {
  start: () => void;
}
interface SourceQueue {
  active: number;
  waiting: Set<QueuedRead>;
}
/** Holds an entry only while its source has reads running or waiting. */
const queues = new Map<string, SourceQueue>();

/** Runs a few reads per source at a time. Resolves null if aborted first. */
export function enqueueThumbnail<T>(
  sourceKey: string,
  signal: AbortSignal,
  fetch: () => Promise<T>,
): Promise<T | null> {
  if (signal.aborted) return Promise.resolve(null);
  const queue = queues.get(sourceKey) ?? {
    active: 0,
    waiting: new Set<QueuedRead>(),
  };
  queues.set(sourceKey, queue);
  return new Promise((resolve, reject) => {
    const abortWaiting = () => {
      queue.waiting.delete(read);
      resolve(null);
    };
    const read: QueuedRead = {
      start: () => {
        queue.waiting.delete(read);
        signal.removeEventListener("abort", abortWaiting);
        queue.active++;
        void fetch()
          .then(resolve, reject)
          .finally(() => {
            queue.active--;
            const next = queue.waiting.values().next().value;
            if (next) next.start();
            else if (queue.active === 0) queues.delete(sourceKey);
          });
      },
    };
    if (queue.active < FETCHES_PER_SOURCE) read.start();
    else {
      queue.waiting.add(read);
      signal.addEventListener("abort", abortWaiting, { once: true });
    }
  });
}

/** One IntersectionObserver for all of a surface's elements. */
function createVisibilityObserver(
  // TypeScript's DOM library does not declare scrollMargin yet.
  init: IntersectionObserverInit & { scrollMargin?: string },
) {
  const listeners = new Map<Element, (visible: boolean) => void>();
  let observer: IntersectionObserver | undefined;
  return (element: Element, onVisibility: (visible: boolean) => void) => {
    if (typeof IntersectionObserver === "undefined") {
      onVisibility(true);
      return () => {};
    }
    observer ??= new IntersectionObserver((entries) => {
      for (const entry of entries)
        listeners.get(entry.target)?.(entry.isIntersecting);
    }, init);
    listeners.set(element, onVisibility);
    observer.observe(element);
    return () => {
      observer?.unobserve(element);
      listeners.delete(element);
      if (!listeners.size) {
        observer?.disconnect();
        observer = undefined;
      }
    };
  };
}

export const observeThumbnail = createVisibilityObserver({
  rootMargin: "160px",
});

// The transcript scrolls inside its own container, which clips rootMargin.
const observeScreenAhead = createVisibilityObserver({
  rootMargin: "100%",
  scrollMargin: "100%",
});

/** Calls `load` once, when the element comes within a screen of the viewport. */
export function whenNearViewport(
  element: Element,
  load: () => void,
): () => void {
  let done = false;
  let stop: (() => void) | undefined;
  stop = observeScreenAhead(element, (visible) => {
    if (!visible || done) return;
    done = true;
    stop?.();
    load();
  });
  return stop;
}

export interface ThumbnailImage {
  blob: Blob;
  /** False for an original the server sent in place of a thumbnail. */
  isThumbnail: boolean;
  etag?: string;
}

type ThumbnailTransport = Pick<
  SourceTransport,
  "capabilities" | "fetchResponse" | "fetchStream"
>;

export function fetchThumbnailResponse(
  apiPath: string,
  transport: ThumbnailTransport,
  signal: AbortSignal,
  etag?: string,
): Promise<Response> {
  const path = toSourceTransportApiPath(apiPath);
  const init = {
    signal,
    ...(etag ? { headers: { "If-None-Match": etag } } : {}),
  };
  return transport.capabilities.streamedResponses && transport.fetchStream
    ? transport.fetchStream(path, init)
    : transport.fetchResponse(path, init);
}

export async function readThumbnailImage(
  response: Response,
): Promise<ThumbnailImage> {
  const { headers, ok, status } = response;
  if (ok && headers.get("content-type")?.startsWith("image/")) {
    const etag = headers.get("etag") ?? undefined;
    return {
      blob: await response.blob(),
      // Servers before X-Yep-Thumbnail do not mark their thumbnails, but give
      // them a strong ETag. A fallback original has a weak one or none.
      isThumbnail:
        headers.get("x-yep-thumbnail") === "1" ||
        (!!etag && !etag.startsWith("W/")),
      etag,
    };
  }
  await response.body?.cancel();
  throw Object.assign(
    new Error(`Could not load media thumbnail (HTTP ${status})`),
    { status },
  );
}

// These URLs name one stored upload or tool result. Any other URL names a
// file that can change, so its cached thumbnail is revalidated on each load.
const IMMUTABLE_MEDIA = /\/sessions\/[^/?]+\/(?:media|upload)\/[^/?]+$/;

/**
 * Loads an inline image preview through the thumbnail cache. Servers that do
 * not resize this image answer with its original, which is returned but never
 * cached. Rejects when aborted.
 */
export async function loadInlineThumbnail({
  apiPath,
  width,
  sourceKey,
  transport,
  signal,
}: {
  apiPath: string;
  width: number;
  sourceKey: string;
  transport: ThumbnailTransport;
  signal: AbortSignal;
}): Promise<Blob> {
  const key = mediaThumbCacheKey(sourceKey, apiPath, width);
  const cached = await mediaThumbCache.loadEntry(key);
  signal.throwIfAborted();
  if (cached && IMMUTABLE_MEDIA.test(apiPath)) return cached.blob;
  const sizedPath = `${apiPath}${apiPath.includes("?") ? "&" : "?"}w=${width}`;
  const image = await enqueueThumbnail(sourceKey, signal, async () => {
    const response = await fetchThumbnailResponse(
      sizedPath,
      transport,
      signal,
      cached?.etag,
    );
    if (cached && response.status === 304) return cached;
    const fetched = await readThumbnailImage(response);
    if (fetched.isThumbnail)
      void mediaThumbCache.store(key, fetched.blob, fetched.etag);
    return fetched;
  });
  signal.throwIfAborted();
  if (!image) throw new Error("Thumbnail read was abandoned");
  return image.blob;
}

/** The largest thumbnail this browser already holds, without a request. */
export async function loadCachedThumbnail(
  sourceKey: string,
  id: string,
): Promise<Blob | null> {
  for (const width of Object.values(THUMB_WIDTH).sort((a, b) => b - a)) {
    const blob = await mediaThumbCache.load(
      mediaThumbCacheKey(sourceKey, id, width),
    );
    if (blob) return blob;
  }
  return null;
}
