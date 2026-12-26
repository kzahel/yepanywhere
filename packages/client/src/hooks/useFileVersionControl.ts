import type {
  GitFileChange,
  GitFileProjectionManifest,
} from "@yep-anywhere/shared";
import { useMemo, useRef, useSyncExternalStore } from "react";
import { api } from "../api/client";
import { usePublicShareContext } from "../contexts/PublicShareContext";
import {
  type ClientSummarySourceKey,
  useClientSummarySourceKey,
} from "../lib/clientSummaryStore";
import {
  readRouteRetention,
  subscribeRouteRetention,
  type RouteRetentionKeyInput,
  writeRouteRetention,
} from "../lib/routeRetention";
import { getProjectPath } from "../lib/projectViewerFilePath";
import { isAbsoluteLikePath, normalizeRelativePath } from "../lib/text";
import { useGitStatus } from "./useGitStatus";
import { useRetainedClientQuery } from "./useRetainedClientQuery";

const FILE_PROJECTIONS_STALE_MS = 5_000;
const FILE_PROJECTIONS_TTL_MS = 60_000;

interface RetainedFileProjectionManifest {
  statusKey: string;
  value: GitFileProjectionManifest;
}

function manifestRetentionKey(
  sourceKey: ClientSummarySourceKey,
  projectId: string,
): RouteRetentionKeyInput {
  return {
    sourceKey,
    routeId: "git-status:file-projections",
    projectId,
  };
}

function useFileProjectionManifest(
  sourceKey: ClientSummarySourceKey,
  projectId: string | undefined,
  statusKey: string | null,
): {
  manifest: GitFileProjectionManifest | null;
  loading: boolean;
} {
  const retentionKey = useMemo(
    () => (projectId ? manifestRetentionKey(sourceKey, projectId) : null),
    [projectId, sourceKey],
  );
  const retained = useSyncExternalStore(
    subscribeRouteRetention,
    () =>
      retentionKey
        ? readRouteRetention<RetainedFileProjectionManifest>(retentionKey, {
            touch: false,
            recordDiagnostics: false,
          })
        : null,
    () => null,
  );
  const current = retained?.statusKey === statusKey ? retained.value : null;
  const statusKeyRef = useRef(statusKey);
  statusKeyRef.current = statusKey;

  const query = useRetainedClientQuery({
    sourceKey,
    key: {
      endpoint: "git-status:file-projections",
      projectId: projectId ?? null,
      statusKey,
    },
    enabled: Boolean(projectId && statusKey),
    hasData: current !== null,
    staleTimeMs: FILE_PROJECTIONS_STALE_MS,
    meta: { projectId, statusKey },
    fetcher: async (context) => {
      const meta = context.meta as {
        projectId?: string;
      };
      if (!meta.projectId) {
        throw new Error("Project is required for file projections");
      }
      return api.getGitFileProjections(meta.projectId);
    },
    applySnapshot: (result, context) => {
      const meta = context.meta as {
        projectId?: string;
        statusKey?: string | null;
      };
      if (
        !meta.projectId ||
        !meta.statusKey ||
        meta.statusKey !== statusKeyRef.current
      ) {
        return;
      }
      writeRouteRetention(
        manifestRetentionKey(context.sourceKey, meta.projectId),
        { statusKey: meta.statusKey, value: result },
        { ttlMs: FILE_PROJECTIONS_TTL_MS },
      );
    },
  });
  const visible =
    current ?? (statusKey && !query.error ? (retained?.value ?? null) : null);

  return {
    manifest: visible,
    loading: Boolean(statusKey && !current && !query.error),
  };
}

function projectRelativeGitPath(
  filePath: string,
  projectId: string | undefined,
): string | null {
  const normalized = normalizeRelativePath(
    filePath,
    projectId && getProjectPath(projectId),
  );
  const isAbsolute = isAbsoluteLikePath(normalized);
  const leavesProject = normalized === ".." || normalized.startsWith("../");
  return normalized && !isAbsolute && !leavesProject ? normalized : null;
}

function findFile(
  path: string | null,
  files: readonly GitFileChange[],
): GitFileChange | null {
  if (!path) return null;
  return (
    files.find((file) => file.path === path || file.origPath === path) ?? null
  );
}

function gitStatusKey(status: {
  recentCommits?: readonly { hash: string }[];
  files: readonly GitFileChange[];
}): string {
  return JSON.stringify([
    status.recentCommits?.[0]?.hash ?? null,
    status.files.map((file) => [
      file.path,
      file.origPath ?? null,
      file.status,
      file.staged,
      file.linesAdded,
      file.linesDeleted,
    ]),
  ]);
}

export function useFileVersionControl(
  projectId: string | undefined,
  filePath: string,
): {
  cumulativeFile: GitFileChange | null;
  loading: boolean;
  relativePath: string | null;
  worktreeFile: GitFileChange | null;
} {
  const sourceKey = useClientSummarySourceKey();
  const authenticatedView = usePublicShareContext() === null;
  const relativePath = useMemo(
    () => projectRelativeGitPath(filePath, projectId),
    [filePath, projectId],
  );
  const enabledStatusProjectId =
    authenticatedView && relativePath ? projectId : undefined;
  const {
    gitStatus,
    loading: statusLoading,
    error: statusError,
  } = useGitStatus(enabledStatusProjectId, {
    poll: false,
    omitUntracked: false,
  });
  const statusKey =
    gitStatus?.isGitRepo && relativePath ? gitStatusKey(gitStatus) : null;
  const projection = useFileProjectionManifest(
    sourceKey,
    enabledStatusProjectId,
    statusKey,
  );

  return {
    cumulativeFile: findFile(
      relativePath,
      projection.manifest?.cumulativeFiles ?? [],
    ),
    loading: Boolean(
      enabledStatusProjectId &&
        (statusLoading ||
          (!gitStatus && !statusError) ||
          (gitStatus?.isGitRepo && projection.loading)),
    ),
    relativePath,
    worktreeFile: findFile(
      relativePath,
      projection.manifest?.worktreeFiles ?? [],
    ),
  };
}
