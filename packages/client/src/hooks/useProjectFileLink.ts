import {
  type FileOwnerResponse,
  fromUrlProjectId,
  isUrlProjectId,
  SERVER_CAPABILITIES,
  serverHasCapability,
} from "@yep-anywhere/shared";
import {
  projectFileLink,
  type ProjectAppInfo,
} from "@yep-anywhere/shared/project-service";
import { getProjectPath } from "../lib/projectViewerFilePath";
import { useEffect, useState } from "react";
import { useCurrentSourceRuntime } from "../contexts/SourceRuntimeContext";
import { usePublicShareContext } from "../contexts/PublicShareContext";
import { useRetainedVersionInfo } from "./useVersion";
import { owningProject } from "../lib/publicMarkdownCopy";
import {
  getProjectRelativePath,
  isAbsoluteLikePath,
  isHomeRelativePath,
  normalizeRelativePath,
} from "../lib/text";

/** Read static link metadata only while a file's copy/share surface is open.
 *
 * An absolute path belongs to the deepest registered project containing it,
 * so a file under another project offers that project's app, not the viewing
 * project's. The server decides ownership when it can, since only it can follow
 * a symlinked spelling of a project root (`~/draft` for `/data/draft`); path
 * spelling decides on older servers and when the lookup is refused. */
export function useProjectFileLink(
  target: { projectId: string; path: string; rev?: string } | undefined,
): string | null {
  const runtime = useCurrentSourceRuntime();
  const { sourceKey, transport } = runtime;
  const version = useRetainedVersionInfo(sourceKey);
  const publicShare = usePublicShareContext();
  const supported =
    publicShare === null &&
    !target?.rev &&
    serverHasCapability(version, SERVER_CAPABILITIES.projectService.name);
  const canResolveOwner = serverHasCapability(
    version,
    SERVER_CAPABILITIES.fileOwnerProject.name,
  );
  const hostFile =
    supported &&
    canResolveOwner &&
    target &&
    (isAbsoluteLikePath(target.path) || isHomeRelativePath(target.path))
      ? target
      : undefined;
  const hostPath = hostFile?.path;
  const viewingProjectId = hostFile?.projectId;
  const ownerKey = hostFile
    ? `${sourceKey}\0${viewingProjectId}\0${hostPath}`
    : null;
  const [resolved, setResolved] = useState<{
    key: string;
    /** Undefined when the server could not answer. */
    file: OwnedFile | null | undefined;
  } | null>(null);
  useEffect(() => {
    if (!ownerKey || !viewingProjectId || !hostPath) return;
    let active = true;
    void transport
      .fetch<FileOwnerResponse>(
        `/projects/${encodeURIComponent(viewingProjectId)}/file-owner?${new URLSearchParams({ path: hostPath })}`,
      )
      .then(
        ({ owner }) =>
          owner && { projectId: owner.projectId, path: owner.relativePath },
        () => undefined,
      )
      .then((file) => {
        if (active) setResolved({ key: ownerKey, file });
      });
    return () => {
      active = false;
    };
  }, [ownerKey, viewingProjectId, hostPath, transport]);
  // Offer nothing until the owner is known, so the link never changes project
  // under the pointer.
  const answered = resolved?.key === ownerKey ? resolved : null;
  const file = !target
    ? null
    : ownerKey && !answered
      ? null
      : answered?.file !== undefined
        ? answered.file
        : resolveFile(target, runtime);
  const projectId = file?.projectId;
  const [loaded, setLoaded] = useState<{
    projectId: string;
    sourceKey: string;
    links: ProjectAppInfo["fileLinks"];
  } | null>(null);
  useEffect(() => {
    if (!supported || !projectId) return;
    let active = true;
    void transport
      .fetch<ProjectAppInfo>(`/projects/${encodeURIComponent(projectId)}/app`)
      .then(
        (info) => {
          if (active)
            setLoaded({ projectId, sourceKey, links: info.fileLinks });
        },
        () => {
          if (active) setLoaded(null);
        },
      );
    return () => {
      active = false;
    };
  }, [supported, projectId, sourceKey, transport]);
  return supported &&
    file?.path &&
    loaded &&
    loaded.projectId === projectId &&
    loaded.sourceKey === sourceKey &&
    loaded.links
    ? projectFileLink(loaded.links, file.path)
    : null;
}

interface OwnedFile {
  projectId: string;
  path: string | null;
}

/** Ownership by path spelling alone. */
function resolveFile(
  target: { projectId: string; path: string },
  runtime: ReturnType<typeof useCurrentSourceRuntime>,
): OwnedFile | null {
  if (isHomeRelativePath(target.path)) return null;
  if (!isAbsoluteLikePath(target.path))
    return isUrlProjectId(target.projectId)
      ? {
          projectId: target.projectId,
          path: normalizeRelativePath(
            target.path,
            getProjectPath(target.projectId),
          ),
        }
      : null;
  const owner =
    owningProject(target.path, [
      ...runtime.summary.getSnapshot().projects.entities.values(),
    ]) ??
    (isUrlProjectId(target.projectId)
      ? { id: target.projectId, path: fromUrlProjectId(target.projectId) }
      : undefined);
  return owner
    ? {
        projectId: owner.id,
        path: getProjectRelativePath(target.path, owner.path),
      }
    : null;
}
