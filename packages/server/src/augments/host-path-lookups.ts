import type { ProjectFileLinkOptions } from "./project-file-link-options.js";

export interface HostPathLookupOptions {
  /**
   * Confines the reader to these directories. A lookup's answer shows in the
   * HTML, and a `stat` follows a symlink out of any directory, so a confined
   * reader's rendering makes none: it links only the files that the project
   * path index, which never follows one, proves. Unset, a project context that
   * brings no host-path resolver confines rendering to its project, and
   * rendering with no project context is unconfined.
   */
  lookupRoots?: readonly string[];
  /** Told each project-relative path the project path index could not prove. */
  onUnprovenFile?: (relativePath: string) => void;
}

type LookupContext = HostPathLookupOptions & {
  projectFileLinks?: Pick<
    ProjectFileLinkOptions,
    "projectPath" | "knownAbsoluteFilePaths" | "resolveAbsoluteFilePaths"
  >;
};

/** The directories the reader is confined to, or undefined for no confinement. */
export function hostPathLookupRoots(
  options: LookupContext | undefined,
): readonly string[] | undefined {
  if (options?.lookupRoots) return options.lookupRoots;
  const links = options?.projectFileLinks;
  return links &&
    !links.resolveAbsoluteFilePaths &&
    !links.knownAbsoluteFilePaths
    ? [links.projectPath]
    : undefined;
}

/**
 * Whether rendering may `stat` a path to learn that it is a file. Not for a
 * confined reader: a `stat` follows a symlink out of any directory.
 */
export function mayStatPaths(options: LookupContext): boolean {
  return hostPathLookupRoots(options) === undefined;
}
