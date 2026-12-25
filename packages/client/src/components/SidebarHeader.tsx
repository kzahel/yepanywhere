import { Link } from "react-router-dom";
import { useI18n } from "../i18n";
import sidebarStyles from "./Sidebar.module.css";
import { SidebarLauncher } from "./SidebarLauncher";
import { ButtonBase, IconButton } from "./ui/Button";
import { YepAnywhereLogo } from "./YepAnywhereLogo";

interface SidebarHeaderProps {
  isDesktop: boolean;
  isCollapsed: boolean;
  newSessionHref: string;
  onToggleExpanded: (() => void) | undefined;
  onMinimize: (() => void) | undefined;
  onNavigate: () => void;
  onClose: () => void;
}

/** The brand and the controls that open, collapse, minimize or close it. */
export function SidebarHeader({
  isDesktop,
  isCollapsed,
  newSessionHref,
  onToggleExpanded,
  onMinimize,
  onNavigate,
  onClose,
}: SidebarHeaderProps) {
  const { t } = useI18n();

  return (
    <div className={sidebarStyles.sidebarHeader} data-sidebar-header>
      {isDesktop && isCollapsed ? (
        /* Desktop collapsed mode: expand from the main icon or minimize the rail. */
        <>
          {onToggleExpanded && (
            <SidebarLauncher
              label={t("actionExpandSidebar")}
              newSessionLabel={t("sidebarNewSession")}
              onActivate={onToggleExpanded}
            />
          )}
          {onMinimize && (
            <ButtonBase
              className={sidebarStyles.sidebarMinimize}
              data-sidebar-minimize
              onClick={onMinimize}
              title={t("actionMinimizeSidebar")}
              aria-label={t("actionMinimizeSidebar")}
            >
              <svg
                width="12"
                height="12"
                viewBox="0 0 12 12"
                fill="none"
                stroke="currentColor"
                strokeWidth="1.5"
                strokeLinecap="round"
                aria-hidden="true"
              >
                <line x1="2" y1="10" x2="10" y2="10" />
              </svg>
            </ButtonBase>
          )}
        </>
      ) : isDesktop ? (
        /* Desktop expanded mode: brand at the left edge, collapse toggle
               at the right edge so the control stays inside the sidebar. */
        <>
          <Link
            to={newSessionHref}
            className={`${sidebarStyles.sidebarBrand} ${sidebarStyles.sidebarBrandLink} ${sidebarStyles.brandLink}`}
            data-sidebar-brand
            data-sidebar-brand-link
            title={t("sidebarNewSession")}
          >
            <YepAnywhereLogo />
          </Link>
          {onToggleExpanded && (
            <SidebarLauncher
              className={sidebarStyles.headerToggle}
              label={t("actionToggleSidebar")}
              newSessionLabel={t("sidebarNewSession")}
              onActivate={onToggleExpanded}
            />
          )}
        </>
      ) : (
        /* Mobile mode: brand text + close button */
        <>
          <Link
            to={newSessionHref}
            className={`${sidebarStyles.sidebarBrand} ${sidebarStyles.sidebarBrandLink} ${sidebarStyles.brandLink}`}
            data-sidebar-brand
            data-sidebar-brand-link
            title={t("sidebarNewSession")}
            onClick={onNavigate}
          >
            <YepAnywhereLogo />
          </Link>
          <IconButton
            label={t("actionCloseSidebar")}
            className={sidebarStyles.sidebarClose}
            data-sidebar-close
            onClick={onClose}
          >
            <svg
              width="20"
              height="20"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="2"
              aria-hidden="true"
            >
              <line x1="18" y1="6" x2="6" y2="18" />
              <line x1="6" y1="6" x2="18" y2="18" />
            </svg>
          </IconButton>
        </>
      )}
    </div>
  );
}
