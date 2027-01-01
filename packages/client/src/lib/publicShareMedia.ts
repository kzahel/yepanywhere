/**
 * How a public share's viewer plays, shows and saves a file the share serves.
 * Without a relay the browser reads the share's own URL. Over one, the page
 * reads ranges: a player gets them through the service worker, and a download
 * goes to disk as it arrives.
 */
import type { FileContentResponse } from "@yep-anywhere/shared";
import type { LocalMediaSource, MediaPlayerUrl } from "./localMediaSource";
import { isDirectPublicShare } from "./publicShareDirectConnection";
import {
  buildPublicShareRawFileApiPath,
  fetchPublicShareRawFileBlob,
  type PublicShareRelayFileGrant,
} from "./publicShareFiles";
import {
  publicShareDownloadPath,
  type PublicShareFileLocation,
  PublicShareFileReader,
  streamPublicShareFile,
} from "./publicShareRawFile";
import { serveMediaThroughWorker } from "./serviceWorkerMedia";
import { getPathBasename } from "./text";

function shareFileLocation(
  share: PublicShareRelayFileGrant,
  filePath: string,
): PublicShareFileLocation {
  const path = buildPublicShareRawFileApiPath(share, filePath);
  if (!path) throw new Error("File is outside this public share");
  return {
    path,
    relayUrl: share.relayUrl,
    relayUsername: share.relayUsername,
  };
}

/**
 * The type a player's URL may carry, or null for anything but audio and
 * video. A `+` suffix is refused because browsers run scripts in `+xml`.
 * `public/sw.js` applies the same rule to what it serves.
 */
function playableType(contentType: unknown): string | null {
  if (typeof contentType !== "string") return null;
  const type = contentType.split(";", 1)[0]?.trim().toLowerCase() ?? "";
  return /^(?:audio|video)\/[a-z0-9][a-z0-9!#$&^_.-]*$/.test(type)
    ? type
    : null;
}

/**
 * Opens relayed video or audio for a player. Its first range is read before
 * this resolves, so a file the share refuses rejects with the reason.
 */
export async function openPublicSharePlayer(
  location: PublicShareFileLocation,
  fileName: string,
  signal?: AbortSignal,
): Promise<MediaPlayerUrl> {
  const controller = new AbortController();
  const abort = () => controller.abort();
  signal?.addEventListener("abort", abort, { once: true });
  if (signal?.aborted) abort();
  const reader = new PublicShareFileReader(location, controller.signal);
  let keepReader = false;
  try {
    const first = await reader.read(0);
    const { total } = first;
    const contentType = playableType(first.contentType);
    if (first.bytes.length < total && contentType) {
      const media = await serveMediaThroughWorker(fileName, {
        total,
        read: async (start, end) => {
          if (start >= first.bytes.length) return await reader.read(start, end);
          const last = Math.min(end ?? total - 1, first.bytes.length - 1);
          const bytes = first.bytes.subarray(start, last + 1);
          return { bytes, start, total, contentType };
        },
      });
      // The viewer may have closed while the worker was asked.
      if (controller.signal.aborted) media?.release();
      controller.signal.throwIfAborted();
      if (media) {
        keepReader = true;
        return {
          url: media.url,
          release: () => {
            media.release();
            controller.abort();
          },
        };
      }
    }

    const parts = [first.bytes];
    let next = first.bytes.length;
    while (next < total) {
      const { bytes } = await reader.read(next);
      parts.push(bytes);
      next += bytes.length;
    }
    controller.signal.throwIfAborted();
    // Opened in a tab, an object URL is a page of this origin: no other type
    // may name what it holds.
    const type = contentType ?? "application/octet-stream";
    const url = URL.createObjectURL(new Blob(parts, { type }));
    return { url, release: () => URL.revokeObjectURL(url) };
  } finally {
    signal?.removeEventListener("abort", abort);
    if (!keepReader) controller.abort();
  }
}

/**
 * A share's files as a media source. `fileData` is the document being viewed,
 * whose embedded media needs no request; `filePath` names the one file to
 * read, for media shown under another path.
 */
export function publicShareMediaSource(
  share: PublicShareRelayFileGrant,
  {
    fileData = null,
    filePath,
  }: { fileData?: FileContentResponse | null; filePath?: string } = {},
): LocalMediaSource {
  const fileFor = (path: string) => filePath ?? path;
  const source: LocalMediaSource = {
    buildApiPath: (path) =>
      buildPublicShareRawFileApiPath(share, fileFor(path)),
    fetchBlob: (path, _apiPath, _purpose, signal) =>
      fetchPublicShareRawFileBlob(share, fileData, fileFor(path), signal),
  };
  if (isDirectPublicShare(share)) {
    source.directUrl = (path, download) => {
      const url = buildPublicShareRawFileApiPath(share, fileFor(path));
      return url && download ? publicShareDownloadPath(url) : url;
    };
    return source;
  }
  source.openPlayer = async (path, signal) =>
    await openPublicSharePlayer(
      shareFileLocation(share, fileFor(path)),
      getPathBasename(path),
      signal,
    );
  source.openDownload = async (path) =>
    await streamPublicShareFile(shareFileLocation(share, fileFor(path)));
  return source;
}
