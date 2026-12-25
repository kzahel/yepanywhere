import type { ChangeEventHandler, RefObject } from "react";
import type { useComposerDraftAttachments } from "../hooks/useComposerDraftAttachments";
import { useI18n } from "../i18n";
import { formatFileSize } from "../lib/formatFileSize";
import { AttachmentChip } from "./AttachmentChip";
import actionStyles from "./ComposerActions.module.css";
import styles from "./NewSessionForm.module.css";

/**
 * The attach button and its file input. Shift-click records an audio memo;
 * a right-click or a downward swipe opens the recent uploads.
 */
export function NewSessionAttachControl({
  attachGestureRef: attachGesture,
  canRecordMemo,
  fileInputRef,
  isStarting,
  onFileSelect: handleFileSelect,
  onOpenMemo,
  onOpenRecentUploads,
}: {
  /** Owned by the form, which outlives this control while a memo is open. */
  attachGestureRef: RefObject<{ y: number; swiped: boolean }>;
  canRecordMemo: boolean;
  fileInputRef: RefObject<HTMLInputElement | null>;
  isStarting: boolean;
  onFileSelect: ChangeEventHandler<HTMLInputElement>;
  onOpenMemo: () => void;
  onOpenRecentUploads: () => void;
}) {
  const { t } = useI18n();
  return (
    <>
      <input
        ref={fileInputRef}
        type="file"
        multiple
        style={{ display: "none" }}
        onChange={handleFileSelect}
      />
      <button
        type="button"
        className={actionStyles.toolbarButton}
        onClick={(event) => {
          if (attachGesture.current.swiped) {
            attachGesture.current.swiped = false;
            return;
          }
          if (event.shiftKey && canRecordMemo) {
            onOpenMemo();
            return;
          }
          fileInputRef.current?.click();
        }}
        onContextMenu={(event) => {
          event.preventDefault();
          onOpenRecentUploads();
        }}
        onTouchStart={(event) => {
          attachGesture.current = {
            y: event.touches[0]?.clientY ?? 0,
            swiped: false,
          };
        }}
        onTouchEnd={(event) => {
          if (
            (event.changedTouches[0]?.clientY ?? 0) - attachGesture.current.y >
            25
          ) {
            attachGesture.current.swiped = true;
            onOpenRecentUploads();
          }
        }}
        title={t("composerAttachTooltip")}
        disabled={isStarting}
        aria-label={t("newSessionAttachFiles")}
      >
        <svg
          width="18"
          height="18"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth="2"
          aria-hidden="true"
        >
          <path d="M21.44 11.05l-9.19 9.19a6 6 0 0 1-8.49-8.49l9.19-9.19a4 4 0 0 1 5.66 5.66l-9.2 9.19a2 2 0 0 1-2.83-2.83l8.49-8.48" />
        </svg>
      </button>
    </>
  );
}

/** The files staged for the session, and those still uploading. */
export function NewSessionPendingFiles({
  attachments,
  cancelUpload,
  isStarting,
  removeAttachment,
  uploadProgress,
}: Pick<
  ReturnType<typeof useComposerDraftAttachments>,
  "attachments" | "cancelUpload" | "removeAttachment" | "uploadProgress"
> & { isStarting: boolean }) {
  return (
    <div className={styles.pendingFilesList}>
      {attachments.map((file) => (
        <AttachmentChip
          key={file.id}
          attachmentId={file.id}
          originalName={file.originalName}
          mimeType={file.mimeType}
          sizeLabel={formatFileSize(file.size)}
          imageWidth={file.width}
          imageHeight={file.height}
          previewUrl={file.previewUrl}
          onRemove={isStarting ? undefined : () => removeAttachment(file.id)}
        />
      ))}
      {uploadProgress.map((upload) => (
        <AttachmentChip
          key={upload.fileId}
          originalName={upload.fileName}
          mimeType={upload.mimeType}
          sizeLabel={`${upload.percent}%`}
          onRemove={isStarting ? undefined : () => cancelUpload(upload.fileId)}
        />
      ))}
    </div>
  );
}
