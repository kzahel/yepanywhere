import type { FileContentResponse } from "@yep-anywhere/shared";
import { useCallback, useEffect, useState } from "react";
import { getEmbeddedMediaKind } from "../components/FileViewerEmbeddedMedia";
import { isImageFile } from "../lib/fileViewerContent";
import type { FileViewerSource } from "../lib/fileViewerTypes";
import type { MediaDownloadProgress } from "../lib/mediaDownloadProgress";
import { registerStreamedMedia } from "../lib/streamedMedia";
import { getPathBasename } from "../lib/text";
import type { SourceTransport } from "../lib/transport";

interface RawFileMedia {
  url: string | null;
  /** Bytes fetched while `url` is null; null before the first arrive. */
  downloadProgress: MediaDownloadProgress | null;
  /** Set while the service worker serves `url`: fetch the whole file instead. */
  fallbackToBlob?: () => void;
}

/**
 * A URL for media the browser cannot fetch from the server itself: one the
 * service worker streams to a player, or an object URL of the whole file.
 */
export function useFileViewerRawObjectUrl({
  source,
  fileData,
  filePath,
  transport,
  setError,
}: {
  source: FileViewerSource;
  fileData: FileContentResponse | null;
  filePath: string;
  transport: SourceTransport;
  setError: (message: string) => void;
}): RawFileMedia {
  const [media, setMedia] = useState<{
    url: string;
    streamed: boolean;
  } | null>(null);
  const [downloadProgress, setDownloadProgress] =
    useState<MediaDownloadProgress | null>(null);
  /** The loaded file whose stream failed, until it is loaded again. */
  const [blobOnly, setBlobOnly] = useState<FileContentResponse | null>(null);
  const streamable = blobOnly !== fileData;
  const { sameOriginUrls } = transport.capabilities;

  useEffect(() => {
    setMedia(null);
    setDownloadProgress(null);
    const mimeType = fileData?.metadata.mimeType;
    const kind = mimeType ? getEmbeddedMediaKind(mimeType) : null;
    const { fetchRawFileBlob } = source;
    // An addressable server lets the browser read the raw response itself,
    // streaming and range-seeking it, instead of holding the file in a Blob.
    if (
      !fileData ||
      !mimeType ||
      !(kind || isImageFile(mimeType)) ||
      !fetchRawFileBlob ||
      sameOriginUrls
    ) {
      return;
    }

    const controller = new AbortController();
    const { signal } = controller;
    let release: (() => void) | undefined;
    const streamPath =
      streamable && (kind === "video" || kind === "audio")
        ? source.getRawFileStreamPath?.(fileData)
        : null;

    const load = async () => {
      const stream = streamPath
        ? await registerStreamedMedia(
            streamPath,
            getPathBasename(filePath),
            transport,
            { contentType: mimeType },
          )
        : null;
      if (stream) {
        release = stream.release;
        if (signal.aborted) release();
        else setMedia({ url: stream.url, streamed: true });
        return;
      }
      if (signal.aborted) return;
      const blob = await fetchRawFileBlob(fileData, filePath, false, {
        signal,
        onProgress: (progress) => {
          if (!signal.aborted) setDownloadProgress(progress);
        },
      });
      if (signal.aborted) return;
      // PDF and media players key off the blob's type, which a relayed
      // fetch may leave empty.
      const url = URL.createObjectURL(
        blob.type === mimeType ? blob : new Blob([blob], { type: mimeType }),
      );
      release = () => URL.revokeObjectURL(url);
      setMedia({ url, streamed: false });
    };
    void load().catch((err) => {
      if (signal.aborted) return;
      setError(err instanceof Error ? err.message : String(err));
    });

    return () => {
      controller.abort();
      release?.();
    };
  }, [
    fileData,
    filePath,
    sameOriginUrls,
    setError,
    source,
    streamable,
    transport,
  ]);

  const fallbackToBlob = useCallback(() => setBlobOnly(fileData), [fileData]);
  return {
    url: media?.url ?? null,
    downloadProgress,
    fallbackToBlob: media?.streamed ? fallbackToBlob : undefined,
  };
}
