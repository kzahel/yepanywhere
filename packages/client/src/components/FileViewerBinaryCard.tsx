import type { FileContentResponse } from "@yep-anywhere/shared";
import { useI18n } from "../i18n";
import { formatFileSize } from "../lib/formatFileSize";
import viewerStyles from "./FileViewer.module.css";
import { Button } from "./ui/Button";

/** What a file viewer shows for a file it cannot: type, size and download. */
export function FileViewerBinaryCard({
  metadata,
  canDownload,
  onDownload,
}: {
  metadata: FileContentResponse["metadata"] | undefined;
  canDownload: boolean;
  onDownload: () => void;
}) {
  const { t } = useI18n();
  return (
    <div className={viewerStyles.fileViewerBinary} data-file-viewer-binary>
      <p>{t("fileViewerBinary" as never)}</p>
      <p>
        <strong>{t("fileViewerType" as never)}</strong> {metadata?.mimeType}
      </p>
      <p>
        <strong>{t("fileViewerSize" as never)}</strong>{" "}
        {metadata ? formatFileSize(metadata.size) : ""}
      </p>
      {canDownload && (
        <Button variant="primary" onClick={onDownload}>
          {t("fileViewerDownloadFile" as never)}
        </Button>
      )}
    </div>
  );
}
