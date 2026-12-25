import { attentionInputType } from "@yep-anywhere/shared/transcript/yaAskBlocks";
import styles from "./MultiHostSidebarRecent.module.css";
import sidebarStyles from "./Sidebar.module.css";
import { useMemo, useState } from "react";
import { Link, useLocation } from "react-router-dom";
import { useMultiHostWorkspace } from "../contexts/MultiHostWorkspaceContext";
import { useDocumentVisible } from "../hooks/useDocumentVisible";
import { useOptionalRemoteConnection } from "../contexts/RemoteConnectionContext";
import {
  useMultiHostRecentSources,
  useRetainedBackgroundRecent,
} from "../hooks/useMultiHostInboxSources";
import {
  type MultiHostRecentScope,
  recordLastActiveWorkspaceHost,
  useMultiHostRecentScope,
} from "../hooks/useMultiHostWorkspaceUi";
import { useI18n } from "../i18n";
import {
  mergeMultiHostRecentSessions,
  multiHostSessionPath,
} from "../lib/multiHostInbox";
import type { MultiHostWorkspaceHostState } from "../lib/multiHostWorkspace";
import { relayRouteHostState } from "../lib/relayRouteHost";
import { isMultiHostInboxPath } from "../lib/remoteRoutePaths";
import { getSessionDisplayTitle } from "../utils";
import { MultiHostHostMarker } from "./MultiHostHostMarker";
import { SidebarSectionHeader } from "./SidebarSectionHeader";
import { ThinkingIndicator } from "./ThinkingIndicator";
import { SegmentedControl } from "./ui/SegmentedControl";

const NO_HOSTS: readonly MultiHostWorkspaceHostState[] = [];
const LIST_ID = "sidebar-multi-host-recent-list";

/**
 * The sidebar Recent scope while the multi-host workspace is on. `All
 * active hosts` merges each live host's last-24-hours sessions, keyed by
 * source and session id, keeping a bounded Recent feed live for each host
 * that is not the route's own while the list is expanded and on screen;
 * `Current host` leaves the sidebar's own list.
 */
export function MultiHostSidebarRecent({
  currentSessionId,
  onNavigate,
  visible = true,
}: {
  currentSessionId?: string;
  onNavigate: () => void;
  /** The sidebar is shown (not a collapsed desktop rail). */
  visible?: boolean;
}) {
  const { t } = useI18n();
  const { snapshot } = useMultiHostWorkspace();
  const { pathname } = useLocation();
  const currentHostId = useOptionalRemoteConnection()?.currentHostId ?? null;
  const [scope, setScope] = useMultiHostRecentScope(
    isMultiHostInboxPath(pathname),
  );
  const [expanded, setExpanded] = useState(true);
  const hosts = scope === "all" ? snapshot.hosts : NO_HOSTS;
  // Background feeds fetch only while the merged list can be seen.
  const documentVisible = useDocumentVisible();
  useRetainedBackgroundRecent(
    expanded && visible && documentVisible ? hosts : NO_HOSTS,
  );
  const sources = useMultiHostRecentSources(hosts);
  const sessions = useMemo(
    () => mergeMultiHostRecentSessions(sources),
    [sources],
  );

  return (
    <div
      className={sidebarStyles.sidebarSection}
      data-sidebar-section
      data-multi-host-recent={scope}
    >
      <SegmentedControl<MultiHostRecentScope>
        size="small"
        layout="fill"
        className={styles.scope}
        aria-label={t("multiHostSidebarRecentScope")}
        value={scope}
        onChange={setScope}
        options={[
          { value: "all", label: t("multiHostSidebarRecentAll") },
          { value: "current", label: t("multiHostSidebarRecentCurrent") },
        ]}
      />
      {scope === "all" && (
        <>
          <SidebarSectionHeader
            title={t("sidebarSectionLast24Hours")}
            expanded={expanded}
            onToggle={() => setExpanded((shown) => !shown)}
            controlsId={LIST_ID}
            expandLabel={t("sidebarSectionExpand")}
            collapseLabel={t("sidebarSectionCollapse")}
            count={sessions.length}
          />
          {expanded &&
            (sessions.length > 0 ? (
              <ul id={LIST_ID} className={sidebarStyles.sidebarSessionList}>
                {sessions.map((session) => {
                  const { record } = session;
                  const isCurrent =
                    session.hostId === currentHostId &&
                    session.sessionId === currentSessionId;
                  return (
                    <li
                      key={session.key}
                      data-session-unread={record.hasUnread || undefined}
                    >
                      <Link
                        to={multiHostSessionPath(
                          session.relayUsername,
                          session.projectId,
                          session.sessionId,
                        )}
                        state={relayRouteHostState(session.hostId)}
                        className={`${styles.row} ${isCurrent ? styles.current : ""}`}
                        aria-current={isCurrent ? "page" : undefined}
                        data-multi-host-recent-row={session.key}
                        onClick={() => {
                          recordLastActiveWorkspaceHost(session.hostId);
                          onNavigate();
                        }}
                      >
                        <MultiHostHostMarker
                          icon={session.hostIcon}
                          displayName={session.hostDisplayName}
                        />
                        <span className={styles.title}>
                          {getSessionDisplayTitle(record)}
                        </span>
                        {attentionInputType(record) ? (
                          <span
                            className={styles.attentionDot}
                            role="img"
                            aria-label={t("multiHostSidebarNeedsInput")}
                          />
                        ) : record.activity === "in-turn" &&
                          !record.activityInferredFromInboxTier ? (
                          <ThinkingIndicator />
                        ) : null}
                      </Link>
                    </li>
                  );
                })}
              </ul>
            ) : (
              <p id={LIST_ID} className={styles.empty}>
                {t("multiHostSidebarRecentEmpty")}
              </p>
            ))}
        </>
      )}
    </div>
  );
}
