import { toolRowStatusClasses } from "./toolRowStatusClasses";
import timelineStyles from "../TranscriptTimeline.module.css";
import rowsStyles from "./ToolCallRow.module.css";
import toolLabelStyles from "../ToolLabel.module.css";
import type {
  StoredToolResultMedia,
  ToolResultMedia,
} from "@yep-anywhere/shared";
import {
  type CSSProperties,
  useCallback,
  useMemo,
  useRef,
  useState,
} from "react";
import { usePublicShareContext } from "../../contexts/PublicShareContext";
import { useRememberedDisclosureState } from "../../contexts/RememberedDisclosureStateContext";
import {
  useOptionalSessionMetadata,
  useSessionMetadata,
} from "../../contexts/SessionMetadataContext";
import { useCurrentSourceRuntime } from "../../contexts/SourceRuntimeContext";
import { useInlineMedia } from "../../hooks/useInlineMedia";
import { useRemoteImage } from "../../hooks/useRemoteImage";
import { useI18n } from "../../i18n";
import type { ToolCallItem } from "@yep-anywhere/shared/transcript/items";
import { THUMB_WIDTH } from "../../lib/inlineThumbLoader";
import { thumbnailApiPath } from "../../lib/localMediaSource";
import { useImageResourceActions } from "../ImageResourceActions";
import {
  fetchLocalMediaBlob,
  LocalMediaModal,
  type LocalMediaSource,
} from "../LocalMediaModal";
import {
  InlineMediaRef,
  toolResultMediaRejectionKeys,
} from "../InlineMediaRef";
import { useSessionMediaGallery } from "../../contexts/sessionMediaGallery";
import { transcriptStoredMediaId } from "../../lib/sessionTranscriptMedia";
import { publicShareMediaSource } from "../../lib/publicShareMedia";
import { getProjectRelativePath } from "../../lib/text";
import { Banner } from "../ui/Banner";
import { ButtonBase } from "../ui/Button";
import styles from "./ToolResultMediaRows.module.css";

interface ToolResultMediaRowsProps {
  displayName: string;
  media: ToolResultMedia[];
  sourcePath?: string;
  status: ToolCallItem["status"];
}

type MediaPreviewStyle = CSSProperties & {
  "--tool-result-media-aspect-ratio": string;
  "--tool-result-media-max-width": string;
};

export function ToolResultMediaRows({
  displayName,
  media,
  sourcePath,
  status,
}: ToolResultMediaRowsProps) {
  return (
    <div className={styles.root}>
      {media.map((item, index) => (
        <ToolResultMediaRow
          key={item.state === "stored" ? item.id : `${item.reason}-${index}`}
          displayName={displayName}
          index={index}
          media={item}
          sourcePath={sourcePath}
          status={status}
        />
      ))}
    </div>
  );
}

function ToolResultMediaRow({
  displayName,
  index,
  media,
  sourcePath,
  status,
}: {
  displayName: string;
  index: number;
  media: ToolResultMedia;
  sourcePath?: string;
  status: ToolCallItem["status"];
}) {
  const { inlineMediaExpandedByDefault, inlinePlayersExpandedByDefault } =
    useInlineMedia();
  const projectPath = useOptionalSessionMetadata()?.files.projectPath;
  const copyPath = sourcePath
    ? (getProjectRelativePath(sourcePath, projectPath) ?? sourcePath)
    : undefined;
  const { t } = useI18n();
  const filename =
    media.filename || t("toolResultMediaUnnamed", { number: index + 1 });

  if (media.state === "rejected") {
    return (
      <div
        className={`${rowsStyles.toolRow} ${timelineStyles.timelineItem} ${toolRowStatusClasses[status] ?? ""} ${styles.row} ${styles.rejected}`}
        data-tool-row
        data-timeline-item
        data-tool-status={status}
      >
        <div className={styles.rowHeader}>
          <span className={toolLabelStyles.toolName} data-tool-name>
            {displayName}
          </span>
          <span className={styles.summary} data-tool-summary>
            <InlineMediaRef
              label={filename}
              mediaType={
                media.claimedMimeType?.startsWith("video/") ? "video" : "image"
              }
              unavailableReason={t(toolResultMediaRejectionKeys[media.reason])}
              copyPath={copyPath}
            />
          </span>
        </div>
      </div>
    );
  }

  return (
    <StoredToolResultMediaRow
      displayName={displayName}
      filename={filename}
      copyPath={copyPath}
      initialExpanded={
        media.mimeType.startsWith("video/")
          ? inlinePlayersExpandedByDefault
          : inlineMediaExpandedByDefault
      }
      media={media}
      sourcePath={sourcePath}
      status={status}
    />
  );
}

function StoredToolResultMediaRow({
  displayName,
  filename,
  initialExpanded,
  copyPath,
  media,
  sourcePath,
  status,
}: {
  displayName: string;
  filename: string;
  initialExpanded: boolean;
  copyPath?: string;
  media: StoredToolResultMedia;
  sourcePath?: string;
  status: ToolCallItem["status"];
}) {
  const { projectId, sessionId } = useSessionMetadata();
  const publicShare = usePublicShareContext();
  const transport = useCurrentSourceRuntime().transport;
  const { t } = useI18n();
  const [expanded, setExpanded] = useRememberedDisclosureState(
    media.toolCallId,
    `media-preview:${media.id}`,
    initialExpanded,
  );
  const [modalOpen, setModalOpen] = useState(false);
  const apiPath = `/api/projects/${encodeURIComponent(projectId)}/sessions/${encodeURIComponent(sessionId)}/media/${encodeURIComponent(media.id)}`;
  const mediaSource = useMemo<LocalMediaSource>(
    () =>
      publicShare && sourcePath
        ? publicShareMediaSource(publicShare, { filePath: sourcePath })
        : { buildApiPath: () => apiPath },
    [apiPath, publicShare, sourcePath],
  );
  const loadBlob = useCallback(
    () => fetchLocalMediaBlob(filename, mediaSource, "inline", transport),
    [filename, mediaSource, transport],
  );
  const openSessionMedia = useSessionMediaGallery();
  const galleryId = transcriptStoredMediaId(media.id);
  const openViewer = useCallback(() => {
    if (!openSessionMedia?.(galleryId, { mediaSource })) setModalOpen(true);
  }, [galleryId, mediaSource, openSessionMedia]);
  const imageActions = useImageResourceActions({
    fileName: filename,
    filePath: sourcePath,
    loadBlob,
    onOpen: openViewer,
  });

  const isVideo = media.mimeType.startsWith("video/");
  const frameRef = useRef<HTMLDivElement>(null);
  const preview = useRemoteImage(apiPath, expanded, loadBlob, {
    apiPath: thumbnailApiPath(
      filename,
      mediaSource,
      undefined,
      isVideo ? "video" : "image",
    ),
    width: THUMB_WIDTH.inline,
    frameRef,
  });
  const dimensions =
    media.width && media.height ? `${media.width}×${media.height}` : null;
  const previewStyle: MediaPreviewStyle = {
    "--tool-result-media-aspect-ratio":
      media.width && media.height
        ? `${media.width} / ${media.height}`
        : "16 / 9",
    "--tool-result-media-max-width": media.width
      ? `${Math.min(media.width, 720)}px`
      : "720px",
  };

  return (
    <div
      ref={frameRef}
      className={`${rowsStyles.toolRow} ${timelineStyles.timelineItem} ${toolRowStatusClasses[status] ?? ""} ${styles.row}`}
      data-tool-row
      data-timeline-item
      data-tool-status={status}
    >
      <div className={styles.rowHeader}>
        <span className={toolLabelStyles.toolName} data-tool-name>
          {displayName}
        </span>
        <span className={styles.summary} data-tool-summary>
          <InlineMediaRef
            galleryId={galleryId}
            label={filename}
            mediaType={isVideo ? "video" : "image"}
            copyPath={copyPath}
            dimensions={dimensions}
            expanded={expanded}
            onToggle={() => setExpanded((current) => !current)}
            onOpen={openViewer}
            onContextMenu={isVideo ? undefined : imageActions.handleContextMenu}
          />
        </span>
      </div>

      {expanded && (
        <div className={styles.preview} style={previewStyle}>
          {!preview.url && !preview.error && (
            <span className={styles.loading}>
              {t("toolResultMediaLoading")}
            </span>
          )}
          {preview.error && (
            <Banner tone="error" compact className={styles.error}>
              {t("toolResultMediaLoadFailed")}
            </Banner>
          )}
          {preview.url &&
            (isVideo ? (
              // biome-ignore lint/a11y/useMediaCaption: generated tool output has no captions
              <video
                className={styles.imageButton}
                src={preview.url}
                controls
                playsInline
                preload="metadata"
                aria-label={t("toolResultMediaAlt", { filename })}
              />
            ) : (
              <ButtonBase
                className={styles.imageButton}
                onClick={openViewer}
                onContextMenu={imageActions.handleContextMenu}
                aria-label={t("toolResultMediaOpen", { filename })}
              >
                <img
                  src={preview.url}
                  alt={t("toolResultMediaAlt", { filename })}
                  width={media.width}
                  height={media.height}
                />
              </ButtonBase>
            ))}
        </div>
      )}

      {modalOpen && (
        <LocalMediaModal
          path={filename}
          filePath={sourcePath ?? null}
          mediaType={isVideo ? "video" : "image"}
          mediaSource={mediaSource}
          onClose={() => setModalOpen(false)}
        />
      )}
      {imageActions.contextMenuElement}
    </div>
  );
}

export { getToolResultImageSourcePath } from "../../lib/sessionTranscriptMedia";
