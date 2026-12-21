import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import {
  type MediaSlide,
  MediaSlideCache,
  type MediaSlideRequest,
} from "../lib/mediaSlideCache";
import type { SourceTransport } from "../lib/transport";

interface DisplayedSlide extends MediaSlide {
  path: string;
  filePath: string | null;
  mediaType: MediaSlideRequest["mediaType"];
}

export function useMediaSlideLoader(
  transport: SourceTransport,
  request: MediaSlideRequest,
  filePath: string | null,
  prefetchRequests: readonly MediaSlideRequest[],
) {
  // biome-ignore lint/correctness/useExhaustiveDependencies: A transport switch retires media from the previous source.
  const cache = useMemo(() => new MediaSlideCache(), [transport]);
  const requestRef = useRef(request);
  requestRef.current = request;
  const [displayed, setDisplayed] = useState<{
    cache: MediaSlideCache;
    slide: DisplayedSlide;
  } | null>(null);
  const [failure, setFailure] = useState<{
    cache: MediaSlideCache;
    key: string;
    message: string;
  } | null>(null);
  const displayedMedia = displayed?.cache === cache ? displayed.slide : null;
  const error =
    failure?.cache === cache && failure.key === request.key
      ? failure.message
      : null;
  const ready = displayedMedia?.key === request.key;
  const { key } = request;

  useLayoutEffect(() => () => cache.clear(), [cache]);

  useLayoutEffect(() => {
    const target = requestRef.current;
    let obsolete = false;
    cache.abortExcept(new Set([key]));
    setFailure(null);

    const display = (slide: MediaSlide) => {
      setDisplayed({
        cache,
        slide: {
          ...slide,
          path: target.path,
          mediaType: target.mediaType,
          filePath,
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
      void cache.load(target, true).then(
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
  }, [cache, filePath, key]);

  useEffect(() => {
    if (!ready) return;
    cache.abortExcept(new Set(prefetchRequests.map((target) => target.key)));
    for (const target of prefetchRequests) {
      if (target.key !== key && !cache.has(target.key)) {
        void cache.load(target, false).catch(() => {
          // A neighbor can still be retried when explicitly selected.
        });
      }
    }
  }, [cache, key, prefetchRequests, ready]);

  return { displayedMedia, error, loading: !ready && error === null };
}
