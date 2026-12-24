import type { FileOwnerProject } from "./file-owner.js";

/** A file behind an artifact link: the served page, or a source of it. */
export interface ArtifactFile {
  role: "page" | "source";
  /** Absolute path on the YA host. */
  path: string;
  /** Null when no registered project holds the file, so it has no share. */
  owner: FileOwnerProject | null;
}

/** `GET /api/artifacts/files?url=`: the page first, then its sources. */
export interface ArtifactFilesResponse {
  files: ArtifactFile[];
}
