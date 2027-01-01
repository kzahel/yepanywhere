import type { LocalFileScope } from "../hooks/useLocalFileScope";
import {
  buildMediaApiPath,
  fetchLocalMediaBlob,
  type LocalMediaSource,
} from "./localMediaSource";
import type { ResourceDownload } from "./resourceDownload";
import { getPathBasename } from "./text";
import type { SourceTransport } from "./transport";

/** How to save a media file: streamed wherever its source can stream it. */
export function mediaDownload(
  path: string,
  mediaSource: LocalMediaSource | undefined,
  transport: SourceTransport,
  scope: LocalFileScope | undefined,
): ResourceDownload {
  const fileName = getPathBasename(path);
  const url = mediaSource?.directUrl?.(path, true);
  if (url) return { url, fileName };
  const openDownload = mediaSource?.openDownload;
  return {
    fileName,
    loadBlob: () =>
      fetchLocalMediaBlob(path, mediaSource, "modal", transport, scope),
    openStream: openDownload && (() => openDownload(path)),
    // A source that supplies bytes itself has no address to hand out.
    directUrl: mediaSource?.fetchBlob
      ? undefined
      : (buildMediaApiPath(path, mediaSource, scope) ?? undefined),
  };
}
