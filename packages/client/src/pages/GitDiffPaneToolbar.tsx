import type { ReactNode, RefObject } from "react";
import diffControlsStyles from "../components/DiffContextControls.module.css";
import headerStyles from "../components/ViewerHeader.module.css";
import styles from "./GitStatusDiffPreview.module.css";
import previewLayoutStyles from "./SourcePreviewLayout.module.css";

export interface DiffPaneHeader {
  title: string;
  path: string;
  actions?: ReactNode;
  revision?: ReactNode;
}

export function DiffPaneToolbar({
  title,
  path,
  actions,
  revision,
  children,
  toolbarRef,
}: DiffPaneHeader & {
  children?: ReactNode;
  toolbarRef?: RefObject<HTMLDivElement | null>;
}) {
  const directoryPath =
    path && path !== title
      ? path.endsWith(title)
        ? path.slice(0, -title.length).replace(/\/$/, "")
        : path
      : "";
  return (
    <div
      ref={toolbarRef}
      className={`${styles.paneToolbar} ${headerStyles.header}`}
      data-source-diff-toolbar
    >
      <div className={headerStyles.identity}>
        <span
          className={styles.fileIdentity}
          data-source-diff-identity
          title={path || title}
        >
          {directoryPath && (
            <>
              <span className={styles.toolbarPath} data-source-diff-path>
                {directoryPath}
              </span>
              <span className={styles.toolbarSeparator} aria-hidden="true">
                /
              </span>
            </>
          )}
          <h3 className={previewLayoutStyles.title} data-source-preview-title>
            {title}
          </h3>
        </span>
        {revision}
      </div>
      <div className={headerStyles.actions}>
        {children && (
          <div className={diffControlsStyles.buttons} data-diff-context-buttons>
            {children}
          </div>
        )}
        {actions && (
          <div
            className={styles.previewHeaderActions}
            data-source-preview-actions
          >
            {actions}
          </div>
        )}
      </div>
    </div>
  );
}
