import type {
  GitDiffPreviewSkipped,
  GitFileChange,
} from "@yep-anywhere/shared";
import type { TranslationFn } from "../i18n";
import { formatBytes } from "./gitDiffPreviewContent";
import styles from "./GitStatusDiffPreview.module.css";

export function GitDiffPreviewSkippedState({
  file,
  previewSkipped,
  t,
}: {
  file: GitFileChange;
  previewSkipped: GitDiffPreviewSkipped;
  t: TranslationFn;
}) {
  return (
    <div className={styles.previewSkipped}>
      <div className={styles.previewSkippedTitle}>
        {t("gitStatusDiffPreviewSkipped")}
      </div>
      <div className={styles.previewSkippedMessage}>
        {getDiffPreviewSkippedMessage(previewSkipped, t)}
      </div>
      <dl className={styles.previewSkippedDetails}>
        <div>
          <dt>{t("gitStatusDiffPreviewSkippedPath")}</dt>
          <dd>{file.path}</dd>
        </div>
        {previewSkipped.totalBytes !== undefined && (
          <div>
            <dt>{t("gitStatusDiffPreviewSkippedSize")}</dt>
            <dd>{formatBytes(previewSkipped.totalBytes)}</dd>
          </div>
        )}
        {previewSkipped.totalChars !== undefined && (
          <div>
            <dt>{t("gitStatusDiffPreviewSkippedCharacters")}</dt>
            <dd>{previewSkipped.totalChars.toLocaleString()}</dd>
          </div>
        )}
        {previewSkipped.totalLines !== undefined && (
          <div>
            <dt>{t("gitStatusDiffPreviewSkippedLines")}</dt>
            <dd>{previewSkipped.totalLines.toLocaleString()}</dd>
          </div>
        )}
        {previewSkipped.maxLineChars !== undefined && (
          <div>
            <dt>{t("gitStatusDiffPreviewSkippedLineLength")}</dt>
            <dd>{previewSkipped.maxLineChars.toLocaleString()}</dd>
          </div>
        )}
        {previewSkipped.htmlChars !== undefined && (
          <div>
            <dt>{t("gitStatusDiffPreviewSkippedHtmlSize")}</dt>
            <dd>{previewSkipped.htmlChars.toLocaleString()}</dd>
          </div>
        )}
      </dl>
    </div>
  );
}

function getDiffPreviewSkippedMessage(
  previewSkipped: GitDiffPreviewSkipped,
  t: TranslationFn,
): string {
  switch (previewSkipped.reason) {
    case "binary":
      return t("gitStatusDiffPreviewSkippedBinary");
    case "content-too-large":
      return t("gitStatusDiffPreviewSkippedContentTooLarge");
    case "line-too-long":
      return t("gitStatusDiffPreviewSkippedLineTooLong");
    case "html-too-large":
      return t("gitStatusDiffPreviewSkippedHtmlTooLarge");
  }
}
