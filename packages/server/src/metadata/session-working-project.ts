import type { SessionSandboxLevel, UrlProjectId } from "@yep-anywhere/shared";
import { encodeProjectId } from "../projects/paths.js";

interface SavedProject {
  workingProjectId?: UrlProjectId;
  sandboxLevel?: SessionSandboxLevel;
  sandboxProjectPath?: string;
}

/**
 * The project to save when a move clears it, meaning the transcript's own. A
 * sandboxed session is found through its saved project, because its transcript
 * lives in private state no project scan reads, so it keeps the project its
 * sandbox runs in.
 */
export function clearedWorkingProject(
  saved: SavedProject,
): UrlProjectId | undefined {
  return saved.sandboxLevel === "project-write" && saved.sandboxProjectPath
    ? encodeProjectId(saved.sandboxProjectPath)
    : undefined;
}

/**
 * The project to save with a sandbox record. A running process repeating its
 * own record (`keepsSavedProject`) knows only where it was launched, so a
 * project the session has since been moved to stays. An unsandboxed session
 * with a record but no saved project is under its transcript's.
 */
export function sandboxRecordProject(
  saved: SavedProject,
  record: { projectId: UrlProjectId; keepsSavedProject?: true },
): UrlProjectId | undefined {
  return record.keepsSavedProject &&
    (saved.workingProjectId || saved.sandboxLevel === "none")
    ? saved.workingProjectId
    : record.projectId;
}
