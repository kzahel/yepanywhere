import type { ReactNode } from "react";
import { useI18n } from "../i18n";
import sidebarStyles from "./Sidebar.module.css";
import type { SidebarNestableSession } from "./sidebarCreatedSessionNesting";
import { SidebarSectionHeader } from "./SidebarSectionHeader";
import { Button } from "./ui/Button";

interface SidebarSessionSectionProps {
  title: string;
  listId: string;
  expanded: boolean;
  onToggle: () => void;
  rows: readonly SidebarNestableSession[];
  renderRow: (session: SidebarNestableSession) => ReactNode;
  /** More rows exist than are loaded, so the count is a lower bound. */
  countIsPartial?: boolean;
  /** A limited user's section. */
  isPerson?: boolean;
  /** Duplicate-title rows folded behind a toggle after the others. */
  hidden?: {
    rows: readonly SidebarNestableSession[];
    shown: boolean;
    onToggle: () => void;
  };
}

/** One collapsible group of session rows. */
export function SidebarSessionSection({
  title,
  listId,
  expanded,
  onToggle,
  rows,
  renderRow,
  countIsPartial,
  isPerson,
  hidden,
}: SidebarSessionSectionProps) {
  const { t } = useI18n();

  return (
    <div className={sidebarStyles.sidebarSection} data-sidebar-section>
      <SidebarSectionHeader
        title={title}
        expanded={expanded}
        onToggle={onToggle}
        controlsId={listId}
        expandLabel={t("sidebarSectionExpand")}
        collapseLabel={t("sidebarSectionCollapse")}
        count={rows.length + (hidden?.rows.length ?? 0)}
        countIsPartial={countIsPartial}
        isPerson={isPerson}
      />
      {expanded && (
        <ul
          id={listId}
          className={sidebarStyles.sidebarSessionList}
          data-sidebar-session-list
        >
          {rows.map(renderRow)}
          {hidden && hidden.rows.length > 0 && (
            <li>
              <Button
                variant="ghost"
                size="small"
                onClick={hidden.onToggle}
                aria-expanded={hidden.shown}
              >
                {hidden.shown ? "−" : "+"}{" "}
                {t("sidebarHiddenDuplicateSessions", {
                  count: hidden.rows.length,
                })}
              </Button>
              {hidden.shown && (
                <ul
                  className={sidebarStyles.sidebarSessionList}
                  data-sidebar-session-list
                >
                  {hidden.rows.map(renderRow)}
                </ul>
              )}
            </li>
          )}
        </ul>
      )}
    </div>
  );
}
