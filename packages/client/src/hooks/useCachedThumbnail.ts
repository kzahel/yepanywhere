import { useEffect, useState } from "react";
import { useCurrentSourceRuntime } from "../contexts/SourceRuntimeContext";
import { loadCachedThumbnail } from "../lib/inlineThumbLoader";

/** An object URL for a thumbnail this browser already holds, if any. */
export function useCachedThumbnail(id: string | null): string | undefined {
  const { sourceKey } = useCurrentSourceRuntime();
  const [url, setUrl] = useState<string>();
  useEffect(() => {
    if (!id) return;
    let cancelled = false;
    let objectUrl: string | undefined;
    void loadCachedThumbnail(sourceKey, id).then((blob) => {
      if (cancelled || !blob) return;
      objectUrl = URL.createObjectURL(blob);
      setUrl(objectUrl);
    });
    return () => {
      cancelled = true;
      if (objectUrl) URL.revokeObjectURL(objectUrl);
      setUrl(undefined);
    };
  }, [id, sourceKey]);
  return url;
}
