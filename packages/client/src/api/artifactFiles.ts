import type { ArtifactFilesResponse } from "@yep-anywhere/shared";
import { fetchJSON } from "./sourceApiFetch";

/** The page behind an artifact link and its sources; needs `artifact-files`. */
export function fetchArtifactFiles(
  artifactUrl: string,
): Promise<ArtifactFilesResponse> {
  const query = new URLSearchParams({ url: artifactUrl });
  return fetchJSON<ArtifactFilesResponse>(`/artifacts/files?${query}`);
}
