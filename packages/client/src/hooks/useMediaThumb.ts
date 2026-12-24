import type { MediaGalleryItem } from "@yep-anywhere/shared/media-gallery";
import { useEffect, useRef, useState } from "react";
import { fetchMediaThumbnail } from "../api/mediaGalleryClient";
import { useCurrentSourceRuntime } from "../contexts/SourceRuntimeContext";
import { enqueueThumbnail, observeThumbnail } from "../lib/inlineThumbLoader";
import { mediaThumbCache, mediaThumbCacheKey } from "../lib/mediaThumbCache";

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
    return;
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
