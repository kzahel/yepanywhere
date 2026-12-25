import { api } from "../api/client";
import type { ActingPrincipalState } from "../hooks/useActingPrincipal";
import type { MultiHostSidebarWiring } from "../hooks/useMultiHostSidebar";
import type { SidebarSwitchHost } from "../hooks/useSidebarSwitchHost";
import { useI18n } from "../i18n";
import { AgentsNavItem } from "./AgentsNavItem";
import { MultiHostSidebarControl } from "./MultiHostSidebarControl";
import { SessionAsyncQuestionsButton } from "./SessionAsyncQuestionsButton";
import {
  SidebarIcons,
  SidebarNavButton,
  SidebarNavItem,
  SidebarNavSection,
} from "./SidebarNavItem";
import type { SidebarNavVisibility } from "./sidebarNavVisibility";
import { SwitchHostMenu } from "./SwitchHostMenu";

interface SidebarNavigationProps {
  basePath: string;
  visibility: SidebarNavVisibility;
  multiHost: MultiHostSidebarWiring;
  switchHost: SidebarSwitchHost;
  actingPrincipal: ActingPrincipalState["principal"];
  sourceControlPath: string;
  projectQueueSidebarCount: number;
  onNavigate: () => void;
}

/** The sidebar's page links, and the ways out of a switched user or host. */
export function SidebarNavigation({
  basePath,
  visibility,
  multiHost,
  switchHost,
  actingPrincipal,
  sourceControlPath,
  projectQueueSidebarCount,
  onNavigate,
}: SidebarNavigationProps) {
  const { t } = useI18n();
  const {
    handleSwitchHost,
    switchHostMenu,
    handleOpenSwitchHostMenu,
    closeSwitchHostMenu,
    handlePickRecentHost,
  } = switchHost;

  const handleReturnToSuperuser = async () => {
    await api.logoutUser();
    // Acting as a different principal changes every list in the app.
    window.location.reload();
  };

  return (
    <SidebarNavSection>
      <SidebarNavItem
        to={multiHost.inboxTo}
        icon={SidebarIcons.inbox}
        label={t("sidebarInbox")}
        badge={multiHost.inboxBadge}
        accessory={
          <SessionAsyncQuestionsButton
            basePath={basePath}
            onNavigate={onNavigate}
          />
        }
        onClick={onNavigate}
        basePath={multiHost.inboxBasePath}
      />
      <SidebarNavItem
        to="/sessions"
        icon={SidebarIcons.allSessions}
        label={t("sidebarAllSessions")}
        onClick={onNavigate}
        basePath={basePath}
      />
      {visibility.media && (
        <SidebarNavItem
          to="/media"
          icon={SidebarIcons.media}
          label={t("mediaGalleryTitle")}
          onClick={onNavigate}
          basePath={basePath}
        />
      )}
      {visibility.issues && (
        <SidebarNavItem
          to="/issues"
          icon={SidebarIcons.issues}
          label={t("issuesTitle")}
          onClick={onNavigate}
          basePath={basePath}
        />
      )}
      {visibility.bangHistory && (
        <SidebarNavItem
          to="/bang-commands"
          icon={SidebarIcons.bang}
          label={t("sidebarBangCommands")}
          onClick={onNavigate}
          basePath={basePath}
        />
      )}
      <SidebarNavItem
        to="/projects"
        icon={SidebarIcons.projects}
        label={t("sidebarProjects")}
        badge={projectQueueSidebarCount}
        badgeVariant="projectQueue"
        badgeTitle={t("projectCardQueueCount", {
          count: projectQueueSidebarCount,
        })}
        onClick={onNavigate}
        basePath={basePath}
      />
      {
        <SidebarNavItem
          to={sourceControlPath}
          icon={SidebarIcons.sourceControl}
          label={t("sidebarSourceControl")}
          onClick={onNavigate}
          basePath={basePath}
        />
      }
      {visibility.devices && (
        <SidebarNavItem
          to="/devices"
          icon={SidebarIcons.emulator}
          label={t("sidebarDevices")}
          onClick={onNavigate}
          basePath={basePath}
        />
      )}
      {visibility.agents && (
        <AgentsNavItem onClick={onNavigate} basePath={basePath} />
      )}
      {visibility.routers && (
        <SidebarNavItem
          to="/routers"
          icon={SidebarIcons.router}
          label={t("sidebarRouter")}
          onClick={onNavigate}
          basePath={basePath}
        />
      )}
      <SidebarNavItem
        to="/settings"
        icon={SidebarIcons.settings}
        label={t("sidebarSettings")}
        onClick={onNavigate}
        basePath={basePath}
      />
      {/* A switched superuser sees the limited user's app; this is the way
                back that does not require finding Settings > Users. */}
      {actingPrincipal.switched && actingPrincipal.username && (
        <SidebarNavButton
          onClick={() => void handleReturnToSuperuser()}
          label={t("sidebarReturnToSuperuser", {
            username: actingPrincipal.username,
          })}
          icon={
            <svg
              width="16"
              height="16"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="2"
              strokeLinecap="round"
              strokeLinejoin="round"
              aria-hidden="true"
            >
              <path d="M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4" />
              <polyline points="16 17 21 12 16 7" />
              <line x1="21" y1="12" x2="9" y2="12" />
            </svg>
          }
        />
      )}
      {/* Relay-connected Switch Host uses nav-item markup so the mini rail stays icon-only. */}
      {multiHost.enabled && <MultiHostSidebarControl onNavigate={onNavigate} />}
      {switchHost.available && !multiHost.enabled && (
        <SidebarNavButton
          data-sidebar-switch-host
          onClick={handleSwitchHost}
          onLongPress={handleOpenSwitchHostMenu}
          label={t("sidebarSwitchHost")}
          title={
            handleOpenSwitchHostMenu ? t("sidebarSwitchHostTitle") : undefined
          }
          icon={
            <svg
              width="16"
              height="16"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="2"
              strokeLinecap="round"
              strokeLinejoin="round"
              aria-hidden="true"
            >
              <polyline points="17 1 21 5 17 9" />
              <path d="M3 11V9a4 4 0 0 1 4-4h14" />
              <polyline points="7 23 3 19 7 15" />
              <path d="M21 13v2a4 4 0 0 1-4 4H3" />
            </svg>
          }
        />
      )}
      {switchHostMenu && (
        <SwitchHostMenu
          anchor={switchHostMenu.anchor}
          hosts={switchHostMenu.hosts}
          onPick={handlePickRecentHost}
          onShowAll={handleSwitchHost}
          onClose={closeSwitchHostMenu}
        />
      )}
    </SidebarNavSection>
  );
}
