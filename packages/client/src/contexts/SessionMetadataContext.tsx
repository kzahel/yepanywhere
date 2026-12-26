import {
  type EffortLevel,
  type ProviderName,
  type ThinkingConfig,
  toUrlProjectId,
} from "@yep-anywhere/shared";
import { type ReactNode, createContext, useContext, useMemo } from "react";
import { getProjectRelativePath, isAbsoluteLikePath } from "../lib/text";

/** A folder and the project id that names files in it. */
export interface SessionFolder {
  projectId: string;
  projectPath: string | null;
}

/**
 * Minimal session metadata for components that need project/session info.
 * Keep this focused - only add fields that are truly needed across the component tree.
 *
 * Every transcript text block and tool row consumes this context, so a new
 * value re-renders the whole visible transcript. Keep fields that change
 * often (such as the session title) out of it, and keep the value's identity
 * stable while its contents are unchanged.
 */
export interface SessionMetadata {
  /**
   * The project the session is listed under, which its own routes name. For a
   * file, use `files` or `sessionFileFolder` instead.
   */
  projectId: string;
  /**
   * The folder the session runs in, which its relative paths are written
   * against: its worktree's, or else the listed project's.
   */
  files: SessionFolder;
  /** The listed project's own folder, when the session runs in a worktree. */
  mainFiles?: SessionFolder;
  sessionId: string;
  provider?: ProviderName;
  model?: string;
  thinking?: ThinkingConfig;
  effort?: EffortLevel;
}

/** The project id that names a session's own files: its worktree's, if any. */
export function sessionFilesProjectId(
  projectId: string,
  worktreePath: string | undefined,
): string {
  return worktreePath ? toUrlProjectId(worktreePath) : projectId;
}

interface SessionMetadataProviderProps
  extends Omit<SessionMetadata, "files" | "mainFiles"> {
  projectPath: string | null;
  /** The linked worktree the session runs in, when it runs in one. */
  worktreePath?: string;
  children: ReactNode;
}

const SessionMetadataContext = createContext<SessionMetadata | null>(null);

export function SessionMetadataProvider({
  projectId,
  projectPath,
  worktreePath,
  sessionId,
  provider,
  model,
  thinking,
  effort,
  children,
}: SessionMetadataProviderProps) {
  // Callers rebuild `thinking` on every render; compare it by value so an
  // unchanged config does not publish a new context value.
  const thinkingKey = thinking === undefined ? "" : JSON.stringify(thinking);
  const value = useMemo<SessionMetadata>(() => {
    const listed = { projectId, projectPath };
    return {
      projectId,
      files: worktreePath
        ? {
            projectId: sessionFilesProjectId(projectId, worktreePath),
            projectPath: worktreePath,
          }
        : listed,
      mainFiles: worktreePath ? listed : undefined,
      sessionId,
      provider,
      model,
      thinking: thinkingKey
        ? (JSON.parse(thinkingKey) as ThinkingConfig)
        : undefined,
      effort,
    };
  }, [
    projectId,
    projectPath,
    worktreePath,
    sessionId,
    provider,
    model,
    thinkingKey,
    effort,
  ]);

  return (
    <SessionMetadataContext.Provider value={value}>
      {children}
    </SessionMetadataContext.Provider>
  );
}

/**
 * Get session metadata. Throws if used outside SessionMetadataProvider.
 */
export function useSessionMetadata(): SessionMetadata {
  const context = useContext(SessionMetadataContext);
  if (!context) {
    throw new Error(
      "useSessionMetadata must be used within SessionMetadataProvider",
    );
  }
  return context;
}

export function useOptionalSessionMetadata(): SessionMetadata | null {
  return useContext(SessionMetadataContext);
}

/**
 * The folder one file a session names belongs to. A session in a worktree may
 * still name the main checkout's file by its absolute path; everything else is
 * the worktree's.
 */
export function sessionFileFolder(
  session: SessionMetadata,
  filePath: string,
): SessionFolder {
  const { files, mainFiles } = session;
  const inMain =
    mainFiles !== undefined &&
    isAbsoluteLikePath(filePath) &&
    getProjectRelativePath(filePath, files.projectPath) === null &&
    getProjectRelativePath(filePath, mainFiles.projectPath) !== null;
  return inMain ? mainFiles : files;
}
