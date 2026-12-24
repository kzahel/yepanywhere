import type {
  FileContentResponse,
  FileOwnerResponse,
  FolderListingResponse,
} from "@yep-anywhere/shared";
import { fetchJSON } from "./sourceApiFetch";
import { viewReadSignal } from "./viewReadSignal";
import { duckDbPreview } from "../lib/duckDbPreview";

/**
 * Project raw-file API path: the original bytes of a project file, as an
 * attachment when `download` is set. Source transports take it after
 * `toSourceTransportApiPath`.
 */
export function projectRawFileApiPath(
  projectId: string,
  path: string,
  download = false,
): string {
  const params = new URLSearchParams({ path });
  if (download) params.set("download", "true");
  return `/api/projects/${encodeURIComponent(projectId)}/files/raw?${params.toString()}`;
}

export const fileApi = {
  /**
   * The registered project owning an absolute or `~/` file, resolved on the
   * server; `projectId` only authorizes the request. Needs `file-owner-project`.
   */
  getFileOwner: (projectId: string, path: string) =>
    fetchJSON<FileOwnerResponse>(
      `/projects/${projectId}/file-owner?${new URLSearchParams({ path }).toString()}`,
    ),

  getFile: (
    projectId: string,
    path: string,
    highlight = false,
    lineNumber?: number,
    lineEnd?: number,
    viewMode?: "full" | "range",
    signal?: AbortSignal,
  ) => {
    const params = new URLSearchParams({ path });
    if (!duckDbPreview.read()) params.set("duckdbPreview", "off");
    if (highlight) params.set("highlight", "true");
    if (lineNumber !== undefined) params.set("line", String(lineNumber));
    if (lineEnd !== undefined) params.set("lineEnd", String(lineEnd));
    if (viewMode === "range") params.set("view", "range");
    return fetchJSON<FileContentResponse>(
      `/projects/${projectId}/files?${params.toString()}`,
      { signal: viewReadSignal(signal) },
    );
  },

  /** Metadata only, for freshness checks; the server reads no content. */
  getFileMetadata: (projectId: string, path: string) => {
    const params = new URLSearchParams({ path, metadata: "only" });
    return fetchJSON<FileContentResponse>(
      `/projects/${projectId}/files?${params.toString()}`,
    );
  },

  getFileRawUrl: projectRawFileApiPath,

  /** One folder's direct children; requires `file-folder-listing`. */
  listFolder: (projectId: string, path: string) => {
    const params = new URLSearchParams({ path });
    return fetchJSON<FolderListingResponse>(
      `/projects/${projectId}/files/list?${params.toString()}`,
    );
  },

  /**
   * Expand diff context to show full file.
   * Returns syntax-highlighted diff with the entire file as context.
   * Uses originalFile from SDK Edit result (never truncated, verified up to 150KB+).
   */
  expandDiffContext: (
    projectId: string,
    filePath: string,
    oldString: string,
    newString: string,
    originalFile: string,
  ) =>
    fetchJSON<{
      structuredPatch: Array<{
        oldStart: number;
        oldLines: number;
        newStart: number;
        newLines: number;
        lines: string[];
      }>;
      diffHtml: string;
    }>(`/projects/${projectId}/diff/expand`, {
      method: "POST",
      body: JSON.stringify({ filePath, oldString, newString, originalFile }),
    }),
};
