import { Link } from "react-router-dom";
import type { SidebarPendingQueue } from "../hooks/useSidebarPendingQueue";
import { useI18n } from "../i18n";
import { CompactResumeButton } from "./CompactResumeButton";
import sidebarStyles from "./Sidebar.module.css";
import { SidebarSectionHeader } from "./SidebarSectionHeader";

interface SidebarPendingQueueSectionProps {
  pendingQueue: SidebarPendingQueue;
  expanded: boolean;
  onToggle: () => void;
  basePath: string;
  projectNameById: ReadonlyMap<string, string>;
}

/** Sessions the Project Queue has yet to start. */
export function SidebarPendingQueueSection({
  pendingQueue,
  expanded,
  onToggle,
  basePath,
  projectNameById,
}: SidebarPendingQueueSectionProps) {
  const { t } = useI18n();
  const {
    pendingProjectQueueItems,
    dispatchPaused,
    handlePendingProjectQueueClick,
    resumingPendingQueueItemIds,
    handleResumePendingQueueItem,
  } = pendingQueue;

  return (
    <div className={sidebarStyles.sidebarSection} data-sidebar-section>
      <SidebarSectionHeader
        title={t("sidebarSectionPendingSessions")}
        expanded={expanded}
        onToggle={onToggle}
        controlsId="sidebar-project-queue-list"
        expandLabel={t("sidebarSectionExpand")}
        collapseLabel={t("sidebarSectionCollapse")}
      />
      {expanded && (
        <ul
          id="sidebar-project-queue-list"
          className={sidebarStyles.sidebarProjectQueueList}
          data-sidebar-project-queue-list
        >
          {pendingProjectQueueItems.map((item) => {
            const itemTitle =
              item.target.title ||
              item.messagePreview ||
              t("projectQueueTargetNewSession");
            const projectName =
              projectNameById.get(item.projectId) ??
              t("projectQueueUnknownProject");
            return (
              <li key={item.id} className={sidebarStyles.pendingQueueRow}>
                <Link
                  to={`${basePath}/projects?queueItem=${encodeURIComponent(
                    item.id,
                  )}`}
                  className={`${sidebarStyles.sidebarProjectQueueItem} ${item.status === "failed" ? sidebarStyles.sidebarProjectQueueItemFailed : ""} ${sidebarStyles.pendingQueueLink}`}
                  data-sidebar-project-queue-item
                  onClick={(event) =>
                    void handlePendingProjectQueueClick(event, item)
                  }
                  title={itemTitle}
                >
                  <span
                    className={sidebarStyles.sidebarProjectQueueItemMain}
                    data-sidebar-project-queue-item__main
                  >
                    <span
                      className={sidebarStyles.sidebarProjectQueueItemTitle}
                      data-sidebar-project-queue-item__title
                    >
                      {itemTitle}
                    </span>
                    <span
                      className={sidebarStyles.sidebarProjectQueueItemProject}
                      data-sidebar-project-queue-item__project
                    >
                      {projectName}
                    </span>
                  </span>
                  <span
                    className={sidebarStyles.sidebarProjectQueueItemStatus}
                    data-sidebar-project-queue-item__status
                  >
                    {item.status === "failed"
                      ? t("projectQueueStatusFailed")
                      : t("projectQueueStatusQueued")}
                  </span>
                </Link>
                {item.status === "queued" && dispatchPaused && (
                  <CompactResumeButton
                    label={t("sidebarSessionResume")}
                    title={t("sidebarPendingSessionResumeTitle")}
                    pending={resumingPendingQueueItemIds.has(item.id)}
                    onResume={() => handleResumePendingQueueItem(item)}
                  />
                )}
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
}
