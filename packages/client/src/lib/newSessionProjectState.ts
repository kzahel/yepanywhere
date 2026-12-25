import {
  type ActingPrincipal,
  SERVER_CAPABILITIES,
  serverHasCapability,
} from "@yep-anywhere/shared";
import type { VersionInfo } from "../api/client";
import type { Project } from "../types";
import type { LaunchLock } from "./limitedLaunchLock";

/**
 * Which project a New Session start or Queue would use, and whether it is
 * ready: still loading, confirmed, or detached (no project at all).
 */
export function getNewSessionProjectState({
  exactProjectMatch,
  selectedProject,
  unconfirmedProjectIds,
  newProjectPanelShown,
  normalizedProjectInput,
  projectId,
  principal,
  principalResolved,
  launchLock,
  versionInfo,
}: {
  exactProjectMatch: Project | null;
  selectedProject: Project | null | undefined;
  unconfirmedProjectIds: readonly string[];
  newProjectPanelShown: boolean;
  normalizedProjectInput: string;
  projectId: string | undefined;
  principal: ActingPrincipal;
  principalResolved: boolean;
  launchLock: LaunchLock;
  versionInfo: VersionInfo | null;
}) {
  const currentProjectSelection = exactProjectMatch ?? selectedProject ?? null;
  const projectSnapshotPending =
    currentProjectSelection !== null &&
    unconfirmedProjectIds.includes(currentProjectSelection.id);
  const projectQueueTargetProjectId =
    !projectSnapshotPending &&
    !newProjectPanelShown &&
    normalizedProjectInput &&
    currentProjectSelection
      ? currentProjectSelection.id
      : null;
  // A named project whose record has not arrived yet is neither detached nor
  // ready to start. The composer does not wait for it: typing starts at once,
  // and starting waits for the project.
  const projectPending =
    !newProjectPanelShown &&
    (projectSnapshotPending ||
      (Boolean(projectId) && currentProjectSelection === null));
  const isDetachedProject =
    !newProjectPanelShown &&
    currentProjectSelection === null &&
    !projectPending;
  const canCreateDetached =
    principalResolved &&
    (!launchLock.limited ||
      (principal.grants?.allowNoProjectSessions === true &&
        serverHasCapability(
          versionInfo,
          SERVER_CAPABILITIES.limitedUserNoProjectSessions.name,
        )));
  return {
    currentProjectSelection,
    projectSnapshotPending,
    projectQueueTargetProjectId,
    projectPending,
    isDetachedProject,
    canCreateDetached,
  };
}

export type NewSessionProjectState = ReturnType<
  typeof getNewSessionProjectState
>;
