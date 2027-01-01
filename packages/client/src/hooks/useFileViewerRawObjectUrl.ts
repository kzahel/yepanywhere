import type { FileContentResponse } from "@yep-anywhere/shared";
import { useCallback, useEffect, useMemo, useState } from "react";
import { getEmbeddedMediaKind } from "../components/FileViewerEmbeddedMedia";
import { isImageFile } from "../lib/fileViewerContent";
import type { FileViewerSource } from "../lib/fileViewerTypes";
import type { MediaDownloadProgress } from "../lib/mediaDownloadProgress";
import type { LocalMediaSource } from "../lib/localMediaSource";
import { registerStreamedMedia } from "../lib/streamedMedia";
import { getPathBasename } from "../lib/text";
import type { SourceTransport } from "../lib/transport";
import { usePageRestored } from "./usePageRestored";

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
  mediaSource,
  sameOriginUrls,
  setError,
}: {
  source: FileViewerSource;
  fileData: FileContentResponse | null;
  filePath: string;
  transport: SourceTransport;
  /** Plays video and audio without the whole file, where it can. */
  mediaSource: LocalMediaSource | undefined;
  sameOriginUrls: boolean;
  setError: (message: string) => void;
}): RawFileMedia {
  /** The loaded file whose stream failed, until it is loaded again. */
  const [blobOnly, setBlobOnly] = useState<FileContentResponse | null>(null);
  const streamable = blobOnly !== fileData;
  const [restores, setRestores] = useState(0);
  // Identifies one load, so that what an earlier one left is never shown.
  // biome-ignore lint/correctness/useExhaustiveDependencies: a restored page loads again
  const load = useMemo(
    () => ({
      fileData,
      filePath,
      mediaSource,
      sameOriginUrls,
      source,
      streamable,
    }),
    [
      fileData,
      filePath,
      mediaSource,
      restores,
      sameOriginUrls,
      source,
      streamable,
    ],
  );
  type Load = typeof load;
  const [media, setMedia] = useState<{
    load: Load;
    url: string;
    streamed: boolean;
  } | null>(null);
  const [transfer, setTransfer] = useState<{
    load: Load;
    progress: MediaDownloadProgress;
  } | null>(null);

  useEffect(() => {
    const { fileData, filePath, mediaSource, sameOriginUrls, source } = load;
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
    const streamsPlayer =
      load.streamable && (kind === "video" || kind === "audio");
    const openPlayer = streamsPlayer ? mediaSource?.openPlayer : undefined;
    const streamPath = streamsPlayer
      ? source.getRawFileStreamPath?.(fileData)
      : null;

    const fetchUrl = async () => {
      const stream = openPlayer
        ? await openPlayer(filePath, signal)
        : streamPath
          ? await registerStreamedMedia(
              streamPath,
              getPathBasename(filePath),
              transport,
              { contentType: mimeType, signal },
            )
          : null;
      if (stream) {
        release = stream.release;
        if (signal.aborted) release();
        else setMedia({ load, url: stream.url, streamed: true });
        return;
      }
      if (signal.aborted) return;
      const blob = await fetchRawFileBlob(fileData, filePath, false, {
        signal,
        onProgress: (progress) => {
          if (!signal.aborted) setTransfer({ load, progress });
        },
      });
      if (signal.aborted) return;
      // PDF and media players key off the blob's type, which a relayed
      // fetch may leave empty.
      const url = URL.createObjectURL(
        blob.type === mimeType ? blob : new Blob([blob], { type: mimeType }),
      );
      release = () => URL.revokeObjectURL(url);
      setMedia({ load, url, streamed: false });
    };
    void fetchUrl().catch((err) => {
      if (signal.aborted) return;
      setError(err instanceof Error ? err.message : String(err));
    });

    return () => {
      controller.abort();
      release?.();
    };
  }, [load, setError, transport]);

  const current = media?.load === load ? media : null;
  const fallbackToBlob = useCallback(() => setBlobOnly(fileData), [fileData]);
  usePageRestored(() => {
    if (current?.streamed) setRestores((count) => count + 1);
  });
  return {
    url: current?.url ?? null,
    downloadProgress: transfer?.load === load ? transfer.progress : null,
    fallbackToBlob: current?.streamed ? fallbackToBlob : undefined,
  };
}
