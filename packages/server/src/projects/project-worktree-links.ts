import { isAbsolute, join, resolve } from "node:path";
import type { UrlProjectId } from "@yep-anywhere/shared";
import {
  checkLinkedWorktree,
  pathExists,
  readGitWorktree,
} from "../git/worktrees.js";
import type { SqliteDatabase } from "../storage/sqlite.js";
import {
  canonicalizeProjectPath,
  decodeProjectId,
  encodeProjectId,
  getProjectIdentityKey,
} from "./paths.js";

/** A folder whose sessions are filed under the project it is a worktree of. */
export interface ProjectWorktreeLink {
  worktreePath: string;
  ownerPath: string;
  ownerProjectId: UrlProjectId;
}

/**
 * Whether access rules let a worktree's sessions appear under the owning
 * project. Throwing means undecided: nothing is added or removed.
 */
export type WorktreeFoldPolicy = (
  worktreePath: string,
  ownerPath: string,
) => boolean | Promise<boolean>;

/** The project facts a sweep needs to spell an owner as it is listed. */
type KnownProject = { path: string; resolvedPath?: string };

/** What a folder on disk says about whose worktree it is. */
type Evidence =
  /** Deleted, unreadable or changing: what was verified earlier stands. */
  | { kind: "unknown" }
  | { kind: "none" }
  | { kind: "linked"; ownerPath: string };

type Links = Map<string, ProjectWorktreeLink>;

const SWEEP_BATCH = 16;

/**
 * The key a worktree is recorded under. A backslash is a filename character
 * outside Windows, and `resolve` settles only how the folder is spelled.
 */
export function worktreeIdentityKey(
  path: string,
  platform: NodeJS.Platform = process.platform,
): string {
  if (platform === "win32") return getProjectIdentityKey(path);
  return isAbsolute(path) ? resolve(path) : path;
}

/**
 * Which linked git worktrees are filed under which project.
 *
 * Contract: topics/project-paths.md § Linked Git worktrees.
 *
 * A link outlives its folder: once the worktree is deleted nothing on disk can
 * say whose it was, and its sessions must stay where they were. All links are
 * held in memory because every session listing asks, and there is one per
 * worktree.
 */
export class ProjectWorktreeLinks {
  /** As verified, one hop each. */
  private links: Links = new Map();
  /** Each link followed to its end, replaced whenever `links` is. */
  private filed: FiledWorktrees;
  private changes = 0;
  private turns: Promise<unknown> = Promise.resolve();

  constructor(private readonly database: SqliteDatabase) {
    const rows = database
      .cached(
        "SELECT worktree_identity_key AS key, worktree_path AS worktreePath, owner_path AS ownerPath, owner_project_id AS ownerProjectId FROM project_worktree_links",
      )
      .all<ProjectWorktreeLink & { key: string }>();
    for (const { key, ...link } of rows) this.links.set(key, link);
    this.filed = fileWorktrees(this.links);
  }

  /** Advances whenever a link is added, removed or changes owner. */
  get revision(): number {
    return this.changes;
  }

  /** Every filed worktree with the project it is listed under. */
  list(): ProjectWorktreeLink[] {
    return [...this.filed.byWorktree.values()];
  }

  /** The link that files this folder under another project, if any. */
  linkOf(path: string): ProjectWorktreeLink | undefined {
    return this.filed.byWorktree.get(worktreeIdentityKey(path));
  }

  /** The project a project's sessions are listed under; itself when unowned. */
  owningProjectId(projectId: UrlProjectId): UrlProjectId {
    return this.links.size === 0
      ? projectId
      : (this.linkOf(decodeProjectId(projectId))?.ownerProjectId ?? projectId);
  }

  /** The worktree folders filed under a project. */
  worktreesOf(ownerProjectId: UrlProjectId): readonly string[] {
    return this.links.size === 0
      ? []
      : (this.filed.byOwner.get(
          worktreeIdentityKey(decodeProjectId(ownerProjectId)),
        ) ?? []);
  }

  /** The other folders whose sessions are listed together with this one's. */
  foldersBeside(projectId: UrlProjectId): string[] {
    if (this.links.size === 0) return [];
    const path = decodeProjectId(projectId);
    const owner = this.linkOf(path)?.ownerPath ?? path;
    const key = worktreeIdentityKey(path);
    return [owner, ...this.worktreesOf(encodeProjectId(owner))].filter(
      (folder) => worktreeIdentityKey(folder) !== key,
    );
  }

  /**
   * Bring the links up to date with the listed projects and with every link
   * already held, reading repository files only. Writes at most one
   * transaction. Returns whether anything changed.
   */
  sweep(
    projects: readonly KnownProject[],
    mayFold: WorktreeFoldPolicy,
  ): Promise<boolean> {
    return this.inTurn(async () => {
      const spelling = ownerSpelling(projects);
      const paths = new Map(
        [
          ...[...this.links.values()].map((link) => link.worktreePath),
          ...projects.map((p) => p.path),
        ].map((path) => [worktreeIdentityKey(path), path]),
      );
      const next: Links = new Map(this.links);
      const pending = [...paths];
      for (let start = 0; start < pending.length; start += SWEEP_BATCH)
        await Promise.all(
          pending.slice(start, start + SWEEP_BATCH).map(async ([key, path]) => {
            const held = this.links.get(key);
            const evidence = await inspect(path, held, spelling);
            if (evidence.kind === "none") next.delete(key);
            else if (evidence.kind === "linked")
              propose(next, path, evidence.ownerPath);
          }),
        );
      await this.settle(next, mayFold);
      return this.store(next);
    });
  }

  /**
   * Record a link the caller has already verified on disk. Returns the project
   * folder the worktree is now filed under, or null when none may have it.
   *
   * Access rules may take time to answer, and the caller's own checks can go
   * stale meanwhile. `accept` is given that same folder and is called in the
   * step that stores the link, with nothing able to run between; returning
   * false stores nothing.
   */
  record(
    worktreePath: string,
    ownerPath: string,
    mayFold: WorktreeFoldPolicy,
    accept: (filedUnder: string | null) => boolean = () => true,
  ): Promise<string | null> {
    return this.inTurn(async () => {
      const next: Links = new Map(this.links);
      propose(next, worktreePath, ownerPath);
      await this.settle(next, mayFold);
      const { end } = followLinks(next, worktreeIdentityKey(worktreePath));
      if (accept(end?.ownerPath ?? null)) this.store(next);
      return this.linkOf(worktreePath)?.ownerPath ?? null;
    });
  }

  /** One change at a time, so none is decided on links another replaces. */
  private inTurn<T>(change: () => Promise<T>): Promise<T> {
    const turn = this.turns.then(change);
    this.turns = turn.catch(() => undefined);
    return turn;
  }

  /**
   * Take back what access rules refuse. A link is judged by the project it
   * ends at, which can change without the worktree: the owner of a kept link
   * may itself have become a worktree, or stopped being one. While the answer
   * for a new end is not known the worktree keeps the end it had: links new to
   * the chain wait, and so do removals from it. A removal that access rules
   * asked for cannot wait, so a link straight to the old end replaces it.
   */
  private async settle(next: Links, mayFold: WorktreeFoldPolicy) {
    const answers = new Map<string, boolean | undefined>();
    const allowed = async (worktreePath: string, ownerPath: string) => {
      const question = JSON.stringify([worktreePath, ownerPath]);
      if (!answers.has(question))
        answers.set(
          question,
          await Promise.resolve()
            .then(() => mayFold(worktreePath, ownerPath))
            .catch(() => undefined),
        );
      return answers.get(question);
    };
    const direct = new Set<string>();
    const refused = new Set<string>();
    const restored = new Set<string>();
    for (let changed = true; changed; ) {
      changed = false;
      for (const key of [...next.keys()]) {
        const link = next.get(key);
        if (!link) continue;
        const { chain, end } = followLinks(next, key);
        const answer = end && (await allowed(link.worktreePath, end.ownerPath));
        const before = this.filed.byWorktree.get(key);
        const undecided = end !== undefined && answer === undefined;
        if (answer || (undecided && end.ownerPath === before?.ownerPath))
          continue;
        changed = true;
        const added = chain.filter(
          (k) => next.get(k) !== this.links.get(k) && !direct.has(k),
        );
        const removed = followLinks(this.links, key).chain.filter(
          (k) => !next.has(k) && !refused.has(k) && !restored.has(k),
        );
        if (answer === undefined && added.length > 0) {
          for (const newer of added) {
            const held = this.links.get(newer);
            if (held) next.set(newer, held);
            else next.delete(newer);
          }
        } else if (undecided && removed.length > 0) {
          for (const gone of removed) {
            next.set(gone, this.links.get(gone)!);
            restored.add(gone);
          }
        } else if (undecided && before && !direct.has(key)) {
          next.set(key, before);
          direct.add(key);
        } else {
          next.delete(key);
          if (answer === false) refused.add(key);
        }
      }
    }
  }

  private store(next: Links): boolean {
    const added = [...next].filter(
      ([key, link]) => this.links.get(key) !== link,
    );
    const removed = [...this.links.keys()].filter((key) => !next.has(key));
    if (added.length === 0 && removed.length === 0) return false;
    const updatedAt = new Date().toISOString();
    this.database.transaction(() => {
      const upsert = this.database.cached(
        "INSERT INTO project_worktree_links(worktree_identity_key,worktree_path,owner_project_id,owner_path,updated_at) VALUES(?,?,?,?,?) ON CONFLICT(worktree_identity_key) DO UPDATE SET worktree_path=excluded.worktree_path,owner_project_id=excluded.owner_project_id,owner_path=excluded.owner_path,updated_at=excluded.updated_at",
      );
      for (const [key, link] of added)
        upsert.run(
          key,
          link.worktreePath,
          link.ownerProjectId,
          link.ownerPath,
          updatedAt,
        );
      const remove = this.database.cached(
        "DELETE FROM project_worktree_links WHERE worktree_identity_key=?",
      );
      for (const key of removed) remove.run(key);
    });
    this.links = next;
    this.filed = fileWorktrees(next);
    this.changes += 1;
    return true;
  }
}

function propose(next: Links, worktreePath: string, ownerPath: string): void {
  const key = worktreeIdentityKey(worktreePath);
  if (next.get(key)?.ownerPath === ownerPath) return;
  next.set(key, {
    worktreePath,
    ownerPath,
    ownerProjectId: encodeProjectId(ownerPath),
  });
}

/**
 * The links from a worktree on, and the last of them. There is more than one
 * only when a kept link's owner later became a worktree, and no last one when
 * they lead back to a folder already passed.
 */
function followLinks(
  links: ReadonlyMap<string, ProjectWorktreeLink>,
  start: string,
): { chain: string[]; end: ProjectWorktreeLink | undefined } {
  const chain: string[] = [];
  let end: ProjectWorktreeLink | undefined;
  let key = start;
  for (let link = links.get(key); link; link = links.get(key)) {
    if (chain.includes(key)) return { chain, end: undefined };
    chain.push(key);
    end = link;
    key = worktreeIdentityKey(link.ownerPath);
  }
  return { chain, end };
}

interface FiledWorktrees {
  byWorktree: ReadonlyMap<string, ProjectWorktreeLink>;
  /** Worktree folders by the identity key of the project they end at. */
  byOwner: ReadonlyMap<string, readonly string[]>;
}

function fileWorktrees(links: Links): FiledWorktrees {
  const byWorktree = new Map<string, ProjectWorktreeLink>();
  const byOwner = new Map<string, string[]>();
  for (const [key, { worktreePath }] of links) {
    const { end } = followLinks(links, key);
    if (!end) continue;
    byWorktree.set(key, { ...end, worktreePath });
    const owner = worktreeIdentityKey(end.ownerPath);
    const worktrees = byOwner.get(owner);
    if (worktrees) worktrees.push(worktreePath);
    else byOwner.set(owner, [worktreePath]);
  }
  return { byWorktree, byOwner };
}

/**
 * Names an owner folder as its project is already listed. Git reports the
 * folder's real path, while a project may be listed by a link to it; filing
 * under a second spelling would split that project in two.
 */
function ownerSpelling(
  projects: readonly KnownProject[],
): (ownerPath: string) => string {
  const byPath = new Map<string, string>();
  for (const { path } of projects) byPath.set(worktreeIdentityKey(path), path);
  for (const { path, resolvedPath } of projects) {
    const key = resolvedPath && worktreeIdentityKey(resolvedPath);
    if (key && !byPath.has(key)) byPath.set(key, path);
  }
  return (ownerPath) => byPath.get(worktreeIdentityKey(ownerPath)) ?? ownerPath;
}

async function inspect(
  path: string,
  held: ProjectWorktreeLink | undefined,
  spelling: (ownerPath: string) => string,
): Promise<Evidence> {
  try {
    if (await isOwnRepository(path)) return { kind: "none" };
    if (!(await pathExists(path))) return { kind: "unknown" };
    const reported = await worktreeOwnerPath(path);
    if (reported === null) return { kind: "none" };
    const ownerPath = spelling(reported);
    const standing = await checkLinkedWorktree(ownerPath, path);
    if (standing === "linked") return { kind: "linked", ownerPath };
    // The matching subfolder comes and goes with the owner's checked-out
    // branch, so a held link does not need it to exist.
    return standing === "missing" && held?.ownerPath === ownerPath
      ? { kind: "unknown" }
      : { kind: "none" };
  } catch {
    return { kind: "unknown" };
  }
}

/**
 * The project folder a linked worktree belongs to, or null when the path is
 * not in one or its repository has no main working tree. Throws when the
 * repository cannot be read.
 */
export async function worktreeOwnerPath(path: string): Promise<string | null> {
  const tree = await readGitWorktree(path);
  return tree?.isLinkedWorktree && tree.ownerPath !== null
    ? canonicalizeProjectPath(tree.ownerPath)
    : null;
}

/** Answers for nearly every project with one read of its own folder. */
function isOwnRepository(path: string): Promise<boolean> {
  return pathExists(join(path, ".git", "HEAD"));
}
