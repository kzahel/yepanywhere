import type { RefObject } from "react";
import { useI18n } from "../i18n";
import {
  crumbProjectPath,
  type locationCrumbs,
  type ProjectAppRepoLocation,
} from "../lib/projectAppFrameLocation";
import { ProjectAppGlyph } from "./ProjectAppGlyph";
import type {
  SourceContextMenuAction,
  SourceContextMenuController,
} from "./SourceContextMenu";
import { Button, IconButton } from "./ui/Button";
import actions from "./ViewerWindowActions.module.css";
import styles from "./ProjectAppViewer.module.css";

/** The shown page's path as crumbs, and actions on its project file. */
export function ProjectAppLocationTrail({
  crumbs,
  crumbsRef,
  repoLocation,
  pathMenu,
  pathActions,
  onCopyPath,
  onOpenPath,
}: {
  crumbs: ReturnType<typeof locationCrumbs>;
  crumbsRef: RefObject<HTMLElement | null>;
  repoLocation: ProjectAppRepoLocation | null;
  pathMenu: SourceContextMenuController;
  pathActions: (path: string) => SourceContextMenuAction[];
  onCopyPath: (path: string) => void;
  onOpenPath: (path: string) => void;
}) {
  const { t } = useI18n();
  return (
    <>
      {crumbs.length > 0 && (
        <nav
          ref={crumbsRef}
          className={styles.crumbs}
          aria-label={t("projectAppLocation")}
        >
          {/* The container runs right to left so a long path clips at
              its start and keeps the current page visible. */}
          <span className={styles.crumbTrail}>
            {crumbs.map((crumb) => (
              // biome-ignore lint/a11y/noStaticElementInteractions: Supplemental context action; the adjacent Path actions button provides keyboard access.
              <span
                key={crumb.path}
                onContextMenu={(event) => {
                  if (event.shiftKey || !repoLocation) return;
                  const path = crumbProjectPath(crumb, repoLocation);
                  if (path === null) return;
                  event.preventDefault();
                  event.stopPropagation();
                  pathMenu.openAt(
                    event.clientX,
                    event.clientY,
                    null,
                    pathActions(path),
                  );
                }}
              >
                <span className={styles.crumbSeparator}>/</span>
                {crumb.current ? (
                  <span aria-current="page">{crumb.label}</span>
                ) : (
                  <Button
                    variant="link"
                    title={crumb.path}
                    onClick={() => onOpenPath(crumb.path)}
                  >
                    {crumb.label}
                  </Button>
                )}
              </span>
            ))}
          </span>
        </nav>
      )}
      {repoLocation && (
        <div className={`${actions.actions} ${styles.pathActions}`}>
          <IconButton
            className={styles.copyPath}
            label={t("fileLinkMenuCopyProjectRelativePath")}
            onClick={() => onCopyPath(repoLocation.path)}
          >
            <ProjectAppGlyph path="M9 9h11v12H9zM15 9V3H3v12h6" />
          </IconButton>
          <IconButton
            label={t("projectPathActions")}
            onClick={(event) =>
              pathMenu.openFromButton(event, pathActions(repoLocation.path))
            }
          >
            ⋯
          </IconButton>
        </div>
      )}
    </>
  );
}
