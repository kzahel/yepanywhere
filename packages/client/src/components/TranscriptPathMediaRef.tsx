import { useCallback, useMemo, useRef, useState } from "react";
import { usePublicShareContext } from "../contexts/PublicShareContext";
import { useSessionMediaGallery } from "../contexts/sessionMediaGallery";
import { useCurrentSourceRuntime } from "../contexts/SourceRuntimeContext";
import { useInlineMedia } from "../hooks/useInlineMedia";
import { useRemoteImage } from "../hooks/useRemoteImage";
import { useI18n } from "../i18n";
import { THUMB_WIDTH } from "../lib/inlineThumbLoader";
import { thumbnailApiPath } from "../lib/localMediaSource";
import { getPathBasename, getProjectRelativePath } from "../lib/text";
import { publicShareMediaSource } from "../lib/publicShareMedia";
import { InlineMediaRef } from "./InlineMediaRef";
import { useImageResourceActions } from "./ImageResourceActions";
import {
  fetchLocalMediaBlob,
  LocalMediaModal,
  useLocalFileScope,
} from "./LocalMediaModal";
import { ButtonBase } from "./ui/Button";
import styles from "./TranscriptPathMediaRef.module.css";

export function TranscriptPathMediaRef({
  path,
  label = getPathBasename(path),
  galleryId,
  mediaType = "image",
  projectPath,
}: {
  path: string;
  label?: string;
  galleryId?: string;
  mediaType?: "image" | "video";
  projectPath?: string | null;
}) {
  const { t } = useI18n();
  const { inlineMediaExpandedByDefault, inlinePlayersExpandedByDefault } =
    useInlineMedia();
  const [override, setOverride] = useState<boolean | null>(null);
  const expanded =
    override ??
    (mediaType === "video"
      ? inlinePlayersExpandedByDefault
      : inlineMediaExpandedByDefault);
  const [showModal, setShowModal] = useState(false);
  const openSessionMedia = useSessionMediaGallery();
  const publicShare = usePublicShareContext();
  const mediaSource = useMemo(
    () => (publicShare ? publicShareMediaSource(publicShare) : undefined),
    [publicShare],
  );
  const transport = useCurrentSourceRuntime().transport;
  const fileScope = useLocalFileScope();
  const loadBlob = useCallback(
    () =>
      fetchLocalMediaBlob(path, mediaSource, "inline", transport, fileScope),
    [path, mediaSource, transport, fileScope],
  );
  const openViewer = useCallback(() => {
    if (!openSessionMedia?.(galleryId, { mediaSource })) setShowModal(true);
  }, [galleryId, mediaSource, openSessionMedia]);
  const fileName = getPathBasename(path);
  const imageActions = useImageResourceActions({
    fileName,
    filePath: path,
    loadBlob,
    onOpen: openViewer,
    projectPath,
  });
  const frameRef = useRef<HTMLSpanElement>(null);
  const preview = useRemoteImage(path, expanded, loadBlob, {
    apiPath: thumbnailApiPath(path, mediaSource, fileScope, mediaType),
    width: THUMB_WIDTH.inline,
    frameRef,
  });

  return (
    <span ref={frameRef} className={styles.media}>
      <InlineMediaRef
        label={label}
        galleryId={galleryId}
        mediaType={mediaType}
        copyPath={getProjectRelativePath(path, projectPath) ?? path}
        expanded={expanded}
        onToggle={() => setOverride(!expanded)}
        onOpen={openViewer}
        onContextMenu={
          mediaType === "image" ? imageActions.handleContextMenu : undefined
        }
      />
      {expanded ? (
        <span className={styles.preview}>
          {preview.url ? (
            mediaType === "video" ? (
              // biome-ignore lint/a11y/useMediaCaption: transcript-local files have no caption track
              <video
                src={preview.url}
                controls
                playsInline
                preload="metadata"
              />
            ) : (
              <ButtonBase
                className={styles.imageButton}
                aria-label={t("toolResultMediaOpen", { filename: fileName })}
                onClick={openViewer}
                onContextMenu={imageActions.handleContextMenu}
              >
                <img src={preview.url} alt={fileName} />
              </ButtonBase>
            )
          ) : (
            t(
              preview.error
                ? "toolResultMediaLoadFailed"
                : "toolResultMediaLoading",
            )
          )}
        </span>
      ) : null}
      {showModal && (
        <LocalMediaModal
          path={path}
          mediaType={mediaType}
          mediaSource={mediaSource}
          onClose={() => setShowModal(false)}
        />
      )}
      {imageActions.contextMenuElement}
    </span>
  );
}
