import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import type { MediaDownloadProgress } from "../lib/mediaDownloadProgress";
import {
  type MediaSlide,
  MediaSlideCache,
  type MediaSlideRequest,
} from "../lib/mediaSlideCache";
import type { SourceTransport } from "../lib/transport";
import { usePageRestored } from "./usePageRestored";

export interface DisplayedSlide extends MediaSlide {
  path: string;
  filePath: string | null;
  mediaType: MediaSlideRequest["mediaType"];
  /** What loaded this slide, for a download that reads the source again. */
  request: MediaSlideRequest;
  /** The service worker serves `url`; `fallbackToBlob` replaces it. */
  streamed: boolean;
}

export function useMediaSlideLoader(
  transport: SourceTransport,
  request: MediaSlideRequest,
  filePath: string | null,
  prefetchRequests: readonly MediaSlideRequest[],
) {
  const cache = useMemo(() => new MediaSlideCache(transport), [transport]);
  const requestRef = useRef(request);
  requestRef.current = request;
  const [displayed, setDisplayed] = useState<{
    cache: MediaSlideCache;
    slide: DisplayedSlide;
    /** Its stream ended; the slide only fills the stage until the next one. */
    retired?: boolean;
  } | null>(null);
  const [failure, setFailure] = useState<{
    cache: MediaSlideCache;
    key: string;
    message: string;
  } | null>(null);
  const [transfer, setTransfer] = useState<{
    cache: MediaSlideCache;
    key: string;
    progress: MediaDownloadProgress;
  } | null>(null);
  const [reloads, setReloads] = useState(0);
  const { key } = request;
  const displayedMedia = displayed?.cache === cache ? displayed.slide : null;
  const error =
    failure?.cache === cache && failure.key === key ? failure.message : null;
  const ready = displayedMedia?.key === key && !displayed?.retired;
  const loading = !ready && error === null;

  useLayoutEffect(() => () => cache.clear(), [cache]);

  // biome-ignore lint/correctness/useExhaustiveDependencies: a reload fetches the same slide again
  useLayoutEffect(() => {
    const target = requestRef.current;
    let obsolete = false;
    cache.abortExcept(new Set([key]));
    // An outgoing video keeps its last frame, but not its transfer.
    if (!cache.has(key) && cache.releaseStream())
      setDisplayed((current) => current && { ...current, retired: true });
    setFailure(null);
    setTransfer(null);

    const display = (slide: MediaSlide) => {
      setDisplayed({
        cache,
        slide: {
          ...slide,
          path: target.path,
          mediaType: target.mediaType,
          filePath,
          request: target,
          streamed: slide.releaseStream !== undefined,
        },
      });
    };
    const existing = cache.get(key);
    if (existing || target.directUrl) {
      const slide = existing ?? {
        key,
        blob: null,
        url: target.directUrl ?? "",
        vector: false,
      };
      cache.show(slide);
      display(slide);
    } else {
      const onProgress = (progress: MediaDownloadProgress) => {
        if (!obsolete) setTransfer({ cache, key, progress });
      };
      void cache.load(target, true, onProgress).then(
        (slide) => {
          if (!obsolete) display(slide);
        },
        (reason: unknown) => {
          if (!obsolete) {
            setFailure({
              cache,
              key,
              message:
                reason instanceof Error
                  ? reason.message
                  : "Failed to load media",
            });
          }
        },
      );
    }
    return () => {
      obsolete = true;
    };
  }, [cache, filePath, key, reloads]);

  useEffect(() => {
    if (!ready) return;
    cache.abortExcept(
      new Set([key, ...prefetchRequests.map((target) => target.key)]),
    );
    for (const target of prefetchRequests) {
      // Players load on demand: one video can outweigh the whole cache.
      if (target.mediaType !== "image") continue;
      if (target.key !== key && !cache.has(target.key)) {
        void cache.load(target, false).catch(() => {
          // A neighbor can still be retried when explicitly selected.
        });
      }
    }
  }, [cache, key, prefetchRequests, ready]);

  // Both report on the current slide. A replaced player can still fail while
  // the next slide loads, which says nothing about that one.
  const fallbackToBlob = useCallback(() => {
    if (!ready || !cache.abandonStream(key)) return;
    setDisplayed(null);
    setReloads((count) => count + 1);
  }, [cache, key, ready]);
  usePageRestored(() => {
    if (!ready || !cache.releaseStream()) return;
    setDisplayed(null);
    setReloads((count) => count + 1);
  });
  const reportPlaybackError = useCallback(
    (message: string) => {
      if (ready) setFailure({ cache, key, message });
    },
    [cache, key, ready],
  );

  return {
    displayedMedia,
    /** Bytes of the slide being loaded; `null` before the first arrive. */
    downloadProgress:
      loading && transfer?.cache === cache && transfer.key === key
        ? transfer.progress
        : null,
    error,
    fallbackToBlob,
    loading,
    /** `displayedMedia` is the slide before the requested one. */
    outgoing: displayedMedia !== null && !ready,
    reportPlaybackError,
  };
}
