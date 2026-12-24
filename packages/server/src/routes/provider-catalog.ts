import type { CodexSessionScanner } from "../projects/codex-scanner.js";
import { canonicalizeProjectPath } from "../projects/paths.js";
import type { ProviderProjectCatalog } from "../sessions/provider-resolution.js";
import type { Project } from "../supervisor/types.js";

export interface ProviderCatalogDeps {
  codexScanner?: CodexSessionScanner;
  projects?: Project[];
}

/**
 * Build a per-request catalog of project paths that have Codex sessions.
 * This avoids re-running scanner filters for each project in route loops.
 */
export async function buildProviderProjectCatalog(
  deps: ProviderCatalogDeps,
): Promise<ProviderProjectCatalog> {
  const isCodex = (project: Project) =>
    project.provider === "codex" || project.provider === "codex-oss";
  const codexPaths = new Set(
    deps.projects
      ?.filter(
        (project) => project.hasCodexSessions === true || isCodex(project),
      )
      .map((project) => canonicalizeProjectPath(project.path)),
  );
  const needsScan =
    !deps.projects ||
    deps.projects.some(
      (project) => !isCodex(project) && project.hasCodexSessions === undefined,
    );
  if (needsScan)
    for (const project of (await deps.codexScanner?.listProjects()) ?? [])
      codexPaths.add(canonicalizeProjectPath(project.path));
  return { codexPaths };
}
