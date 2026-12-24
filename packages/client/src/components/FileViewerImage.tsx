import type { MouseEventHandler } from "react";
import { useI18n } from "../i18n";
import viewerStyles from "./FileViewer.module.css";

/** An image file, linking to the same image in a tab of its own. */
export function FileViewerImage({
  fileName,
  imageUrl,
  imageLinkUrl,
  onContextMenu,
}: {
  fileName: string;
  /** Null while the bytes are still being fetched. */
  imageUrl: string | null | undefined;
  imageLinkUrl: string | null | undefined;
  onContextMenu: MouseEventHandler<HTMLAnchorElement>;
}) {
  const { t } = useI18n();
  const openImageInNewTabLabel = t("fileViewerOpenImageNewTab" as never);
  return (
    <div className={viewerStyles.fileViewerImage} data-file-viewer-image>
      {imageUrl && imageLinkUrl ? (
        <a
          className={viewerStyles.fileViewerImageLink}
          data-file-viewer-image-link
          href={imageLinkUrl}
          target="_blank"
          rel="noopener noreferrer"
          title={openImageInNewTabLabel}
          aria-label={openImageInNewTabLabel}
          onContextMenu={onContextMenu}
        >
          <img src={imageUrl} alt={fileName} />
        </a>
      ) : (
        <div
          className={viewerStyles.fileViewerLoading}
          data-file-viewer-loading
        >
          {t("fileViewerLoading" as never, { name: fileName })}
        </div>
      )}
    </div>
  );
}
