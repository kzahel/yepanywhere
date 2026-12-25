import type { FileContentResponse } from "@yep-anywhere/shared";
import { useEffect, useState } from "react";
import { getEmbeddedMediaKind } from "../components/FileViewerEmbeddedMedia";
import { isImageFile } from "../lib/fileViewerContent";
import type { FileViewerSource } from "../lib/fileViewerTypes";

/** An object URL for media the browser cannot fetch from the server itself. */
export function useFileViewerRawObjectUrl({
  source,
  fileData,
  filePath,
  sameOriginUrls,
  setError,
}: {
  source: FileViewerSource;
  fileData: FileContentResponse | null;
  filePath: string;
  sameOriginUrls: boolean;
  setError: (message: string) => void;
}): string | null {
  const [rawObjectUrl, setRawObjectUrl] = useState<string | null>(null);
  useEffect(() => {
    const mimeType = fileData?.metadata.mimeType;
    if (
      !fileData ||
      !mimeType ||
      !(isImageFile(mimeType) || getEmbeddedMediaKind(mimeType))
    ) {
      setRawObjectUrl(null);
      return;
    }
    // An addressable server lets the browser read the raw response itself,
    // streaming and range-seeking it, instead of holding the file in a Blob.
    if (!source.fetchRawFileBlob || sameOriginUrls) {
      setRawObjectUrl(null);
      return;
    }

    let cancelled = false;
    let objectUrl: string | null = null;
    setRawObjectUrl(null);
    void source
      .fetchRawFileBlob(fileData, filePath, false)
      .then((blob) => {
        if (cancelled) return;
        // PDF and media players key off the blob's type, which a relayed
        // fetch may leave empty.
        objectUrl = URL.createObjectURL(
          blob.type === mimeType ? blob : new Blob([blob], { type: mimeType }),
        );
        setRawObjectUrl(objectUrl);
      })
      .catch((err) => {
        if (cancelled) return;
        setError(err instanceof Error ? err.message : String(err));
      });

    return () => {
      cancelled = true;
      if (objectUrl) {
        URL.revokeObjectURL(objectUrl);
      }
    };
  }, [fileData, filePath, sameOriginUrls, setError, source]);
  return rawObjectUrl;
}
