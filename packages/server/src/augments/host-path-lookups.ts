import { isPathInsideDirectory } from "../routes/local-resource-policy.js";
import type { ProjectFileLinkOptions } from "./safe-markdown.js";

export interface HostPathLookupOptions {
  /**
   * The only directories whose files rendering may look up. A lookup's answer
   * shows in the HTML, so a reader confined to one project must not have the
   * rest of the host looked up for them. Unset, a project context that brings
   * no host-path resolver confines lookups to its project, and rendering with
   * no project context is unconfined.
   */
  lookupRoots?: readonly string[];
}

type LookupContext = HostPathLookupOptions & {
  projectFileLinks?: Pick<
    ProjectFileLinkOptions,
    "projectPath" | "knownAbsoluteFilePaths" | "resolveAbsoluteFilePaths"
  >;
};

/** The directories lookups are confined to, or undefined for no confinement. */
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

/** Whether rendering may ask the filesystem about this absolute path. */
export function mayLookUpPath(
  absolutePath: string,
  options: LookupContext,
): boolean {
  const roots = hostPathLookupRoots(options);
  return (
    !roots || roots.some((root) => isPathInsideDirectory(absolutePath, root))
  );
}
