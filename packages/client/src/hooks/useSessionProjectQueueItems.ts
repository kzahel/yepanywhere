import type { ProjectQueueItemSummary } from "@yep-anywhere/shared";
import { useMemo } from "react";
import { useI18n } from "../i18n";
import type { useActiveProjectSessionIds } from "../lib/clientSummaryStore";
import { shouldShowProjectQueueAffordance } from "../lib/projectQueueVisibility";
import type { useProjectQueues } from "./useProjectQueues";
import type { useProject } from "./useProjects";
import type { useSession } from "./useSession";

const EMPTY_PROJECT_QUEUE_ITEMS: readonly ProjectQueueItemSummary[] = [];

/**
 * The Project Queue as one session page shows it: the project's items, the
 * ones that target this session as inline transcript rows, and whether the
 * composer offers to queue for the project.
 */
export function useSessionProjectQueueItems({
  projectId,
  sessionId,
  project,
  projectQueues,
  activeProjectSessionIds,
  live: {
    status,
    processState,
    pendingInputRequest,
    sessionLiveness,
    deferredMessages,
  },
}: {
  projectId: string;
  sessionId: string;
  project: ReturnType<typeof useProject>["project"];
  projectQueues: ReturnType<typeof useProjectQueues>;
  activeProjectSessionIds: ReturnType<typeof useActiveProjectSessionIds>;
  live: ReturnType<typeof useSession>;
}) {
  const { t } = useI18n();
  const projectQueueBlockingCount = project?.projectQueueBlockingCount ?? null;
  const currentSessionBlocksProjectQueue =
    status.owner === "external" ||
    processState === "in-turn" ||
    processState === "waiting-input" ||
    pendingInputRequest !== null ||
    (sessionLiveness !== null &&
      sessionLiveness.derivedStatus !== "verified-idle") ||
    deferredMessages.length > 0;
  const projectQueueItemsForProject =
    projectQueues.queuesByProject[projectId] ?? EMPTY_PROJECT_QUEUE_ITEMS;
  const projectQueueItemCount = projectQueueItemsForProject.length;
  const inlineProjectQueueMessages = useMemo(
    () =>
      projectQueueItemsForProject.flatMap((item, index) => {
        if (
          item.target.type !== "existing-session" ||
          item.target.sessionId !== sessionId
        ) {
          return [];
        }
        return [
          {
            id: item.id,
            content:
              item.message.text ||
              item.messagePreview ||
              t("projectQueueAttachmentOnly"),
            timestamp: item.createdAt,
            status: item.status,
            projectPosition: index + 1,
            attachmentCount: item.attachmentCount,
            attachments: item.message.attachments,
            lastError: item.lastError,
            isMutating: projectQueues.mutatingItemId === item.id,
            canEdit: !item.message.stagedAttachments,
          },
        ];
      }),
    [projectQueueItemsForProject, projectQueues.mutatingItemId, sessionId, t],
  );
  const showProjectQueueAction = shouldShowProjectQueueAffordance({
    projectId,
    currentSessionId: sessionId,
    currentSessionBlocksProjectQueue,
    currentSessionHasSessionQueueBacklog: deferredMessages.length > 0,
    activeProjectSessionIds,
    projectQueueBlockingCount,
    projectQueueItemCount,
  });
  return {
    projectQueueItemsForProject,
    inlineProjectQueueMessages,
    showProjectQueueAction,
  };
}
