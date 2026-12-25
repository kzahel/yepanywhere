import { Fragment } from "react";
import { formatFileSize } from "../lib/formatFileSize";
import { AttachmentChip } from "./AttachmentChip";
import chipStyles from "./AttachmentChip.module.css";
import styles from "./MessageInput.module.css";
import { RendezAttachment } from "./RendezAttachment";

interface ComposerAttachment {
  id: string;
  originalName: string;
  path?: string;
  mimeType: string;
  size: number;
  width?: number;
  height?: number;
  previewUrl?: string;
  rendezAutoSendAt?: number | null;
  rendezPath?: string;
}

/** The message box's attachment chips and in-flight uploads. */
export function ComposerAttachmentList({
  attachments,
  uploadProgress,
  projectId,
  draftHasText,
  onRemoveAttachment,
}: {
  attachments: readonly ComposerAttachment[];
  uploadProgress: readonly {
    fileId: string;
    fileName: string;
    percent: number;
  }[];
  projectId: string | undefined;
  draftHasText: boolean;
  onRemoveAttachment: ((id: string) => void) | undefined;
}) {
  const latestRendezAttachmentId = [...attachments]
    .reverse()
    .find((attachment) => attachment.rendezAutoSendAt !== undefined)?.id;
  return (
    <div className={styles.attachmentList} data-attachment-list>
      {attachments.map((file) => {
        const chip = (
          <AttachmentChip
            key={file.id}
            attachmentId={file.id}
            originalName={file.originalName}
            path={file.path ?? file.rendezPath}
            mimeType={file.mimeType}
            sizeLabel={formatFileSize(file.size)}
            imageWidth={file.width}
            imageHeight={file.height}
            previewUrl={file.previewUrl}
            projectId={projectId}
            onRemove={
              onRemoveAttachment ? () => onRemoveAttachment(file.id) : undefined
            }
          />
        );
        return file.id === latestRendezAttachmentId ? (
          <RendezAttachment
            key={file.id}
            sendAt={file.rendezAutoSendAt ?? null}
            hasText={draftHasText}
          >
            {chip}
          </RendezAttachment>
        ) : (
          <Fragment key={file.id}>{chip}</Fragment>
        );
      })}
      {uploadProgress.map((progress) => (
        <div
          key={progress.fileId}
          className={`${chipStyles.chip} ${chipStyles.uploading}`}
        >
          <span className={chipStyles.name}>{progress.fileName}</span>
          <span className={chipStyles.progress}>{progress.percent}%</span>
        </div>
      ))}
    </div>
  );
}
