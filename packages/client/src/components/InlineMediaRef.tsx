import type { ToolResultMediaRejectionReason } from "@yep-anywhere/shared";
import type { MouseEventHandler, ReactNode } from "react";
import { useI18n, type MessageKey } from "../i18n";
import { FilePathCopyButton } from "./FilePathLink";
import { Button, IconButton } from "./ui/Button";
import styles from "./InlineMediaRef.module.css";

export const toolResultMediaRejectionKeys: Record<
  ToolResultMediaRejectionReason,
  MessageKey
> = {
  "invalid-image-data": "toolResultMediaInvalidImageData",
  "source-unavailable": "toolResultMediaSourceUnavailable",
  "storage-unavailable": "toolResultMediaStorageUnavailable",
  "too-large": "toolResultMediaTooLarge",
  "unsupported-media": "toolResultMediaUnsupportedMedia",
};

interface InlineMediaToggleProps {
  expanded: boolean;
  label: string;
  onToggle: () => void;
}

export function InlineMediaToggle({
  expanded,
  label,
  onToggle,
}: InlineMediaToggleProps) {
  return (
    <IconButton
      variant="outline"
      size="dense"
      aria-expanded={expanded}
      label={label}
      onClick={(event) => {
        event.stopPropagation();
        onToggle();
      }}
    >
      {expanded ? "−" : "+"}
    </IconButton>
  );
}

interface InlineMediaRefProps {
  label: ReactNode;
  galleryId?: string;
  ariaLabel?: string;
  mediaType: "image" | "video";
  dimensions?: string | null;
  sizeLabel?: string;
  copyPath?: string;
  unavailableReason?: string;
  expanded?: boolean;
  onToggle?: () => void;
  onOpen?: () => void;
  onContextMenu?: MouseEventHandler<HTMLElement>;
}

export function InlineMediaRef({
  label,
  galleryId,
  ariaLabel,
  mediaType,
  dimensions,
  sizeLabel,
  copyPath,
  unavailableReason,
  expanded = false,
  onToggle,
  onOpen,
  onContextMenu,
}: InlineMediaRefProps) {
  const { t } = useI18n();
  const typeLabel = t(
    mediaType === "image" ? "toolResultMediaImage" : "toolResultMediaVideo",
  );
  return (
    <span className={styles.group} title={unavailableReason}>
      {!unavailableReason && onToggle && (
        <InlineMediaToggle
          expanded={expanded}
          label={t(
            mediaType === "image"
              ? expanded
                ? "toolResultMediaCollapse"
                : "toolResultMediaExpand"
              : expanded
                ? "inlineMediaCollapseVideo"
                : "inlineMediaExpandVideo",
          )}
          onToggle={onToggle}
        />
      )}
      {onOpen && !unavailableReason ? (
        <Button
          variant="link"
          data-transcript-media-id={galleryId}
          aria-label={ariaLabel}
          textFlow="wrap"
          className={styles.label}
          onClick={(event) => {
            event.stopPropagation();
            onOpen();
          }}
          onContextMenu={onContextMenu}
        >
          {label}
        </Button>
      ) : (
        <span className={styles.muted}>{label}</span>
      )}
      <span className={styles.muted}>({typeLabel})</span>
      {dimensions && <span className={styles.muted}>{dimensions}</span>}
      {sizeLabel && <span className={styles.muted}>{sizeLabel}</span>}
      {unavailableReason && (
        <span className={styles.muted}>
          ({t("toolResultMediaUnavailable")})
        </span>
      )}
      {copyPath && <FilePathCopyButton filePath={copyPath} />}
    </span>
  );
}
