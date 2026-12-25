import type { FileContentResponse } from "@yep-anywhere/shared";
import { versionedRawFileUrl } from "./fileViewerContent";
import type { FileViewerSource } from "./fileViewerTypes";

/** Where a loaded file's bytes can be read, shown and opened. */
export function fileViewerMediaUrls({
  source,
  fileData,
  projectId,
  filePath,
  sameOriginUrls,
  rawObjectUrl,
}: {
  source: FileViewerSource;
  fileData: FileContentResponse | null;
  projectId: string;
  filePath: string;
  sameOriginUrls: boolean;
  rawObjectUrl: string | null;
}) {
  if (!fileData) return { rawFileUrl: null, displayUrl: null, openUrl: null };
  const rawFileUrl =
    source.getRawFileUrl?.(projectId, filePath, false) ?? fileData.rawUrl;
  if (sameOriginUrls && rawFileUrl) {
    return {
      rawFileUrl,
      // What a direct tab renders for images and embedded media: the raw
      // response, keyed by file version so a reload after an edit refetches it.
      displayUrl: versionedRawFileUrl(rawFileUrl, fileData.metadata),
      openUrl: rawFileUrl,
    };
  }
  const readableUrl = source.fetchRawFileBlob ? null : rawFileUrl;
  return {
    rawFileUrl,
    displayUrl: source.fetchRawFileBlob ? rawObjectUrl : rawFileUrl,
    openUrl: rawObjectUrl ?? readableUrl,
  };
}
