import type { ProviderName, UrlProjectId } from "@yep-anywhere/shared";
import { HTTPException } from "hono/http-exception";
import type { SessionMetadataService } from "../metadata/SessionMetadataService.js";
import { encodeProjectId } from "../projects/paths.js";
import type { ProjectScanner } from "../projects/scanner.js";
import {
  findNativeSessionProjectAcrossProviders,
  findSessionListSummaryAcrossProviders,
  folderTranscripts,
  type ProviderResolutionDeps,
  type ResolvedSessionListSummary,
} from "../sessions/provider-resolution.js";
import {
  hasSavedSessionFolder,
  sessionWorkProjectId,
} from "../supervisor/session-launch-folder.js";
import type { Project } from "../supervisor/types.js";
import {
  providerResolutionDeps,
  type SessionProviderResolutionDeps,
} from "./session-provider-resolution.js";

export interface SessionFolderLookupDeps extends SessionProviderResolutionDeps {
  scanner: Pick<ProjectScanner, "getOrCreateProject">;
  sessionMetadataService?: SessionMetadataService;
}

export interface FoundTranscript {
  project: Project;
  projectId: UrlProjectId;
  resolved: ResolvedSessionListSummary;
}

/** Several folders have a transcript with this id, and none is recorded. */
export const AMBIGUOUS_TRANSCRIPT = "ambiguous";

/**
 * The folder that has the transcript of a session without a stored identity.
 * A `recorded` folder is trusted if the transcript is there. Otherwise it may
 * be in any of `folders`, a project and its git worktrees; when two of them
 * have one of their own under this id, nothing says which is meant.
 */
export async function findTranscriptFolder(options: {
  sessionId: string;
  recorded: UrlProjectId | undefined;
  folders: readonly UrlProjectId[];
  open: (projectId: UrlProjectId) => Promise<Project | null>;
  providerDeps: ProviderResolutionDeps;
  provider: ProviderName | undefined;
}): Promise<FoundTranscript | typeof AMBIGUOUS_TRANSCRIPT | undefined> {
  const { sessionId, recorded, folders, providerDeps, provider } = options;
  const lookIn = async (
    projectId: UrlProjectId,
  ): Promise<FoundTranscript | undefined> => {
    if (providerDeps.signal?.aborted) return undefined;
    const project = await options.open(projectId);
    if (!project || providerDeps.signal?.aborted) return undefined;
    const resolved = await findSessionListSummaryAcrossProviders(
      project,
      sessionId,
      projectId,
      providerDeps,
      provider,
      { kind: "legacy" },
    );
    return resolved ? { project, projectId, resolved } : undefined;
  };
  if (recorded) {
    const found = await lookIn(recorded);
    if (found) return found;
  }
  const several = new Set(folders).size > 1;
  if (several) {
    // Compared before any is opened: a provider may name only its own.
    let first:
      | { projectId: UrlProjectId; transcripts: Set<string> }
      | undefined;
    for (const projectId of new Set(folders)) {
      const project = await options.open(projectId);
      if (providerDeps.signal?.aborted) return undefined;
      const transcripts =
        project &&
        (await folderTranscripts(project, [sessionId], providerDeps)).get(
          sessionId,
        );
      if (!transcripts) continue;
      if (!first) first = { projectId, transcripts };
      else if ([...transcripts].some((file) => !first?.transcripts.has(file)))
        return AMBIGUOUS_TRANSCRIPT;
    }
    const found = first && (await lookIn(first.projectId));
    if (found) return found;
  }
  // No list shows it, as with a subagent's own session. Some stores are
  // searched by id alone, so any folder would find one there; those name the
  // folder it is from.
  const native = several
    ? await findNativeSessionProjectAcrossProviders(
        sessionId,
        providerDeps,
        provider,
      )
    : null;
  const nativeId = native && encodeProjectId(native.projectPath);
  if (nativeId)
    return folders.includes(nativeId) ? lookIn(nativeId) : undefined;
  for (const projectId of new Set(folders)) {
    const found = projectId !== recorded && (await lookIn(projectId));
    if (found) return found;
  }
  return undefined;
}

/**
 * The folder a session without a stored identity is read from: the one a move
 * recorded, if `usePointer`, or any whose sessions are listed with this one's.
 * A stale pointer must not permanently brick viewing, so the caller falls back
 * to the project itself.
 */
export async function findSessionFolder(
  deps: SessionFolderLookupDeps,
  sessionId: string,
  project: Project,
  usePointer: boolean,
): Promise<FoundTranscript | typeof AMBIGUOUS_TRANSCRIPT | undefined> {
  const metadata = deps.sessionMetadataService;
  const pointer = usePointer
    ? metadata?.getMetadata(sessionId)?.transcriptProjectId
    : undefined;
  const others = metadata?.worktreeLinks?.foldersBeside(project.id) ?? [];
  return findTranscriptFolder({
    sessionId,
    recorded: pointer === project.id ? undefined : pointer,
    folders: others.length ? [project.id, ...others.map(encodeProjectId)] : [],
    open: async (projectId) =>
      projectId === project.id
        ? project
        : // Its transcript may be all that is left of a worktree.
          deps.scanner.getOrCreateProject(projectId, undefined, {
            savedSession: true,
          }),
    providerDeps: providerResolutionDeps(deps),
    provider: metadata?.getProvider(sessionId) as ProviderName | undefined,
  });
}

/**
 * The project whose folder an action on this session works in, as
 * {@link sessionWorkProjectId} but also for a session no list has read yet:
 * its folder is not saved, so its transcript is looked for. Throws a 404 when
 * more than one folder has it, as reading that session answers.
 */
export async function findSessionWorkProjectId(
  deps: SessionFolderLookupDeps,
  sessionId: string,
  requestedProjectId: UrlProjectId,
): Promise<UrlProjectId> {
  const metadata = deps.sessionMetadataService;
  if (
    !metadata?.worktreeLinks?.foldersBeside(requestedProjectId).length ||
    hasSavedSessionFolder(metadata, sessionId) ||
    metadata.getMetadata(sessionId)?.workingProjectId
  )
    return sessionWorkProjectId(metadata, sessionId, requestedProjectId);
  const project = await deps.scanner.getOrCreateProject(requestedProjectId);
  const found =
    project && (await findSessionFolder(deps, sessionId, project, false));
  if (found === AMBIGUOUS_TRANSCRIPT)
    throw new HTTPException(404, {
      message: "Session not found",
      res: Response.json({ error: "Session not found" }, { status: 404 }),
    });
  return found?.projectId ?? requestedProjectId;
}
