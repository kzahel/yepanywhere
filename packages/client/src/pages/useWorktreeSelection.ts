import type { GitStatusInfo, GitWorktreeSummary } from "@yep-anywhere/shared";
import { useCallback, useEffect, useRef, useState } from "react";
import { useLocation, useSearchParams } from "react-router-dom";

/** Names the linked worktree shown, beside the `projectId` that owns it. */
const WORKTREE_PARAM = "worktree";

/**
 * Selections inside one working tree. Another tree need not have the file or
 * commit, so they go when the tree changes; the mode and history view stay.
 */
const TREE_SELECTION_PARAMS = [
  "rev",
  "commitFile",
  "blame",
  "worktreeFile",
  "bf",
  "submission",
] as const;

/**
 * The project whose folder Source Control reads: the selected worktree's own,
 * or else the selected project's.
 */
export function useWorktreeParam(
  projectId: string | undefined,
): string | undefined {
  const [searchParams] = useSearchParams();
  return searchParams.get(WORKTREE_PARAM) || projectId;
}

/**
 * Which working tree of the project is shown, and which project owns it.
 * Everything Git reads or changes uses the tree's id; the project picker and
 * the address keep naming the owner.
 *
 * Contract: topics/source-control.md § Worktree switcher.
 */
export function useWorktreeSelection({
  projectId,
  activeProjectId,
  listed,
  treeListed,
  gitStatus: activeStatus,
  missing,
  verified,
}: {
  /** The project the address names, or the preferred one. */
  projectId: string | undefined;
  activeProjectId: string | undefined;
  /** Whether that project has a card of its own; undefined until known. */
  listed: boolean | undefined;
  /** Whether the tree shown has one. */
  treeListed: boolean;
  gitStatus: GitStatusInfo | null;
  /** The server knows no folder by the active id. */
  missing: boolean;
  /** The status was read since the tree was chosen, not kept from before. */
  verified: boolean;
}) {
  const location = useLocation();
  const [searchParams, setSearchParams] = useSearchParams();
  const selected = Boolean(searchParams.get(WORKTREE_PARAM));
  /** The project whose own tree is shown in place of one that was gone. */
  const [unavailableFor, setUnavailableFor] = useState<string | null>(null);

  const trees = activeStatus?.worktrees;
  const main = trees?.find((worktree) => worktree.isMain);
  const lists = (id: string | undefined) =>
    trees?.some((worktree) => worktree.projectId === id) === true;
  const together =
    activeProjectId === projectId ||
    (lists(activeProjectId) && lists(projectId));
  // The folder an address names may hold another repository by now. Its status
  // must not appear, nor be acted on, under this project's name.
  const unrelated =
    activeStatus !== null && !together && !(main && lists(activeProjectId));
  const gitStatus = unrelated ? null : activeStatus;
  // An address may name the worktree itself as the project. One with a card of
  // its own stays there: access rules keep it apart from the main project.
  const ownerProjectId =
    main && !unrelated && (listed === false || !together)
      ? main.projectId
      : projectId;
  // Sessions are listed under the tree's own card if it has one, whichever
  // project the picker names, and otherwise under the main project's.
  const sessionProjectId = treeListed
    ? activeProjectId
    : (main?.projectId ?? ownerProjectId);

  // Another tree's status takes a moment; the switcher stays meanwhile.
  const lastRef = useRef<{
    projectId?: string;
    worktrees?: GitWorktreeSummary[];
  }>({});
  useEffect(() => {
    if (gitStatus)
      lastRef.current = {
        projectId: ownerProjectId,
        worktrees: gitStatus.worktrees,
      };
  }, [gitStatus, ownerProjectId]);
  const worktrees = gitStatus
    ? gitStatus.worktrees
    : lastRef.current.projectId === ownerProjectId
      ? lastRef.current.worktrees
      : undefined;

  const showTree = useCallback(
    (owner: string, worktreeId: string | null, clearSelection: boolean) =>
      setSearchParams(
        (previous) => {
          const params = new URLSearchParams(previous);
          params.set("projectId", owner);
          if (worktreeId) params.set(WORKTREE_PARAM, worktreeId);
          else params.delete(WORKTREE_PARAM);
          if (clearSelection)
            for (const key of TREE_SELECTION_PARAMS) params.delete(key);
          return params;
        },
        // The session that opened the page works in the tree it opened.
        { replace: true, state: clearSelection ? null : location.state },
      ),
    [location.state, setSearchParams],
  );

  // Name the owner in the address too, for the links that are built from it.
  useEffect(() => {
    if (!ownerProjectId || !activeProjectId || ownerProjectId === projectId)
      return;
    showTree(
      ownerProjectId,
      activeProjectId === ownerProjectId ? null : activeProjectId,
      false,
    );
  }, [activeProjectId, ownerProjectId, projectId, showTree]);

  useEffect(() => {
    if (!selected || !(missing || unrelated) || !projectId) return;
    setUnavailableFor(projectId);
    showTree(projectId, null, true);
  }, [missing, projectId, selected, showTree, unrelated]);
  // The notice is about that visit, not a later one to the same project.
  useEffect(() => {
    setUnavailableFor((current) => (current === projectId ? current : null));
  }, [projectId]);

  const selectWorktree = useCallback(
    (worktree: GitWorktreeSummary) => {
      if (!ownerProjectId) return;
      setUnavailableFor(null);
      showTree(
        ownerProjectId,
        worktree.projectId === ownerProjectId ? null : worktree.projectId,
        true,
      );
    },
    [ownerProjectId, showTree],
  );
  const dismissUnavailable = useCallback(() => setUnavailableFor(null), []);

  return {
    ownerProjectId,
    /** The project that lists the sessions of the tree shown. */
    sessionProjectId,
    /**
     * Whether Git and reviews may act on the tree. A selected worktree's kept
     * status can predate its folder becoming another repository.
     */
    confirmed: !selected || verified,
    /** The status to show; null for a folder that is not this project's. */
    gitStatus,
    /** Empty unless there is another tree to switch to. */
    worktrees: worktrees && worktrees.length > 1 ? worktrees : [],
    selectWorktree,
    /** The selected worktree was gone, so the project's own tree is shown. */
    unavailable: !selected && unavailableFor === ownerProjectId,
    dismissUnavailable,
  };
}
