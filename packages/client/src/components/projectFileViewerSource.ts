import { api } from "../api/client";
import { getEmbeddedFileMediaBlob } from "../lib/embeddedFileMedia";
import { fetchMediaBlob } from "../lib/fetchMediaBlob";
import type { FileViewerSource } from "../lib/fileViewerTypes";

export const DEFAULT_FILE_VIEWER_SOURCE: FileViewerSource = {
  loadFile: (projectId, filePath, highlight, lineNumber, lineEnd, viewMode) =>
    api.getFile(projectId, filePath, highlight, lineNumber, lineEnd, viewMode),
  getRawFileUrl: (projectId, filePath, download) =>
    api.getFileRawUrl(projectId, filePath, download),
  statFile: (projectId, filePath) => api.getFileMetadata(projectId, filePath),
  listFolder: (projectId, folderPath) => api.listFolder(projectId, folderPath),
  // Fetch raw bytes through the active source transport so images and downloads
  // work when same-origin /api URLs cannot address the source.
  fetchRawFileBlob: (fileData, _filePath, download, options) => {
    const { rawUrl } = fileData;
    if (!rawUrl) {
      throw new Error("Raw file URL unavailable");
    }
    const apiPath = download
      ? `${rawUrl}${rawUrl.includes("?") ? "&" : "?"}download=true`
      : rawUrl;
    return fetchMediaBlob(apiPath, undefined, options?.signal, {
      onProgress: options?.onProgress,
    });
  },
  getRawFileStreamPath: (fileData) => fileData.rawUrl ?? null,
  createMediaSource: (fileData) =>
    fileData
      ? {
          fetchBlob: async (path, apiPath, _purpose, signal, onProgress) => {
            const embedded = getEmbeddedFileMediaBlob(fileData, path);
            return (
              embedded ??
              fetchMediaBlob(apiPath, undefined, signal, { onProgress })
            );
          },
        }
      : undefined,
};
