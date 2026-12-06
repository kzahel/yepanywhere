import launcherStyles from "./SidebarLauncher.module.css";
import type { ReactNode } from "react";
import { useI18n } from "../i18n";
import { useNavigationLayout } from "../layouts";
import { truncateText } from "../lib/text";
import { HostIdentityMarker } from "./HostIdentityMarker";
import {
  HostScopeDropdown,
  type HostScopeDropdownProps,
  useHostScopeEnabled,
} from "./HostScopeDropdown";
import sessionHeaderStyles from "./SessionHeader.module.css";
import { SidebarLauncher } from "./SidebarLauncher";
import { ButtonBase, IconButton } from "./ui/Button";

interface PageHeaderProps {
  title: string;
  /** Optional custom element to render instead of the default title */
  titleElement?: ReactNode;
  /** Optional action for clicking the default title text */
  onTitleClick?: () => void;
  /** Show a back button instead of sidebar toggle */
  showBack?: boolean;
  /** Callback when back button is clicked */
  onBack?: () => void;
  /** Right-aligned header actions (same row as the title) */
  actions?: ReactNode;
  /**
   * A host-scoped page: while the multi-host workspace is on, the header
   * leads its actions with the host selector, which then also carries the
   * host marker. Off, the header is unchanged.
   */
  hostScope?: HostScopeDropdownProps;
  /**
   * A page spanning every active host (the merged Inbox): the borrowed
   * host's marker would misattribute it to that one host, so none shows.
   */
  crossHost?: boolean;
}

const BackIcon = () => (
  <svg
    width="20"
    height="20"
    viewBox="0 0 24 24"
    fill="none"
    stroke="currentColor"
    strokeWidth="2"
    strokeLinecap="round"
    strokeLinejoin="round"
    aria-hidden="true"
  >
    <polyline points="15 18 9 12 15 6" />
  </svg>
);

export function PageHeader({
  title,
  titleElement,
  onTitleClick,
  showBack = false,
  onBack,
  actions,
  hostScope,
  crossHost = false,
}: PageHeaderProps) {
  const { t } = useI18n();
  const hostScopeShown = useHostScopeEnabled(hostScope !== undefined);
  const headerActions = hostScopeShown ? (
    <>
      <HostScopeDropdown {...hostScope} />
      {actions}
    </>
  ) : (
    actions
  );
  // Desktop keeps the toggle inside the sidebar itself in every display mode.
  // Read the layout here rather than trusting each page to pass it, so a page
  // header can never duplicate the sidebar's own toggle.
  const { isWideScreen, openSidebar } = useNavigationLayout();
  const handleToggle = isWideScreen ? undefined : openSidebar;
  const toggleTitle = t("actionOpenSidebar");
  const hasLeadingControl = Boolean((showBack && onBack) || handleToggle);

  return (
    <header
      className={`${sessionHeaderStyles["session-header"]}`}
      data-session-header
    >
      <div
        className={`${sessionHeaderStyles["session-header-inner"]} ${sessionHeaderStyles.row}${hasLeadingControl ? "" : ` ${sessionHeaderStyles.noLeadingControl}`}`}
        data-session-header-inner
      >
        <div
          className={`${sessionHeaderStyles["session-header-left"]}`}
          data-session-header-left
        >
          {showBack && onBack ? (
            <IconButton
              label={t("actionBack")}
              className={launcherStyles.sidebarToggle}
              data-sidebar-toggle
              size="large"
              onClick={onBack}
            >
              <BackIcon />
            </IconButton>
          ) : (
            handleToggle && (
              <SidebarLauncher
                label={toggleTitle}
                newSessionLabel={t("sidebarNewSession")}
                onActivate={handleToggle}
              />
            )
          )}
          {hostScopeShown || crossHost ? null : <HostIdentityMarker />}
          {titleElement ??
            (onTitleClick ? (
              <ButtonBase
                className={`${sessionHeaderStyles["session-title"]}`}
                data-session-title
                onClick={onTitleClick}
                title={title.length > 60 ? title : undefined}
              >
                {truncateText(title)}
              </ButtonBase>
            ) : (
              <span
                className={`${sessionHeaderStyles["session-title"]}`}
                data-session-title
                title={title.length > 60 ? title : undefined}
              >
                {truncateText(title)}
              </span>
            ))}
        </div>
        {headerActions && (
          <div
            className={`${sessionHeaderStyles["session-header-actions"]}`}
            data-session-header-actions
          >
            {headerActions}
          </div>
        )}
      </div>
    </header>
  );
}
