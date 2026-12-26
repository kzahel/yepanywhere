import type { Project } from "../supervisor/types.js";
import type { CatalogProjectSource } from "./catalog-projects.js";

/**
 * How often a settled read tries again when the stores changed while the last
 * pass read them. Steady writes must not hold a reader forever.
 */
const MAX_SETTLING_PASSES = 5;

/** `complete` is false if a project might exist that `projects` lacks. */
export interface SettledProjects {
  projects: Pick<Project, "id" | "path">[];
  complete: boolean;
}

/**
 * Scans until the catalog vouches for its rows as well. If it never does, the
 * last scan stands alone and is not `complete`.
 */
export async function settleDiscovery<Scan>(
  scan: () => Promise<Scan>,
  catalog: CatalogProjectSource | undefined,
): Promise<{ base: Scan; complete: boolean }> {
  // The file scan can report a change the catalog must then read.
  let base = await scan();
  let complete = !catalog;
  for (let pass = 0; !complete && pass < MAX_SETTLING_PASSES; pass++) {
    const view = await catalog?.read(true);
    // The wait for the catalog can outlast the scan.
    base = await scan();
    complete = catalog?.peek().verified ?? false;
    if (view?.refreshError) break;
  }
  return { base, complete };
}
