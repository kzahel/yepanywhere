import type { Project } from "../supervisor/types.js";

/** Shape and acceptance rules of the optional on-disk project scan cache. */
export const PROJECT_SCAN_CACHE_VERSION = 7;

export interface ProjectScanSourceState {
  projectsDir: string;
  projectsDirMtimeMs: number | null;
  projectsDirExists: boolean;
  projectsDirEntries: string[];
  codexSessionsDir: string;
  codexSessionsDirMtimeMs: number | null;
  codexSessionsDirExists: boolean;
  projectMetadataFilePath: string | null;
  projectMetadataFileMtimeMs: number | null;
  projectMetadataFileExists: boolean;
  enableCodex: boolean;
}

export interface CachedProjectSnapshotData {
  cacheVersion: number;
  generatedAt: number;
  sourceState: ProjectScanSourceState;
  projects: Project[];
}

export function areSourceStatesCompatible(
  current: ProjectScanSourceState,
  cached: ProjectScanSourceState,
): boolean {
  return (
    current.projectsDir === cached.projectsDir &&
    current.projectsDirExists === cached.projectsDirExists &&
    current.projectsDirMtimeMs === cached.projectsDirMtimeMs &&
    current.projectsDirEntries.length === cached.projectsDirEntries.length &&
    current.projectsDirEntries.every(
      (entry, index) => entry === cached.projectsDirEntries[index],
    ) &&
    current.codexSessionsDir === cached.codexSessionsDir &&
    current.codexSessionsDirExists === cached.codexSessionsDirExists &&
    current.codexSessionsDirMtimeMs === cached.codexSessionsDirMtimeMs &&
    current.projectMetadataFilePath === cached.projectMetadataFilePath &&
    current.projectMetadataFileExists === cached.projectMetadataFileExists &&
    current.projectMetadataFileMtimeMs === cached.projectMetadataFileMtimeMs &&
    current.enableCodex === cached.enableCodex
  );
}

export function isValidCachedSnapshot(
  value: unknown,
): value is CachedProjectSnapshotData {
  if (typeof value !== "object" || value === null) return false;

  const snapshot = value as Partial<CachedProjectSnapshotData>;
  if (snapshot.cacheVersion !== PROJECT_SCAN_CACHE_VERSION) return false;
  if (typeof snapshot.generatedAt !== "number") return false;
  if (!Array.isArray(snapshot.projects)) return false;
  if (!isValidSourceState(snapshot.sourceState)) return false;

  return true;
}

function isValidSourceState(value: unknown): value is ProjectScanSourceState {
  if (typeof value !== "object" || value === null) return false;
  const state = value as Partial<ProjectScanSourceState>;

  return (
    typeof state.projectsDir === "string" &&
    (state.projectsDirMtimeMs === null ||
      typeof state.projectsDirMtimeMs === "number") &&
    typeof state.projectsDirExists === "boolean" &&
    Array.isArray(state.projectsDirEntries) &&
    state.projectsDirEntries.every((entry) => typeof entry === "string") &&
    typeof state.codexSessionsDir === "string" &&
    (state.codexSessionsDirMtimeMs === null ||
      typeof state.codexSessionsDirMtimeMs === "number") &&
    typeof state.codexSessionsDirExists === "boolean" &&
    (state.projectMetadataFilePath === null ||
      typeof state.projectMetadataFilePath === "string") &&
    (state.projectMetadataFileMtimeMs === null ||
      typeof state.projectMetadataFileMtimeMs === "number") &&
    typeof state.projectMetadataFileExists === "boolean" &&
    typeof state.enableCodex === "boolean"
  );
}
