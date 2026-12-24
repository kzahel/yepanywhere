import type { FileContentResponse } from "@yep-anywhere/shared";
import type { MouseEventHandler, ReactNode, RefObject } from "react";
import { usePublicShareContext } from "../contexts/PublicShareContext";
import type { useFileVersionControl } from "../hooks/useFileVersionControl";
import { useI18n } from "../i18n";
import {
  getContentEndLine,
  getContentStartLine,
} from "../lib/fileViewerContent";
import type { FileViewerSource } from "../lib/fileViewerTypes";
import { formatFileSize } from "../lib/formatFileSize";
import { BackArrowIcon } from "./BackArrowIcon";
import { FileRevisionLink } from "./FileRevisionLink";
import viewerStyles from "./FileViewer.module.css";
import { FileViewerPathBreadcrumbs } from "./FileViewerPathBreadcrumbs";
import { IconButton } from "./ui/Button";

/**
 * A file viewer's header: back button, path, revision and size, above the
 * action row passed as children. The viewer measures the four refs to decide
 * whether the window actions fit on the first row.
 */
export function FileViewerHeader({
  setFileHeaderElement,
  fileHeaderContextRef,
  fileHeaderProvenanceRef,
  fileHeaderPathMeasureRef,
  windowActionsOnTop,
  windowActions,
  headerLeading,
  onBack,
  projectId,
  filePath,
  displayPath,
  requestPath,
  projectPath,
  listFolder,
  onOpenFile,
  initialFolder,
  handlePathContextMenu,
  fileVersionControl,
  fileData,
  lineCount,
  diffActive,
  children,
}: {
  setFileHeaderElement: (element: HTMLDivElement | null) => void;
  fileHeaderContextRef: RefObject<HTMLDivElement | null>;
  fileHeaderProvenanceRef: RefObject<HTMLDivElement | null>;
  fileHeaderPathMeasureRef: RefObject<HTMLSpanElement | null>;
  windowActionsOnTop: boolean;
  windowActions: ReactNode;
  headerLeading?: ReactNode;
  onBack?: () => void;
  projectId: string;
  filePath: string;
  displayPath: string;
  /** The path to name when asking the server for a segment's folder. */
  requestPath: string;
  projectPath: string | null;
  listFolder: FileViewerSource["listFolder"];
  onOpenFile: (filePath: string) => void;
  initialFolder?: string;
  handlePathContextMenu: MouseEventHandler;
  fileVersionControl: ReturnType<typeof useFileVersionControl>;
  fileData: FileContentResponse | null;
  lineCount: number;
  diffActive: boolean;
  children: ReactNode;
}) {
  const { t } = useI18n();
  const publicShareContext = usePublicShareContext();
  const metadata = fileData?.metadata;
  const content = fileData?.content;
  return (
    <div
      ref={setFileHeaderElement}
      className={`${viewerStyles.fileViewerHeader} ${viewerStyles.header}`}
      data-file-viewer-header
      data-window-actions-top={windowActionsOnTop || undefined}
    >
      <span className={viewerStyles.measurement} aria-hidden="true">
        <span
          ref={fileHeaderPathMeasureRef}
          className={`${viewerStyles.path} ${viewerStyles.pathMeasure}`}
        >
          {displayPath}
        </span>
      </span>
      <div className={viewerStyles.identityRow}>
        <div ref={fileHeaderContextRef} className={viewerStyles.context}>
          {headerLeading}
          {onBack && (
            <IconButton
              size="small"
              className={viewerStyles.backButton}
              onClick={onBack}
              label={t("actionBack")}
            >
              <BackArrowIcon />
            </IconButton>
          )}
        </div>
        <div className={viewerStyles.info}>
          {/* biome-ignore lint/a11y/noStaticElementInteractions: right-click on the name or a separator opens the file action menu; folder segments own their own clicks and menus */}
          <span
            className={viewerStyles.path}
            data-file-viewer-path=""
            title={filePath}
            onContextMenu={handlePathContextMenu}
          >
            <FileViewerPathBreadcrumbs
              projectId={projectId}
              displayPath={displayPath}
              requestPath={requestPath}
              projectPath={projectPath}
              listFolder={publicShareContext === null ? listFolder : undefined}
              onOpenFile={onOpenFile}
              initialFolder={initialFolder}
            />
          </span>
          <div
            ref={fileHeaderProvenanceRef}
            className={viewerStyles.provenanceRow}
          >
            {publicShareContext === null && fileVersionControl.relativePath && (
              <FileRevisionLink
                projectId={projectId}
                path={fileVersionControl.relativePath}
                origPath={fileVersionControl.worktreeFile?.origPath}
                dirtyLabel={t("fileRevisionDirty" as never)}
                uncommittedLabel={t("fileRevisionUncommitted" as never)}
              />
            )}
            <span className={viewerStyles.fileViewerMeta} data-file-viewer-meta>
              {metadata ? formatFileSize(metadata.size) : ""}
              {!diffActive && metadata?.isText && content !== undefined && (
                <>
                  {" \u2022 "}
                  {fileData?.contentTruncated
                    ? `lines ${getContentStartLine(fileData)}-${getContentEndLine(fileData)}${
                        fileData?.contentTotalLines
                          ? ` of ${fileData.contentTotalLines}`
                          : ""
                      }`
                    : t("fileViewerLines" as never, {
                        count: lineCount,
                      })}
                </>
              )}
            </span>
          </div>
        </div>
        {windowActionsOnTop && windowActions}
      </div>
      {children}
    </div>
  );
}
