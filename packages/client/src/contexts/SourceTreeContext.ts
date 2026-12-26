import { createContext, useContext } from "react";

/** What a review of the working tree Source Control shows needs to know. */
export interface SourceTree {
  /**
   * The project that lists the tree's sessions. Requests about the tree name
   * its own id, but a worktree without a card of its own has its sessions
   * listed under the main project.
   */
  sessionProjectId: string;
  /** The folder was read since it was chosen and still is this tree. */
  confirmed: boolean;
}

export const SourceTreeContext = createContext<SourceTree | null>(null);

/** Outside Source Control's switcher a project is its own, confirmed tree. */
export function useSourceTree(treeProjectId: string): SourceTree {
  return (
    useContext(SourceTreeContext) ?? {
      sessionProjectId: treeProjectId,
      confirmed: true,
    }
  );
}
