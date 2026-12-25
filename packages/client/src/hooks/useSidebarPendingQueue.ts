import type { ProjectQueueItemSummary } from "@yep-anywhere/shared";
import { useCallback, useMemo, useState } from "react";
import type { NavigateFunction } from "react-router-dom";
import { useToastContext } from "../contexts/ToastContext";
import { useI18n } from "../i18n";
import { useKnownProjectQueueItems } from "../lib/clientSummaryStore";
import type { UseProjectQueuesResult } from "./useProjectQueues";

type SidebarPendingProjectQueueItem = ProjectQueueItemSummary & {
  target: Extract<ProjectQueueItemSummary["target"], { type: "new-session" }>;
};

function isSidebarPendingProjectQueueItem(
  item: ProjectQueueItemSummary,
): item is SidebarPendingProjectQueueItem {
  return (
    item.target.type === "new-session" &&
    (item.status === "queued" || item.status === "failed")
  );
}

/**
 * Project Queue items that will each start a new session, and what a reader
 * can do with one from the sidebar: start it now, or resume it while paused.
 */
export function useSidebarPendingQueue(
  projectQueues: Pick<
    UseProjectQueuesResult,
    "promoteNow" | "moveItemToTop" | "dispatchState"
  >,
  basePath: string,
  navigate: NavigateFunction,
  onNavigate: () => void,
) {
  const { t } = useI18n();
  const { showToast } = useToastContext();
  const knownProjectQueueItems = useKnownProjectQueueItems();
  const pendingProjectQueueItems = useMemo(
    () => knownProjectQueueItems.filter(isSidebarPendingProjectQueueItem),
    [knownProjectQueueItems],
  );
  const handlePendingProjectQueueClick = useCallback(
    async (
      event: React.MouseEvent<HTMLAnchorElement>,
      item: SidebarPendingProjectQueueItem,
    ) => {
      const targetPath = `${basePath}/projects?queueItem=${encodeURIComponent(
        item.id,
      )}`;
      const isPlainLeftClick =
        event.button === 0 &&
        !event.metaKey &&
        !event.ctrlKey &&
        !event.shiftKey &&
        !event.altKey;
      if (!isPlainLeftClick || item.status !== "queued") {
        onNavigate();
        return;
      }

      event.preventDefault();
      try {
        const result = await projectQueues.promoteNow(item.projectId, item.id);
        if (result.promoted && result.sessionId) {
          void navigate(
            `${basePath}/projects/${encodeURIComponent(
              item.projectId,
            )}/sessions/${encodeURIComponent(result.sessionId)}`,
          );
        } else {
          void navigate(targetPath);
        }
      } catch {
        void navigate(targetPath);
      }
      onNavigate();
    },
    [basePath, navigate, onNavigate, projectQueues.promoteNow],
  );
  const [resumingPendingQueueItemIds, setResumingPendingQueueItemIds] =
    useState<Set<string>>(() => new Set());
  const handleResumePendingQueueItem = useCallback(
    async (item: SidebarPendingProjectQueueItem) => {
      if (resumingPendingQueueItemIds.has(item.id)) return;
      setResumingPendingQueueItemIds((current) =>
        new Set(current).add(item.id),
      );
      try {
        await projectQueues.moveItemToTop(item.projectId, item.id);
      } catch (error) {
        showToast(
          t("sidebarPendingSessionResumeFailed", {
            message: error instanceof Error ? error.message : String(error),
          }),
          "error",
        );
      } finally {
        setResumingPendingQueueItemIds((current) => {
          const next = new Set(current);
          next.delete(item.id);
          return next;
        });
      }
    },
    [projectQueues.moveItemToTop, resumingPendingQueueItemIds, showToast, t],
  );

  return {
    pendingProjectQueueItems,
    dispatchPaused: projectQueues.dispatchState.status === "paused",
    handlePendingProjectQueueClick,
    resumingPendingQueueItemIds,
    handleResumePendingQueueItem,
  };
}

export type SidebarPendingQueue = ReturnType<typeof useSidebarPendingQueue>;
