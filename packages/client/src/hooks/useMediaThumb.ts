import type { MediaGalleryItem } from "@yep-anywhere/shared/media-gallery";
import { useEffect, useRef, useState } from "react";
import {
  fetchMediaThumbnail,
  type MediaThumbnailImage,
} from "../api/mediaGalleryClient";
import { useCurrentSourceRuntime } from "../contexts/SourceRuntimeContext";
import { mediaThumbCache, mediaThumbCacheKey } from "../lib/mediaThumbCache";

const FETCHES_PER_SOURCE = 4;

interface QueuedRead {
  start: () => void;
}
interface SourceQueue {
  active: number;
  waiting: Set<QueuedRead>;
}
const queues = new Map<string, SourceQueue>();

function enqueueThumbnail(
  sourceKey: string,
  signal: AbortSignal,
  fetch: () => Promise<MediaThumbnailImage | null>,
): Promise<MediaThumbnailImage | null> {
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

const visibilityListeners = new Map<Element, (visible: boolean) => void>();
let observer: IntersectionObserver | undefined;

function observeThumbnail(
  element: Element,
  onVisibility: (visible: boolean) => void,
) {
  if (typeof IntersectionObserver === "undefined") {
    onVisibility(true);
    return;
  }
  observer ??= new IntersectionObserver(
    (entries) => {
      for (const entry of entries)
        visibilityListeners.get(entry.target)?.(entry.isIntersecting);
    },
    { rootMargin: "160px" },
  );
  visibilityListeners.set(element, onVisibility);
  observer.observe(element);
  return () => {
    observer?.unobserve(element);
    visibilityListeners.delete(element);
    if (!visibilityListeners.size) {
      observer?.disconnect();
      observer = undefined;
    }
  };
}

export function useMediaThumb(
  { id, mediaKind }: Pick<MediaGalleryItem, "id" | "mediaKind">,
  width: number,
  videoThumbnails = false,
) {
  const { sourceKey, transport } = useCurrentSourceRuntime();
  const frameRef = useRef<HTMLSpanElement>(null);
  const [visible, setVisible] = useState(false);
  const [preview, setPreview] = useState<{ key: string; url: string } | null>(
    null,
  );
  const noThumbnail = useRef<string>(undefined);
  const supported =
    mediaKind === "image" || (mediaKind === "video" && videoThumbnails);
  const key = mediaThumbCacheKey(sourceKey, id, width);

  useEffect(() => {
    const element = frameRef.current;
    if (supported && element) return observeThumbnail(element, setVisible);
  }, [supported]);

  useEffect(() => {
    if (!visible || !supported || noThumbnail.current === key) return;
    const controller = new AbortController();
    const { signal } = controller;
    let url: string | undefined;
    void (async () => {
      let blob = await mediaThumbCache.load(key);
      if (signal.aborted) return;
      if (!blob) {
        const image = await enqueueThumbnail(sourceKey, signal, () =>
          fetchMediaThumbnail(id, width, transport, signal),
        );
        if (signal.aborted) return;
        if (!image) {
          noThumbnail.current = key;
          return;
        }
        blob = image.blob;
        // Fallback originals would evict many thumbnails each.
        if (image.isThumbnail) void mediaThumbCache.store(key, blob);
      }
      url = URL.createObjectURL(blob);
      setPreview({ key, url });
    })().catch(() => {
      // A failed preview leaves the card's placeholder and can be retried on re-entry.
    });
    return () => {
      controller.abort();
      if (url) URL.revokeObjectURL(url);
      setPreview((previous) => (previous?.url === url ? null : previous));
    };
  }, [id, key, sourceKey, supported, transport, visible, width]);

  return {
    frameRef,
    url: visible && supported && preview?.key === key ? preview.url : undefined,
  };
}
