import type { ProjectCardGroup } from "../services/project-card-counts.js";
import { LateProjectFacts } from "../services/LateProjectFacts.js";
import { projectQueueCounts } from "./project-queue-counts.js";
import type { ProviderChildRelationshipService } from "../sessions/ProviderChildRelationshipService.js";
import { mergeCreationProjectCards } from "./creation-session-collections.js";
import { mergeCreationSessionSummaries } from "../sessions/session-creation-view.js";
import { join } from "node:path";
import {
  isUrlProjectId,
  normalizeProjectCaption,
  normalizeProjectName,
  toUrlProjectId,
  type ProjectCaption,
  type UrlProjectId,
} from "@yep-anywhere/shared";
import { type Context, Hono } from "hono";
import type { SessionIndexService } from "../indexes/index.js";
import type {
  ProjectMetadataService,
  SessionMetadataService,
} from "../metadata/index.js";
import type { NotificationService } from "../notifications/index.js";
import { nonHumanUserTurnField } from "../metadata/SessionMetadataService.js";
import { warmGitAuthorPalette } from "../git/authorPalette.js";
import {
  type AddProjectRequest,
  normalizeAddedProjectPath,
  parseAddProjectRequest,
} from "./project-add-request.js";
import {
  decideProjectCreation,
  type ProjectCreationOwner,
  ensureProjectDirectory,
  isContainedOnDisk,
  probeProjectFolder,
} from "./project-creation.js";
import type { LimitedUsersService } from "../auth/LimitedUsersService.js";
import { principalFor } from "../auth/limitedLaunchPolicy.js";
import { limitedProjectPolicy } from "../auth/limitedProjectPolicy.js";
import { launchProject } from "../projects/launch-project.js";
import type { CodexSessionScanner } from "../projects/codex-scanner.js";
import { claudeCwdProjectDirectory } from "../projects/claude-project-directory.js";
import {
  CLAUDE_PROJECTS_DIR,
  decodeProjectId,
  encodeProjectId,
  getProjectIdentityKey,
  getProjectName,
  isAbsolutePath,
  isDetachedProjectPath,
  isPathGone,
} from "../projects/paths.js";
import { getDerivedProjectCaption } from "../projects/projectCaption.js";
import type { ProjectScanner } from "../projects/scanner.js";
import type { ProjectAppStore } from "../projects/ProjectAppStore.js";
import type { ProjectStoragePolicy } from "../projects/projectStoragePolicy.js";
import type { CodexSessionReader } from "../sessions/codex-reader.js";
import { attachProviderChildSessions } from "../sessions/provider-child-sessions.js";
import { withRowChildStatuses } from "../sessions/provider-child-status.js";
import { listSessionsAcrossProviders } from "../sessions/provider-resolution.js";
import { providerResolutionDeps } from "./session-provider-resolution.js";
import type { GrokSessionReader } from "../sessions/grok-reader.js";
import type { PiSessionReader } from "../sessions/pi-reader.js";
import type { ISessionReader } from "../sessions/types.js";
import type { ProjectQueueService } from "../services/ProjectQueueService.js";
import type { EventBus } from "../watcher/index.js";
import {
  applyRecapOverlayToSummary,
  getEffectiveProviderUpdatedAt,
} from "../sessions/recap-overlays.js";
import {
  sessionOwnershipFromProcess,
  sessionRowRuntimeOverlay,
} from "../sessions/session-runtime-overlay.js";
import type { ExternalSessionTracker } from "../supervisor/ExternalSessionTracker.js";
import type { Process } from "../supervisor/Process.js";
import type { Supervisor } from "../supervisor/Supervisor.js";
import type { Project, SessionSummary } from "../supervisor/types.js";
import { buildProviderProjectCatalog } from "./provider-catalog.js";
import { getActiveSessionIndexOptions } from "./session-list-options.js";
import { sessionListTiming } from "./session-list-timing.js";
import { levelFor } from "../auth/limitedUserPolicy.js";
import {
  filedProjectId,
  listedProjectId,
  sessionWorktreePath,
} from "../metadata/session-working-project.js";
import type { WorktreeFoldPolicy } from "../projects/project-worktree-links.js";
import {
  addedWorktreeOwner,
  fileAddedWorktree,
} from "./project-worktree-owner.js";

export interface ProjectsDeps {
  providerChildRelationships?: ProviderChildRelationshipService;
  signal?: AbortSignal;
  readProjectCardGroups?: (
    projectId?: string,
  ) => Promise<Map<string, ProjectCardGroup>>;
  scanner: ProjectScanner;
  readerFactory: (project: Project) => ISessionReader;
  supervisor?: Supervisor;
  externalTracker?: ExternalSessionTracker;
  notificationService?: NotificationService;
  sessionMetadataService?: SessionMetadataService;
  /** ProjectMetadataService for persisting added projects */
  projectMetadataService?: ProjectMetadataService;
  projectAppStore?: ProjectAppStore;
  /** Grants a limited user the project they just created. */
  limitedUsersService?: Pick<
    LimitedUsersService,
    "grantNewSessionProject" | "list"
  >;
  /** Whether a worktree's sessions may be listed under its owning project. */
  mayFoldWorktree?: WorktreeFoldPolicy;
  eventBus?: EventBus;
  projectQueueService?: Pick<ProjectQueueService, "listAll" | "listProject">;
  sessionIndexService?: SessionIndexService;
  /** Codex scanner for checking if a project has Codex sessions */
  codexScanner?: CodexSessionScanner;
  /** Codex sessions directory (defaults to ~/.codex/sessions) */
  codexSessionsDir?: string;
  /** Optional shared Codex reader factory for cross-provider session lookups */
  codexReaderFactory?: (projectPath: string) => CodexSessionReader;
  /** Grok sessions directory (defaults to ~/.grok/sessions) */
  grokSessionsDir?: string;
  grokReaderFactory?: (projectPath: string) => GrokSessionReader;
  /** pi sessions directory (defaults to ~/.pi/agent/sessions) */
  piSessionsDir?: string;
  piReaderFactory?: (projectPath: string) => PiSessionReader;
  /** Sessions older than this many days are hidden from default scans. 0 disables. */
  sessionAutoArchiveDays?: number;
  storagePolicy?: ProjectStoragePolicy;
}

interface ProjectActivityCounts {
  activeOwnedCount: number;
  activeExternalCount: number;
  projectQueueBlockingCount: number;
}

/**
 * Whether the acting principal may change how a project is named, captioned,
 * code-named or listed. Those are one value every principal sees, so a
 * limited user changes them only on a project they own; a grant to start
 * sessions somewhere is not a say in how it is presented to everyone else.
 * topics/limited-users.md § Delivery v1 — Authorization.
 */
function mayEditSharedProjectMetadata(c: Context, project: Project): boolean {
  const principal = principalFor(c);
  return (
    principal.kind !== "limited" || project.ownerUsername === principal.username
  );
}

const CLAIMED_PROJECT_ERROR =
  "This directory is already a project; ask the superuser for access";

const NOT_PROJECT_OWNER_ERROR =
  "Only the project's owner or the superuser may change this project";

function emptyProjectActivityCounts(): ProjectActivityCounts {
  return {
    activeOwnedCount: 0,
    activeExternalCount: 0,
    projectQueueBlockingCount: 0,
  };
}

function getMutableProjectActivityCounts(
  counts: Map<string, ProjectActivityCounts>,
  projectId: string,
): ProjectActivityCounts {
  const existing = counts.get(projectId);
  if (existing) return existing;
  const created = emptyProjectActivityCounts();
  counts.set(projectId, created);
  return created;
}

function processBlocksProjectQueue(process: Process): boolean {
  const stateType = process.state.type;
  return (
    stateType === "in-turn" ||
    stateType === "waiting-input" ||
    process.isRetainingProviderWork() ||
    process.queueDepth > 0 ||
    process.getDeferredQueueSummary().length > 0 ||
    process.getPendingInputRequest() !== null ||
    process.getLivenessSnapshot().derivedStatus !== "verified-idle"
  );
}

function projectIdsShareIdentity(left: string, right: string): boolean {
  if (left === right) return true;
  try {
    return (
      getProjectIdentityKey(decodeProjectId(left as UrlProjectId)) ===
      getProjectIdentityKey(decodeProjectId(right as UrlProjectId))
    );
  } catch {
    return false;
  }
}

function addProjectActivityCounts(
  left: ProjectActivityCounts,
  right: ProjectActivityCounts,
): ProjectActivityCounts {
  return {
    activeOwnedCount: left.activeOwnedCount + right.activeOwnedCount,
    activeExternalCount: left.activeExternalCount + right.activeExternalCount,
    projectQueueBlockingCount:
      left.projectQueueBlockingCount + right.projectQueueBlockingCount,
  };
}

function getActivityCountsForProject(
  counts: Map<string, ProjectActivityCounts>,
  projectId: string,
): ProjectActivityCounts {
  let total = emptyProjectActivityCounts();
  for (const [candidateProjectId, candidateCounts] of counts.entries()) {
    if (projectIdsShareIdentity(candidateProjectId, projectId)) {
      total = addProjectActivityCounts(total, candidateCounts);
    }
  }
  return total;
}

/**
 * Get activity counts for all projects.
 * All counts are keyed by UrlProjectId (base64url format).
 */
async function getProjectActivityCounts(
  supervisor: Supervisor | undefined,
  externalTracker: ExternalSessionTracker | undefined,
  retained = false,
): Promise<Map<string, ProjectActivityCounts>> {
  const counts = new Map<string, ProjectActivityCounts>();

  // Count owned sessions from Supervisor (uses base64url projectId)
  if (supervisor) {
    for (const process of supervisor.getAllProcesses()) {
      const existing = getMutableProjectActivityCounts(
        counts,
        process.projectId,
      );
      existing.activeOwnedCount++;
      if (processBlocksProjectQueue(process)) {
        existing.projectQueueBlockingCount++;
      }
    }

    for (const request of supervisor.getQueueInfo()) {
      const existing = getMutableProjectActivityCounts(
        counts,
        request.projectId,
      );
      existing.projectQueueBlockingCount++;
    }
  }

  // Count external sessions - convert to UrlProjectId for consistent keys
  if (externalTracker) {
    for (const sessionId of externalTracker.getExternalSessions()) {
      const info = await externalTracker.getExternalSessionInfoWithUrlId(
        sessionId,
        { retained },
      );
      if (info) {
        const existing = getMutableProjectActivityCounts(
          counts,
          info.projectId,
        );
        existing.activeExternalCount++;
        existing.projectQueueBlockingCount++;
      }
    }
  }

  return counts;
}

/** How long the retained list waits for a fact before showing the last one. */
const RETAINED_FACT_GRACE_MS = 100;

export function createProjectsRoutes(deps: ProjectsDeps): Hono {
  const routes = new Hono();

  async function codeNamesForProjects(
    projects: readonly Project[],
  ): Promise<Map<string, string>> {
    if (!deps.projectMetadataService) return new Map();
    const update =
      await deps.projectMetadataService.ensureProjectCodeNames(projects);
    publishCodeNameChanges(update.changedProjectIds);
    return new Map(
      update.assignments.map((assignment) => [
        assignment.projectId,
        assignment.codeName,
      ]),
    );
  }

  function publishCodeNameChanges(projectIds: readonly string[]): void {
    if (projectIds.length === 0) return;
    deps.eventBus?.emit({
      type: "project-code-names-changed",
      projectIds: [...projectIds],
      timestamp: new Date().toISOString(),
    });
  }

  /**
   * A project was added, removed, or renamed. Besides refreshing project
   * lists, this bumps the global session collection: the All Sessions
   * project filter is served from a generation-gated cache that otherwise
   * keeps offering removed projects and never learns of new ones.
   */
  function publishProjectsChanged(projectIds: readonly string[]): void {
    deps.eventBus?.emit({
      type: "projects-changed",
      projectIds: [...projectIds],
      timestamp: new Date().toISOString(),
    });
  }

  /** Known projects plus the target. The registry also reserves every saved
   * assignment, so later discovery can allocate around this edit. */
  async function codeNameScope(project: Project): Promise<Project[]> {
    const { projects } = await deps.scanner.readRetainedProjects();
    const visibleProjects = projects.filter(
      (candidate) => !isDetachedProjectPath(candidate.path),
    );
    if (!visibleProjects.some((candidate) => candidate.id === project.id)) {
      visibleProjects.push(project);
    }
    return visibleProjects;
  }

  const listed = (projectId: UrlProjectId) =>
    listedProjectId(deps.sessionMetadataService, projectId);

  /**
   * The project a request reads. A worktree's id answers with the project its
   * sessions are listed under, unless this limited user cannot reach that one.
   */
  async function requestedProject(
    c: Context,
    projectId: UrlProjectId,
  ): Promise<Project | null> {
    const principal = principalFor(c);
    const listedId = listed(projectId);
    const reachable =
      principal.kind !== "limited" ||
      levelFor(principal.grants, listedId) !== "none";
    return deps.scanner.getOrCreateProject(reachable ? listedId : projectId);
  }

  /**
   * The project a change names, which must be listed already: an arbitrary
   * folder must not gain metadata, or become a project, through one. A
   * worktree's id names the project it is listed under, as in a read.
   */
  function changedProject(projectId: UrlProjectId): Promise<Project | null> {
    return deps.scanner.getProject(listed(projectId));
  }

  /** The project's own folder, then each worktree folder filed under it. */
  async function sessionFolders(project: Project): Promise<Project[]> {
    const worktrees =
      deps.sessionMetadataService?.worktreeLinks?.worktreesOf(project.id) ?? [];
    const members = await Promise.all(
      worktrees.map((path) =>
        // A deleted worktree's transcripts are still there to list.
        deps.scanner.getOrCreateProject(encodeProjectId(path), undefined, {
          savedSession: true,
        }),
      ),
    );
    return [project, ...members.filter((member) => member !== null)];
  }

  /** Whether the path is someone else's or nobody's project, or a hidden one. */
  function claimedByOther(
    path: string,
    record: { ownerUsername?: string } | null | undefined,
    owner: { username: string },
  ): boolean {
    return (
      deps.projectMetadataService?.isHiddenProjectPath(path) === true ||
      (record != null && record.ownerUsername !== owner.username)
    );
  }

  /** Persist an added project, with its chosen names, for future listings. */
  async function registerAddedProject(
    metadata: ProjectMetadataService,
    {
      project,
      projectId,
      projectPath,
      enteredPath,
      ownerUsername,
      request,
    }: {
      project: Project;
      projectId: UrlProjectId;
      projectPath: string;
      enteredPath: string;
      ownerUsername: string | undefined;
      request: AddProjectRequest;
    },
  ): Promise<Project> {
    const enteredOtherSpelling =
      getProjectIdentityKey(enteredPath) !== getProjectIdentityKey(projectPath);
    await metadata.addProject(
      projectId,
      projectPath,
      ownerUsername,
      enteredOtherSpelling ? { displayPath: enteredPath } : undefined,
    );
    // A name equal to the path's own is no override at all.
    if (request.name !== null && request.name !== getProjectName(projectPath)) {
      await metadata.setProjectNameOverride(project.id, request.name);
    }
    deps.scanner.invalidateCache();
    // Re-read so the response, and the code-name allocation below, see
    // the chosen name.
    const registered =
      (await deps.scanner.getOrCreateProject(projectId)) ?? project;
    if (request.codeName !== null) {
      const update = await metadata.setProjectCodeName(
        registered.id,
        request.codeName,
        await codeNameScope(registered),
      );
      publishCodeNameChanges(update.changedProjectIds);
    }
    return registered;
  }

  type AddedProject =
    | { project: Project }
    | { error: string; status: 403 | 404 };

  const claimedProject: AddedProject = {
    error: CLAIMED_PROJECT_ERROR,
    status: 403,
  };
  const notADirectory: AddedProject = {
    error: "Path does not exist or is not a directory",
    status: 404,
  };

  /** Add a folder as a project of its own. */
  async function addFolder(
    {
      projectPath,
      projectId,
    }: { projectPath: string; projectId: UrlProjectId },
    enteredPath: string,
    owner: ProjectCreationOwner | undefined,
    request: AddProjectRequest,
  ): Promise<AddedProject> {
    const project = await deps.scanner.getOrCreateProject(projectId);
    if (!project) return notADirectory;
    const metadata = deps.projectMetadataService;
    if (!metadata) return { project };
    // Another request may have registered or hidden it during directory
    // preparation. Recheck immediately before addProject mutates metadata.
    const registered = metadata.getMetadata(projectId);
    if (owner && claimedByOther(projectPath, registered, owner))
      return claimedProject;
    return {
      project: await registerAddedProject(metadata, {
        project,
        projectId,
        projectPath,
        enteredPath,
        ownerUsername: owner?.username,
        request,
      }),
    };
  }

  /**
   * Add the project a linked worktree belongs to, and file the worktree under
   * it. Null when the folder is to be added as itself.
   */
  async function addWorktree(
    worktreePath: string,
    owner: ProjectCreationOwner | undefined,
    request: AddProjectRequest,
  ): Promise<AddedProject | null> {
    const links = deps.sessionMetadataService?.worktreeLinks;
    const metadata = deps.projectMetadataService;
    const mayFold = deps.mayFoldWorktree;
    if (!links || !mayFold) return null;
    const ownerPath = await addedWorktreeOwner(worktreePath, {
      owner,
      scanner: deps.scanner,
      mayFold,
      claimedByOther: async (path) => {
        const id = encodeProjectId(path);
        const record =
          metadata?.getMetadata(id) ?? (await deps.scanner.getProject(id));
        return owner !== undefined && claimedByOther(path, record, owner);
      },
    });
    if (!ownerPath) return null;
    // The main checkout may be filed under another project itself. A limited
    // user has been checked against that checkout only, so gets no other.
    const projectPath =
      (!owner && links.linkOf(ownerPath)?.ownerPath) || ownerPath;
    const projectId = encodeProjectId(projectPath);
    // Names typed for a worktree do not rename a project already listed.
    const names = (await deps.scanner.getProject(projectId))
      ? { ...request, name: null, codeName: null }
      : request.name === getProjectName(worktreePath)
        ? { ...request, name: null }
        : request;
    const project = await deps.scanner.getOrCreateProject(projectId);
    if (!project) return notADirectory;
    const filed = await fileAddedWorktree({
      links,
      metadata,
      worktreePath,
      ownerPath,
      projectPath,
      mayFold,
      claimedByOther: () =>
        owner !== undefined &&
        claimedByOther(projectPath, metadata?.getMetadata(projectId), owner),
      register: async () =>
        metadata
          ? registerAddedProject(metadata, {
              project,
              projectId,
              projectPath,
              enteredPath: projectPath,
              ownerUsername: owner?.username,
              request: names,
            })
          : project,
    });
    if (filed.kind === "separate") return null;
    if (filed.kind === "refused") return claimedProject;
    return {
      project:
        filed.registered ??
        (await deps.scanner.getOrCreateProject(projectId)) ??
        project,
    };
  }

  /** User override first, else the cached README/manifest derivation. */
  async function captionForProject(
    project: Project,
  ): Promise<ProjectCaption | undefined> {
    const override = deps.projectMetadataService?.getProjectCaptionOverride(
      project.id,
    );
    if (override) return { text: override, source: "override" };
    return getDerivedProjectCaption(project.path);
  }

  async function captionsForProjects(
    projects: readonly Project[],
    derive: (project: Project) => Promise<ProjectCaption | undefined> = (
      project,
    ) => captionForProject(project),
  ): Promise<Map<string, ProjectCaption>> {
    const captions = new Map<string, ProjectCaption>();
    await Promise.all(
      projects.map(async (project) => {
        const caption = await derive(project);
        if (caption) captions.set(project.id, caption);
      }),
    );
    return captions;
  }

  // The retained list is the page's first paint. Captions read files in every
  // project, some on slow mounts, and card groups wait their turn behind the
  // session lists, so it shows what is known and announces the rest.
  const publishLateFacts = (projectIds: string[]) =>
    deps.eventBus?.emit({
      type: "projects-changed",
      collectionRefresh: true,
      projectIds,
      timestamp: new Date().toISOString(),
    });
  const lateCaptions = new LateProjectFacts<ProjectCaption>(publishLateFacts);
  const lateCardGroups = new LateProjectFacts<ProjectCardGroup>(
    publishLateFacts,
  );
  const readCardGroups = async () =>
    (await deps.readProjectCardGroups?.()) ??
    new Map<string, ProjectCardGroup>();

  async function retainedCaptions(
    projects: readonly Project[],
  ): Promise<Map<string, ProjectCaption>> {
    const captions = await lateCaptions.read(
      () =>
        captionsForProjects(projects, (project) =>
          getDerivedProjectCaption(project.path),
        ),
      RETAINED_FACT_GRACE_MS,
    );
    for (const { id } of projects) {
      const text = deps.projectMetadataService?.getProjectCaptionOverride(id);
      if (text) captions.set(id, { text, source: "override" });
    }
    return captions;
  }

  /**
   * Get owned sessions for a project that might not be in the file list yet.
   * New sessions may not have user/assistant messages written to disk yet.
   */
  function getOwnedSessionsForProject(
    projectId: string,
  ): Map<string, SessionSummary> {
    const ownedSessions = new Map<string, SessionSummary>();
    if (!deps.supervisor) return ownedSessions;

    for (const process of deps.supervisor.getAllProcesses()) {
      if (projectIdsShareIdentity(process.projectId, projectId)) {
        const now = new Date().toISOString();
        ownedSessions.set(process.sessionId, {
          id: process.sessionId,
          // Its launch folder, when that is a worktree filed under this project.
          projectId:
            process.launchProjectId !== undefined &&
            listed(process.launchProjectId) !== process.launchProjectId
              ? process.launchProjectId
              : (projectId as UrlProjectId),
          title: null, // Title will be populated once file has content
          fullTitle: null,
          createdAt: process.startedAt.toISOString(),
          updatedAt: now,
          messageCount: 0,
          ownership: sessionOwnershipFromProcess(process),
          provider: process.provider,
        });
      }
    }

    return ownedSessions;
  }

  /**
   * Add missing owned sessions to the session list.
   * Newly created sessions may not have user/assistant messages written yet,
   * but we should still show them in the list if we own the process.
   */
  function addMissingOwnedSessions(
    sessions: SessionSummary[],
    projectId: string,
  ): SessionSummary[] {
    const ownedSessions = getOwnedSessionsForProject(projectId);
    if (ownedSessions.size === 0) return sessions;

    // Check which owned sessions are already in the list
    const existingIds = new Set(sessions.map((s) => s.id));

    // Add missing owned sessions at the beginning (they're new)
    const missingSessions: SessionSummary[] = [];
    for (const [sessionId, summary] of ownedSessions) {
      if (!existingIds.has(sessionId)) {
        missingSessions.push(summary);
      }
    }

    return [...missingSessions, ...sessions];
  }

  // Helper to enrich sessions with real status, notification state, and metadata
  function enrichSessions(sessions: SessionSummary[]): SessionSummary[] {
    return sessions.map((session) => {
      const process = deps.supervisor?.getProcessForSession(session.id);

      // Get session metadata (custom title, archived, starred)
      const metadata = deps.sessionMetadataService?.getMetadata(session.id);
      const providerUpdatedAt = getEffectiveProviderUpdatedAt(
        session.updatedAt,
        process,
      );
      const overlaidSession = deps.sessionMetadataService
        ? applyRecapOverlayToSummary(
            session,
            deps.sessionMetadataService.getRecapMessages(session.id),
          )
        : session;

      const lastSeenEntry = deps.notificationService?.getLastSeen(session.id);
      const lastSeenAt = lastSeenEntry?.timestamp;
      const { ownership, pendingInputType, activity, hasUnread } =
        sessionRowRuntimeOverlay(process, {
          sessionId: session.id,
          providerUpdatedAt,
          notificationService: deps.notificationService,
          externalTracker: deps.externalTracker,
          fallbackOwnership: session.ownership,
        });

      const customTitle = metadata?.customTitle;
      const isArchived = metadata?.isArchived;
      const isStarred = metadata?.isStarred;
      const parentSessionId =
        metadata?.parentSessionId ?? overlaidSession.parentSessionId;
      const parentSessionKind =
        metadata?.parentSessionKind ?? overlaidSession.parentSessionKind;
      const forkedFromSessionId =
        metadata?.forkedFromSessionId ?? overlaidSession.forkedFromSessionId;
      const worktreePath = sessionWorktreePath(
        deps.sessionMetadataService,
        metadata,
        overlaidSession.projectId,
      );

      return {
        ...overlaidSession,
        nonHumanUserTurn: nonHumanUserTurnField(
          deps.sessionMetadataService,
          session.id,
        ),
        updatedAt: getEffectiveProviderUpdatedAt(
          overlaidSession.updatedAt,
          process,
        ),
        projectId: filedProjectId(
          deps.sessionMetadataService,
          metadata,
          overlaidSession.projectId,
        ),
        ...(worktreePath && { worktreePath }),
        ownership,
        pendingInputType,
        activity,
        lastSeenAt,
        hasUnread,
        customTitle,
        isArchived,
        isStarred,
        parentSessionId,
        parentSessionKind,
        forkedFromSessionId,
        creationProvenance: metadata?.creationProvenance,
        labels: metadata?.labels,
        inboxVisibility: metadata?.inboxVisibility,
      };
    });
  }

  /**
   * Leave out projects whose temporary folder was deleted, unless a session
   * is still running there, and drop records that no longer name anything.
   */
  async function withoutVanishedTemporaryProjects(
    projects: Project[],
    activityCounts: Awaited<ReturnType<typeof getProjectActivityCounts>>,
  ): Promise<Project[]> {
    const metadata = deps.projectMetadataService;
    if (!metadata) return projects;
    const changed = await metadata.refreshVanishedTemporaryProjects(
      projects.flatMap((project) => {
        const counts = getActivityCountsForProject(activityCounts, project.id);
        return counts.activeOwnedCount + counts.activeExternalCount
          ? []
          : [project.path];
      }),
    );
    if (changed.length > 0) {
      deps.scanner.invalidateCache();
      publishProjectsChanged(changed);
    }
    pruneVanishedRecords(metadata, projects);
    return projects.filter((project) => {
      if (metadata.isHiddenProjectPath(project.path)) return false;
      const counts = getActivityCountsForProject(activityCounts, project.id);
      if (
        counts.activeOwnedCount + counts.activeExternalCount === 0 &&
        metadata.isUnaddedTemporaryProjectPath?.(project.path)
      )
        return false;
      return true;
    });
  }

  /** One at a time and at most once a minute, after the list has its answer. */
  let nextRecordPrune = 0;
  function pruneVanishedRecords(
    metadata: ProjectMetadataService,
    listed: readonly Project[],
  ): void {
    const catalog = deps.scanner.catalogProjects?.peek();
    if (!catalog?.complete || Date.now() < nextRecordPrune) return;
    nextRecordPrune = Number.POSITIVE_INFINITY;
    const withSessions = new Set(
      [...listed, ...catalog.projects].map(({ path }) =>
        getProjectIdentityKey(path),
      ),
    );
    void metadata
      .pruneVanishedProjects(
        async (path) =>
          withSessions.has(getProjectIdentityKey(path)) ||
          !(await isPathGone(
            join(CLAUDE_PROJECTS_DIR, claudeCwdProjectDirectory(path)),
          )),
      )
      .catch((error: unknown) => {
        console.warn("[Projects] Could not drop vanished records:", error);
      })
      .finally(() => {
        nextRecordPrune = Date.now() + 60_000;
      });
  }

  // GET /api/projects - List all projects
  // Per route: `use("*")` here would also time every other router the app
  // mounts under `/api/projects`, session detail and streams among them.
  const listTiming = sessionListTiming("projects");
  routes.get("/", listTiming, async (c) => {
    const retained =
      c.req.query("summaryMode") === "retained"
        ? await deps.scanner.readRetainedProjects()
        : undefined;
    const listedProjects = (
      retained?.projects ?? (await deps.scanner.listProjects())
    ).filter((project) => !isDetachedProjectPath(project.path));
    const activityCounts = await getProjectActivityCounts(
      deps.supervisor,
      deps.externalTracker,
      retained !== undefined,
    );
    const rawProjects = await withoutVanishedTemporaryProjects(
      listedProjects,
      activityCounts,
    );
    const codeNameByProjectId = await codeNamesForProjects(rawProjects);
    const [captionByProjectId, cardGroups] = await Promise.all(
      retained
        ? [
            retainedCaptions(rawProjects),
            lateCardGroups.read(readCardGroups, RETAINED_FACT_GRACE_MS),
          ]
        : [captionsForProjects(rawProjects), readCardGroups()],
    );

    const queueCount = projectQueueCounts(
      deps.projectQueueService?.listAll() ?? [],
    );
    // Enrich projects with active counts (all keyed by UrlProjectId now)
    const nativeProjects = rawProjects.map((project) => {
      const counts = getActivityCountsForProject(activityCounts, project.id);
      return {
        ...project,
        codeName: codeNameByProjectId.get(project.id),
        caption: captionByProjectId.get(project.id),
        activeOwnedCount: counts.activeOwnedCount,
        activeExternalCount: counts.activeExternalCount,
        projectQueueBlockingCount: counts.projectQueueBlockingCount,
        projectQueueCount: queueCount(project.id),
      };
    });

    const projects = mergeCreationProjectCards(nativeProjects, cardGroups, {
      projectMetadata: deps.projectMetadataService,
      runtimeCounts: (projectId) =>
        getActivityCountsForProject(activityCounts, projectId),
    });

    // Sort by lastActivity descending (most recent first), nulls last
    projects.sort((a, b) => {
      if (!a.lastActivity && !b.lastActivity) return 0;
      if (!a.lastActivity) return 1;
      if (!b.lastActivity) return -1;
      return (
        new Date(b.lastActivity).getTime() - new Date(a.lastActivity).getTime()
      );
    });

    if (retained) {
      const { projects: _projects, refreshError, ...catalog } = retained;
      return c.json({
        projects,
        catalog: {
          ...catalog,
          ...(principalFor(c).kind === "limited" ? {} : { refreshError }),
        },
      });
    }
    return c.json({ projects });
  });

  // GET /api/projects/folder-state?path= - What adding this path would find.
  // Registered before /:projectId, which would otherwise claim the segment.
  // Answers only where this principal may add a project.
  routes.get("/folder-state", async (c) => {
    const typed = c.req.query("path");
    if (!typed?.trim()) return c.json({ error: "path is required" }, 400);
    const normalizedPath = normalizeAddedProjectPath(typed);
    if (!isAbsolutePath(normalizedPath)) {
      return c.json({ error: "Path must be absolute" }, 400);
    }
    const creation = await decideProjectCreation(c, normalizedPath);
    if (creation.kind === "denied") {
      return c.json({ error: creation.error }, 403);
    }
    return c.json({
      path: normalizedPath,
      state: await probeProjectFolder(normalizedPath),
    });
  });

  // GET /api/projects/:projectId - Get project info
  routes.get("/:projectId", listTiming, async (c) => {
    const projectId = c.req.param("projectId");

    // Validate projectId format at API boundary
    if (!isUrlProjectId(projectId)) {
      return c.json({ error: "Invalid project ID format" }, 400);
    }

    // Also answers for new projects without sessions yet
    const project = await requestedProject(c, projectId);
    if (!project) {
      return c.json({ error: "Project not found" }, 404);
    }
    void warmGitAuthorPalette(project.path, deps.storagePolicy);

    const activityCounts = await getProjectActivityCounts(
      deps.supervisor,
      deps.externalTracker,
    );
    const counts = getActivityCountsForProject(activityCounts, project.id);
    const codeNameByProjectId = await codeNamesForProjects([project]);
    const projectQueueCount = deps.projectQueueService
      ? projectQueueCounts(deps.projectQueueService.listAll())(project.id)
      : 0;

    const cards = mergeCreationProjectCards(
      [
        {
          ...project,
          codeName: codeNameByProjectId.get(project.id),
          caption: await captionForProject(project),
          activeOwnedCount: counts.activeOwnedCount,
          activeExternalCount: counts.activeExternalCount,
          projectQueueBlockingCount: counts.projectQueueBlockingCount,
          projectQueueCount,
        },
      ],
      (await deps.readProjectCardGroups?.(project.id)) ?? new Map(),
      {
        projectMetadata: deps.projectMetadataService,
        runtimeCounts: (id) => getActivityCountsForProject(activityCounts, id),
      },
    );
    return c.json({ project: cards[0] });
  });

  // POST /api/projects - Add a project by path
  // Validates the path exists on disk and returns project info
  routes.post("/", async (c) => {
    let body: Parameters<typeof parseAddProjectRequest>[0];
    try {
      body = await c.req.json();
    } catch {
      return c.json({ error: "Invalid JSON body" }, 400);
    }
    const request = parseAddProjectRequest(body);
    if ("error" in request) return c.json({ error: request.error }, 400);

    const normalizedPath = normalizeAddedProjectPath(request.path);

    // Validate path is absolute
    if (!isAbsolutePath(normalizedPath)) {
      return c.json({ error: "Path must be absolute" }, 400);
    }

    // A limited user may only add projects under their configured directory;
    // the superuser may add anything (topics/limited-users.md § Delivery v1).
    const creation = await decideProjectCreation(c, normalizedPath);
    if (creation.kind === "denied") {
      return c.json({ error: creation.error }, 403);
    }
    const owner = creation.owner;
    if (owner && !deps.limitedUsersService) {
      throw new Error(
        "Adding a limited user's project needs the limited users service",
      );
    }
    // A limited user adds a directory; re-adding must not claim a project
    // that is already here under another owner or none, nor show one the
    // superuser hid. Their own project may be added again.
    if (owner) {
      const projectId = toUrlProjectId(normalizedPath);
      // Discovery can still be refreshing or retain an older empty snapshot.
      // Registered ownership is authoritative even before discovery catches up.
      const existing = await deps.scanner.getProject(projectId);
      const registered = deps.projectMetadataService?.getMetadata(projectId);
      if (claimedByOther(normalizedPath, registered ?? existing, owner)) {
        return c.json({ error: CLAIMED_PROJECT_ERROR }, 403);
      }
    }

    // `create` is the client's confirmed answer to "this does not exist yet".
    // Without it a missing directory is refused exactly as it always was, so
    // no caller creates a directory by accident.
    const directory = await ensureProjectDirectory(normalizedPath, {
      create: request.create,
      projectRoot: owner?.projectRoot,
      initializeGit: request.initializeGit,
    });
    if (directory.kind === "error") {
      return c.json({ error: directory.error }, directory.status);
    }
    // Checked again now the directory exists: a link swapped in under the
    // root since the first check must not become a registered project.
    if (
      owner &&
      !(await isContainedOnDisk(owner.projectRoot, normalizedPath))
    ) {
      return c.json(
        {
          error: `This user may only create projects under ${owner.projectRoot}`,
        },
        403,
      );
    }

    // A link is a way to reach a folder, not a project, so the folder it
    // names is what gets registered (topics/project-paths.md). A limited
    // user's project keeps the path their access names.
    const added = owner
      ? {
          projectPath: normalizedPath,
          projectId: toUrlProjectId(normalizedPath),
        }
      : await launchProject(
          normalizedPath,
          undefined,
          limitedProjectPolicy(
            deps.limitedUsersService,
            deps.projectMetadataService,
          ),
        );
    const filed = await addWorktree(added.projectPath, owner, request);
    const result =
      filed ?? (await addFolder(added, normalizedPath, owner, request));
    if ("error" in result)
      return c.json({ error: result.error }, result.status);
    const { project } = result;
    void warmGitAuthorPalette(project.path, deps.storagePolicy);

    // Owning a project is what makes it theirs to use; without the grant it
    // would vanish from their own project list the moment it was made.
    if (owner) {
      await deps.limitedUsersService?.grantNewSessionProject(
        owner.username,
        project.id,
      );
    }
    publishProjectsChanged(
      filed ? [project.id, encodeProjectId(added.projectPath)] : [project.id],
    );

    const codeNameByProjectId = await codeNamesForProjects([project]);
    return c.json({
      project: {
        ...project,
        codeName: codeNameByProjectId.get(project.id),
        caption: await captionForProject(project),
        ...(owner ? { ownerUsername: owner.username } : {}),
      },
      created: directory.kind === "created",
    });
  });

  // PATCH /api/projects/:projectId/caption - set or clear the caption override
  routes.patch("/:projectId/caption", async (c) => {
    const projectId = c.req.param("projectId");
    if (!isUrlProjectId(projectId)) {
      return c.json({ error: "Invalid project ID format" }, 400);
    }
    if (!deps.projectMetadataService) {
      return c.json({ error: "Project caption editing is unavailable" }, 501);
    }

    let body: { caption?: unknown };
    try {
      body = await c.req.json();
    } catch {
      return c.json({ error: "Invalid JSON body" }, 400);
    }
    if (body.caption !== null && typeof body.caption !== "string") {
      return c.json({ error: "caption must be a string or null" }, 400);
    }

    const project = await changedProject(projectId);
    if (!project) {
      return c.json({ error: "Project not found" }, 404);
    }
    if (!mayEditSharedProjectMetadata(c, project)) {
      return c.json({ error: NOT_PROJECT_OWNER_ERROR }, 403);
    }

    let caption: string | null;
    try {
      caption =
        body.caption === null ? null : normalizeProjectCaption(body.caption);
      if (caption === "") caption = null;
    } catch (error) {
      if (error instanceof RangeError) {
        return c.json({ error: error.message }, 400);
      }
      throw error;
    }

    await deps.projectMetadataService.setProjectCaptionOverride(
      project.id,
      caption,
    );
    deps.eventBus?.emit({
      type: "project-captions-changed",
      projectIds: [project.id],
      timestamp: new Date().toISOString(),
    });
    return c.json({ caption: await captionForProject(project) });
  });

  // PATCH /api/projects/:projectId/name - set or clear the chosen name
  routes.patch("/:projectId/name", async (c) => {
    const projectId = c.req.param("projectId");
    if (!isUrlProjectId(projectId)) {
      return c.json({ error: "Invalid project ID format" }, 400);
    }
    if (!deps.projectMetadataService) {
      return c.json({ error: "Project renaming is unavailable" }, 501);
    }

    let body: { name?: unknown };
    try {
      body = await c.req.json();
    } catch {
      return c.json({ error: "Invalid JSON body" }, 400);
    }
    if (body.name !== null && typeof body.name !== "string") {
      return c.json({ error: "name must be a string or null" }, 400);
    }

    const project = await changedProject(projectId);
    if (!project) {
      return c.json({ error: "Project not found" }, 404);
    }
    if (!mayEditSharedProjectMetadata(c, project)) {
      return c.json({ error: NOT_PROJECT_OWNER_ERROR }, 403);
    }

    let name: string | null;
    try {
      name = body.name === null ? null : normalizeProjectName(body.name);
      if (name === "" || name === getProjectName(project.path)) name = null;
    } catch (error) {
      if (error instanceof RangeError) {
        return c.json({ error: error.message }, 400);
      }
      throw error;
    }

    await deps.projectMetadataService.setProjectNameOverride(project.id, name);
    deps.scanner.invalidateCache();
    publishProjectsChanged([project.id]);
    const renamed = (await changedProject(projectId)) ?? project;
    return c.json({ name: renamed.name });
  });

  routes.patch("/:projectId/code-name", async (c) => {
    const projectId = c.req.param("projectId");
    if (!isUrlProjectId(projectId)) {
      return c.json({ error: "Invalid project ID format" }, 400);
    }
    if (!deps.projectMetadataService) {
      return c.json({ error: "Project code-name editing is unavailable" }, 501);
    }

    let body: { codeName?: unknown };
    try {
      body = await c.req.json();
    } catch {
      return c.json({ error: "Invalid JSON body" }, 400);
    }
    if (typeof body.codeName !== "string") {
      return c.json({ error: "codeName is required" }, 400);
    }

    const project = await changedProject(projectId);
    if (!project) {
      return c.json({ error: "Project not found" }, 404);
    }
    if (!mayEditSharedProjectMetadata(c, project)) {
      return c.json({ error: NOT_PROJECT_OWNER_ERROR }, 403);
    }

    try {
      const update = await deps.projectMetadataService.setProjectCodeName(
        project.id,
        body.codeName,
        await codeNameScope(project),
      );
      publishCodeNameChanges(update.changedProjectIds);
      return c.json({ assignments: update.assignments });
    } catch (error) {
      if (error instanceof RangeError) {
        return c.json({ error: error.message }, 400);
      }
      throw error;
    }
  });

  // DELETE /api/projects/:projectId - Hide a project from YA lists
  routes.delete("/:projectId", async (c) => {
    const projectId = c.req.param("projectId");

    // Validate projectId format at API boundary
    if (!isUrlProjectId(projectId)) {
      return c.json({ error: "Invalid project ID format" }, 400);
    }

    if (!deps.projectMetadataService) {
      return c.json({ error: "Project removal is unavailable" }, 501);
    }

    const project = await changedProject(projectId);
    if (!project) {
      return c.json({ error: "Project not found" }, 404);
    }
    if (!mayEditSharedProjectMetadata(c, project)) {
      return c.json({ error: NOT_PROJECT_OWNER_ERROR }, 403);
    }

    const principal = principalFor(c);
    if (principal.kind === "limited") {
      if (!deps.projectAppStore)
        return c.json(
          { error: "Personal project removal is unavailable" },
          501,
        );
      await deps.projectAppStore.setHidden(
        project.id,
        principal.username,
        true,
        principal.username,
      );
      publishProjectsChanged([project.id]);
      return c.json({
        removed: true,
        projectId: project.id,
        path: project.path,
        personal: true,
      });
    }

    await deps.projectMetadataService.hideProject(project.id, project.path);
    deps.scanner.invalidateCache();
    publishProjectsChanged([project.id]);

    return c.json({
      removed: true,
      projectId: project.id,
      path: project.path,
    });
  });

  // GET /api/projects/:projectId/sessions - List sessions
  routes.get("/:projectId/sessions", listTiming, async (c) => {
    const projectId = c.req.param("projectId");

    // Validate projectId format at API boundary
    if (!isUrlProjectId(projectId)) {
      return c.json({ error: "Invalid project ID format" }, 400);
    }

    const includeArchived = c.req.query("includeArchived") === "true";

    // Also answers for new projects without sessions yet
    const project = await requestedProject(c, projectId);
    if (!project) {
      return c.json({ error: "Project not found" }, 404);
    }

    const folders = await sessionFolders(project);
    const providerCatalog = await buildProviderProjectCatalog({
      projects: folders,
      codexScanner: deps.codexScanner,
    });
    const listOptions = includeArchived
      ? undefined
      : getActiveSessionIndexOptions(deps.sessionAutoArchiveDays);
    const folderOf = new Map<string, Project>();
    let sessions: SessionSummary[] = [];
    for (const folder of folders)
      for (const session of await listSessionsAcrossProviders(
        folder,
        {
          readerFactory: deps.readerFactory,
          identities: deps.sessionMetadataService?.identities,
          foldersBeside: (id) =>
            deps.sessionMetadataService?.worktreeLinks?.foldersBeside(id) ?? [],
          openFolder: (id) =>
            deps.scanner.getOrCreateProject(id, undefined, {
              savedSession: true,
            }),
          getRecordedProvider: (id) =>
            deps.sessionMetadataService?.getProvider?.(id),
          sessionIndexService: deps.sessionIndexService,
          codexSessionsDir: deps.codexSessionsDir,
          codexReaderFactory: deps.codexReaderFactory,
          grokSessionsDir: deps.grokSessionsDir,
          grokReaderFactory: deps.grokReaderFactory,
          piSessionsDir: deps.piSessionsDir,
          piReaderFactory: deps.piReaderFactory,
        },
        providerCatalog,
        listOptions,
      )) {
        if (folderOf.has(session.id)) continue;
        folderOf.set(session.id, folder);
        sessions.push(session);
      }

    // Add missing owned sessions (new sessions that don't have user/assistant messages yet)
    const resolvedProjectId = project.id;
    sessions = addMissingOwnedSessions(sessions, resolvedProjectId);

    const enriched = mergeCreationSessionSummaries(
      enrichSessions(sessions),
      deps.sessionMetadataService,
      project.id,
      deps.signal,
      listOptions?.activeAfterMs,
    ).filter((session) =>
      projectIdsShareIdentity(session.projectId, resolvedProjectId),
    );
    // Children are read from the folder their parent ran in.
    const children = await Promise.all(
      folders.map((folder) =>
        attachProviderChildSessions(
          enriched.filter(
            (session) => (folderOf.get(session.id) ?? project) === folder,
          ),
          folder,
          providerResolutionDeps(deps),
          "accepted-or-cheap",
        ),
      ),
    );
    const byId = new Map(children.flat().map((row) => [row.id, row]));
    const withChildren = enriched.map((row) => byId.get(row.id) ?? row);

    return c.json({
      sessions: withRowChildStatuses(withChildren, deps.supervisor),
    });
  });

  return routes;
}
