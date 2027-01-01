import type { PublicShareContextValue } from "../contexts/PublicShareContext";
import type { LocalMediaSource } from "../components/LocalMediaModal";
import { loadCachedAttachmentPreview } from "./attachmentPreviewCache";
import { getPersistedAttachmentUploadUrl } from "./attachmentUploadUrl";
import { fetchMediaBlob } from "./fetchMediaBlob";
import { buildPublicShareRawFileApiPath } from "./publicShareFiles";
import { fetchPublicShareBlobViaRelay } from "./publicShareRelay";
import { sessionImageSource } from "./sessionImageSource";
import type { SessionTranscriptMedia } from "./sessionTranscriptMedia";
import type { SourceTransport } from "./transport/types";

export function getAttachmentIdFromPersistedPath(
  filePath: string | undefined,
): string | null {
  const filename = filePath?.split(/[\\/]/).pop() ?? "";
  return /^([0-9a-f-]{36})_/i.exec(filename)?.[1] ?? null;
}

export function readAttachmentMediaCache(
  attachmentId: string,
  path?: string,
): () => ReturnType<typeof loadCachedAttachmentPreview> {
  let lookup: ReturnType<typeof loadCachedAttachmentPreview> | undefined;
  return () => {
    lookup ??= loadCachedAttachmentPreview(attachmentId, path).catch(
      () => null,
    );
    return lookup;
  };
}

export function publicTranscriptMediaSource(
  share: PublicShareContextValue,
  filePath?: string,
): LocalMediaSource {
  return {
    buildApiPath: (path) =>
      buildPublicShareRawFileApiPath(share, filePath ?? path),
    fetchBlob: (_path, apiPath) =>
      fetchPublicShareBlobViaRelay({
        path: apiPath,
        relayUrl: share.relayUrl,
        relayUsername: share.relayUsername,
      }),
  };
}

export function createAttachmentMediaSource({
  path,
  previewUrl,
  remotePath,
  readCached,
  loadedBlob,
  share,
  transport,
  unavailable,
}: {
  path?: string;
  previewUrl?: string;
  remotePath: string | null;
  readCached: ReturnType<typeof readAttachmentMediaCache>;
  loadedBlob?: () => Blob | null | undefined;
  share: PublicShareContextValue | null;
  transport: SourceTransport;
  unavailable: string;
}): LocalMediaSource {
  const originalPath =
    !share &&
    remotePath?.startsWith("/api/local-image?") &&
    path?.replaceAll("\\", "/").includes("/.rendez/delivered/")
      ? `${remotePath}&rendezOriginal=1`
      : null;
  return {
    buildApiPath: () => remotePath ?? "attachment-preview",
    async fetchBlob(_path, _apiPath, _purpose, signal, onProgress) {
      const inline = /^data:(image\/[a-z0-9.+-]+);base64,/i.exec(
        previewUrl ?? "",
      );
      if (previewUrl && inline?.[1]) {
        signal?.throwIfAborted();
        return decodeImageBlob(previewUrl.slice(inline[0].length), inline[1]);
      }
      if (share) {
        if (!remotePath) throw new Error(unavailable);
        return (
          loadedBlob?.() ??
          fetchPublicShareBlobViaRelay({
            path: remotePath,
            relayUrl: share.relayUrl,
            relayUsername: share.relayUsername,
          })
        );
      }
      if (previewUrl) {
        const response = await fetch(previewUrl, { signal });
        if (!response.ok) throw new Error(unavailable);
        return response.blob();
      }
      const cached = await readCached();
      signal?.throwIfAborted();
      if (cached) return cached.fullBlob;
      if (originalPath) {
        try {
          return await fetchMediaBlob(originalPath, transport, signal, {
            onProgress,
          });
        } catch {
          signal?.throwIfAborted();
        }
      }
      const loaded = loadedBlob?.();
      if (loaded) return loaded;
      if (remotePath)
        return fetchMediaBlob(remotePath, transport, signal, { onProgress });
      throw new Error(unavailable);
    },
  };
}

function decodeImageBlob(base64: string, mimeType: string): Blob {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) {
    bytes[index] = binary.charCodeAt(index);
  }
  return new Blob([bytes], { type: mimeType });
}

export function readImageMediaSource(
  base64: string,
  mimeType: string,
): LocalMediaSource {
  return {
    async fetchBlob() {
      return decodeImageBlob(base64, mimeType);
    },
  };
}

export function resolveTranscriptMediaSource(
  entry: SessionTranscriptMedia,
  {
    projectId,
    sessionId,
    share,
    transport,
    unavailable,
  }: {
    projectId?: string;
    sessionId?: string;
    share: PublicShareContextValue | null;
    transport: SourceTransport;
    unavailable: string;
  },
): LocalMediaSource | undefined {
  switch (entry.source) {
    case "attachment": {
      const path = entry.filePath ?? undefined;
      return createAttachmentMediaSource({
        path,
        previewUrl: entry.previewUrl,
        readCached: readAttachmentMediaCache(
          getAttachmentIdFromPersistedPath(path) ?? path ?? entry.path,
          path,
        ),
        remotePath: share
          ? path
            ? buildPublicShareRawFileApiPath(share, path)
            : null
          : getPersistedAttachmentUploadUrl(path, projectId),
        share,
        transport,
        unavailable,
      });
    }
    case "stored":
      return share && entry.filePath
        ? publicTranscriptMediaSource(share, entry.filePath)
        : sessionImageSource(projectId, sessionId, entry.mediaId);
    case "read":
      if (entry.base64)
        return readImageMediaSource(entry.base64, entry.mimeType ?? "");
      return share ? publicTranscriptMediaSource(share) : undefined;
    case "path":
      return share ? publicTranscriptMediaSource(share) : undefined;
  }
}
