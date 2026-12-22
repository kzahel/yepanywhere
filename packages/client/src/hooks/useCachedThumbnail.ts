import { useEffect, useState } from "react";
import { useCurrentSourceRuntime } from "../contexts/SourceRuntimeContext";
import { loadCachedThumbnail } from "../lib/inlineThumbLoader";

/** An object URL for a thumbnail this browser already holds, if any. */
export function useCachedThumbnail(id: string | null): string | undefined {
  const { sourceKey } = useCurrentSourceRuntime();
  const [thumbnail, setThumbnail] = useState<{
    sourceKey: string;
    id: string;
    url: string;
  }>();
  useEffect(() => {
    if (!id) return;
    let cancelled = false;
    let url: string | undefined;
    void loadCachedThumbnail(sourceKey, id).then((blob) => {
      if (cancelled || !blob) return;
      url = URL.createObjectURL(blob);
      setThumbnail({ sourceKey, id, url });
    });
    return () => {
      cancelled = true;
      if (url) URL.revokeObjectURL(url);
      setThumbnail(undefined);
    };
  }, [id, sourceKey]);
  // The render that switches images still holds the previous image's URL.
  return thumbnail?.id === id && thumbnail?.sourceKey === sourceKey
    ? thumbnail?.url
    : undefined;
}
