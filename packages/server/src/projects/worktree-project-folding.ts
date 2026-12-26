import type { ProviderName, UrlProjectId } from "@yep-anywhere/shared";
import type { Project } from "../supervisor/types.js";
import type { EventBus } from "../watcher/EventBus.js";
import { encodeProjectId, getProjectIdentityKey } from "./paths.js";
import {
  addProviderSessionCount,
  latestActivity,
  withProviderSessionCounts,
} from "./project-session-counts.js";
import type {
  ProjectWorktreeLinks,
  WorktreeFoldPolicy,
} from "./project-worktree-links.js";

type SweptProject = Pick<Project, "path" | "resolvedPath">;

/** Which folders a project list names. */
export interface ListProjectsOptions {
  /**
   * `separate` lists each worktree folder as its own project, for callers that
   * grant access to files by folder. The default files it under its owner.
   */
  worktrees?: "separate";
}

/**
 * The project list with worktrees filed under the projects that own them.
 *
 * Discovery keeps one native fact per folder, because transcripts are found
 * and resumed by folder. This only decides what is listed, so a link can come
 * or go without reading any transcript again.
 */
export class WorktreeProjectFolding {
  /** Every folder listed since startup, kept until restart. */
  private readonly inspected = new Set<string>();
  /** The check under way, and the one that waits for it with later folders. */
  private sweeping: Promise<void> = Promise.resolve();
  private waiting?: { folders: Map<string, SweptProject>; done: Promise<void> };

  constructor(
    private readonly options: {
      links: ProjectWorktreeLinks;
      mayFold: WorktreeFoldPolicy;
      registered: (path: string, activity: string) => Project;
      eventBus?: EventBus;
    },
  ) {}

  get revision(): number {
    return this.options.links.revision;
  }

  /** Whether this folder is listed only as part of another project. */
  isFolded(path: string): boolean {
    return this.options.links.linkOf(path) !== undefined;
  }

  /** The folder of the project this one is listed under; itself when unowned. */
  owningPath(path: string): string {
    return this.options.links.linkOf(path)?.ownerPath ?? path;
  }

  owningProjectId(projectId: UrlProjectId): UrlProjectId {
    return this.options.links.owningProjectId(projectId);
  }

  memberIds(ownerId: UrlProjectId): UrlProjectId[] {
    return this.options.links.worktreesOf(ownerId).map(encodeProjectId);
  }

  fold(projects: readonly Project[]): Project[] {
    const listed = new Map<string, Project>();
    const members: Array<[string, Project]> = [];
    for (const project of projects) {
      const link = this.options.links.linkOf(project.path);
      if (link) members.push([link.ownerPath, project]);
      else listed.set(getProjectIdentityKey(project.path), project);
    }
    for (const [ownerPath, member] of members) {
      const key = getProjectIdentityKey(ownerPath);
      listed.set(key, this.join(listed.get(key), ownerPath, member));
    }
    return [...listed.values()];
  }

  /** One owner's row, for a read that asks about a single project. */
  foldInto(
    project: Project | undefined,
    projectId: UrlProjectId,
    native: (projectId: UrlProjectId) => Project | undefined,
  ): Project | undefined {
    let folded = project;
    for (const path of this.options.links.worktreesOf(
      project?.id ?? projectId,
    )) {
      const member = native(encodeProjectId(path));
      const owner = this.options.links.linkOf(path)?.ownerPath;
      if (member && owner) folded = this.join(folded, owner, member);
    }
    return folded;
  }

  private join(
    owner: Project | undefined,
    ownerPath: string,
    member: Project,
  ): Project {
    const joined = owner
      ? { ...owner }
      : this.options.registered(ownerPath, member.lastActivity ?? "");
    if (member.sessionCount > 0) {
      // A project with no session of its own is known by its worktrees'.
      if (joined.sessionCount === 0) {
        joined.provider = member.provider;
        joined.sessionCountsByProvider = {};
      }
      const counts = withProviderSessionCounts(member).sessionCountsByProvider;
      for (const [provider, count] of Object.entries(counts ?? {}))
        if (count > 0)
          addProviderSessionCount(joined, provider as ProviderName, count);
    }
    if (member.hasCodexSessions) joined.hasCodexSessions = true;
    joined.lastActivity =
      latestActivity(joined.lastActivity, member.lastActivity) || null;
    return joined;
  }

  /** Whether a published list names a folder no sweep has looked at yet. */
  needsSweep(projects: readonly SweptProject[]): boolean {
    return projects.some(({ path }) => !this.inspected.has(path));
  }

  /**
   * Check every listed folder, and announce the projects a change touches.
   * Resolves after a check that began no earlier than this call. Calls made
   * during a check share the one that follows it.
   */
  sweep(projects: readonly SweptProject[]): Promise<void> {
    if (!this.waiting) {
      const folders = new Map<string, SweptProject>();
      const done = this.sweeping
        .catch(() => undefined)
        .then(() => {
          this.waiting = undefined;
          return this.check([...folders.values()]);
        });
      this.waiting = { folders, done };
      this.sweeping = done;
    }
    for (const project of projects)
      this.waiting.folders.set(project.path, project);
    return this.waiting.done;
  }

  private async check(projects: readonly SweptProject[]): Promise<void> {
    const { links, mayFold, eventBus } = this.options;
    const before = new Map(
      links.list().map((link) => [link.worktreePath, link.ownerProjectId]),
    );
    const changed = await links.sweep(projects, mayFold);
    for (const { path } of projects) this.inspected.add(path);
    if (!changed) return;
    const after = new Map(
      links.list().map((link) => [link.worktreePath, link.ownerProjectId]),
    );
    const ids = new Set<string>();
    for (const path of new Set([...before.keys(), ...after.keys()])) {
      if (before.get(path) === after.get(path)) continue;
      ids.add(encodeProjectId(path));
      for (const owner of [before.get(path), after.get(path)])
        if (owner) ids.add(owner);
    }
    eventBus?.emit({
      type: "projects-changed",
      collectionRefresh: true,
      projectIds: [...ids],
      timestamp: new Date().toISOString(),
    });
  }
}

/**
 * Every folder sessions are read from, for a caller that has the project list
 * and files what it reads itself. The same list when no worktree is filed.
 */
export async function projectFolders(
  scanner: {
    listProjects(options: ListProjectsOptions): Promise<Project[]>;
  },
  links: Pick<ProjectWorktreeLinks, "list"> | undefined,
  listed: Project[],
): Promise<Project[]> {
  return links?.list().length
    ? scanner.listProjects({ worktrees: "separate" })
    : listed;
}
