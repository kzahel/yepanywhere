import type { ProjectAppInfo } from "@yep-anywhere/shared/project-service";
import { useEffect, useState } from "react";
import { projectAppApi } from "../api/projectApp";
import { useClientSummarySourceKey } from "../lib/clientSummaryStore";

const CONCURRENCY = 4;

/** The last answers per source, so returning to the list shows them at once. */
const known = new Map<string, ReadonlySet<string>>();
const NONE: ReadonlySet<string> = new Set();

/** Whether the project App view has anything to open: an app or an artifact. */
function hasApp(info: ProjectAppInfo): boolean {
  return !!(info.declaration || info.activeDeclaration || info.latestArtifact);
}

/**
 * Which of `projectIds` have an App or artifact to open, so the Projects list
 * offers the App button only where the App view would show something. A
 * failed reading leaves the button as last known, hidden at first.
 */
export function useProjectsWithApps(
  projectIds: readonly string[],
  enabled: boolean,
): ReadonlySet<string> {
  const sourceKey = useClientSummarySourceKey();
  const [read, setRead] = useState<{
    sourceKey: string;
    withApps: ReadonlySet<string>;
  } | null>(null);
  const key = enabled ? projectIds.join("\n") : "";

  useEffect(() => {
    if (!key) return;
    const ids = key.split("\n");
    let active = true;
    let next = 0;
    const worker = async () => {
      while (active && next < ids.length) {
        const id = ids[next++] as string;
        const found = await projectAppApi
          .info(id)
          .then(hasApp)
          .catch(() => null);
        if (!active) return;
        const current = known.get(sourceKey) ?? NONE;
        if (found === null || current.has(id) === found) continue;
        const updated = new Set(current);
        if (found) updated.add(id);
        else updated.delete(id);
        known.set(sourceKey, updated);
        setRead({ sourceKey, withApps: updated });
      }
    };
    for (let i = 0; i < Math.min(CONCURRENCY, ids.length); i++) void worker();
    return () => {
      active = false;
    };
  }, [key, sourceKey]);

  if (!enabled) return NONE;
  return read?.sourceKey === sourceKey
    ? read.withApps
    : (known.get(sourceKey) ?? NONE);
}
