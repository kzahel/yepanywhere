import type { ProjectPathIndex } from "../projects/projectPathIndex.js";

export interface ProjectFileLinkOptions {
  projectId: string;
  projectPath: string;
  /** Bare-path annotation may use only facts already cached in the index. */
  pathDiscovery?: "known-only" | "resolve";
  /**
   * Watcher-backed membership oracle for this project.
   *
   * Supplying it makes the trie the authority for "is this a file", so an
   * inline-code reference and a bare prose path are decided by one cache rather
   * than by two that can disagree. `statSync` stays only as the backstop for
   * what the trie cannot prove.
   */
  index?: ProjectPathIndex;
  fileExists?: (absolutePath: string, relativePath: string) => boolean;
  /**
   * Resolve bounded batches of absolute-path tokens through the authenticated
   * local-file allow-set. Omit for every public-share rendering path.
   */
  resolveAbsoluteFilePaths?: (
    paths: readonly string[],
  ) => Promise<ReadonlySet<string>>;
  /** Positive allow-set facts already resolved without starting new I/O. */
  knownAbsoluteFilePaths?: (paths: readonly string[]) => ReadonlySet<string>;
  /** Marks a synchronous filesystem fallback that cannot back retained HTML. */
  onUnversionedLookup?: () => void;
  /**
   * Render for a public share viewer rather than the authenticated owner.
   *
   * A share already serves the project files its session mentions, through its
   * own share-scoped endpoint, so an in-project link is one the viewer can
   * follow. The href keeps its `/projects/:id/file` form — the share client
   * rewrites that to a share file URL — and drops the private marker that
   * client unwraps back into plain code. Absolute-path resolution stays absent
   * for shares, so nothing outside the project becomes a link.
   */
  publicShare?: boolean;
}
