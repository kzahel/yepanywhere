import mediaStyles from "../LocalMediaLink.module.css";
import { useCallback, useMemo, useState } from "react";
import { useOptionalSessionMetadata } from "../../contexts/SessionMetadataContext";
import { useCurrentSourceRuntime } from "../../contexts/SourceRuntimeContext";
import { useInlineMedia } from "../../hooks/useInlineMedia";
import { useI18n } from "../../i18n";
import type { ExplorationParent } from "../../lib/sessionDetail/explorationProjection";
import {
  getStoredImageMediaId,
  sessionImageSource,
} from "../../lib/sessionImageSource";
import { getPathBasename } from "../../lib/text";
import { THUMB_WIDTH } from "../../lib/inlineThumbLoader";
import { thumbnailApiPath } from "../../lib/localMediaSource";
import { LocalImageThumbnail } from "../LocalImageThumbnail";
import {
  fetchLocalMediaBlob,
  LocalMediaModal,
  type MediaSlideTarget,
  useLocalFileScope,
} from "../LocalMediaModal";
import { InlineMediaToggle } from "../InlineMediaRef";
import { useSessionMediaGallery } from "../../contexts/sessionMediaGallery";
import {
  getTranscriptReadImage,
  transcriptStoredMediaId,
  transcriptToolImageId,
} from "../../lib/sessionTranscriptMedia";
import { publicShareMediaSource } from "../../lib/publicShareMedia";
import { readImageMediaSource } from "../../lib/transcriptMediaSources";
import { usePublicShareContext } from "../../contexts/PublicShareContext";
import styles from "./ExploredImageStrip.module.css";

export interface ExploredImage {
  id: string;
  name: string;
  path: string;
  /** The session's stored copy of the bytes the read returned, when kept. */
  mediaId?: string;
  base64?: string;
  mimeType?: string;
}

/**
 * A grouped exploration hides each image read behind a one-line filename. The
 * strip shows what the model actually looked at, reading each file back through
 * the session's media route rather than depending on provider bytes that the
 * transcript no longer carries.
 */
export function collectExploredImages(
  parents: readonly ExplorationParent[],
): ExploredImage[] {
  const images: ExploredImage[] = [];
  const byPath = new Map<string, ExploredImage>();
  for (const parent of parents) {
    const result = getTranscriptReadImage(parent.item);
    const path = result?.path;
    if (!path) continue;
    const mediaId = getStoredImageMediaId(parent.item.toolResult?.media);
    if (!mediaId && parent.item.toolResult?.media?.length) continue;
    const seen = byPath.get(path);
    if (seen) {
      // Keep the first tile's position and use the latest read's source.
      if (mediaId || result.base64 || !seen.mediaId) {
        if (!mediaId) seen.id = parent.item.id;
        seen.mediaId = mediaId;
        if (result.base64) {
          seen.base64 = result.base64;
          seen.mimeType = result.mimeType;
        } else {
          delete seen.base64;
          delete seen.mimeType;
        }
      }
      continue;
    }
    const image: ExploredImage = {
      id: parent.item.id,
      name: getPathBasename(path),
      path,
      ...(mediaId ? { mediaId } : {}),
      ...(result.base64
        ? { base64: result.base64, mimeType: result.mimeType }
        : {}),
    };
    byPath.set(path, image);
    images.push(image);
  }
  return images;
}

function imageSource(
  image: ExploredImage,
  projectId: string | undefined,
  sessionId: string | undefined,
  share: ReturnType<typeof usePublicShareContext>,
) {
  return (
    (share
      ? undefined
      : sessionImageSource(projectId, sessionId, image.mediaId)) ??
    (image.base64
      ? readImageMediaSource(image.base64, image.mimeType ?? "")
      : share
        ? publicShareMediaSource(share)
        : undefined)
  );
}

function ExploredImageThumbnail({
  image,
  onOpen,
}: {
  image: ExploredImage;
  onOpen: () => void;
}) {
  const transport = useCurrentSourceRuntime().transport;
  const fileScope = useLocalFileScope();
  const session = useOptionalSessionMetadata();
  const projectId = session?.projectId;
  const sessionId = session?.sessionId;
  const share = usePublicShareContext();
  const source = useMemo(
    () => imageSource(image, projectId, sessionId, share),
    [image, projectId, sessionId, share],
  );
  const loadBlob = useCallback(
    () =>
      fetchLocalMediaBlob(image.path, source, "inline", transport, fileScope),
    [image.path, source, transport, fileScope],
  );

  return (
    <div className={styles.item}>
      <LocalImageThumbnail
        alt={image.name}
        ariaLabel={image.name}
        buttonClassName={styles.thumbnail}
        fileName={image.name}
        filePath={image.path}
        loadBlob={loadBlob}
        onOpen={onOpen}
        placeholderClassName={styles.placeholder}
        thumbnailPath={thumbnailApiPath(image.path, source, fileScope)}
        thumbnailWidth={THUMB_WIDTH.strip}
        title={image.name}
      />
      <span className={styles.caption}>{image.name}</span>
    </div>
  );
}

export function ExploredImageStrip({
  images,
}: {
  images: readonly ExploredImage[];
}) {
  const { t } = useI18n();
  const { inlineMediaExpandedByDefault } = useInlineMedia();
  const [override, setOverride] = useState<boolean | null>(null);
  const expanded = override ?? inlineMediaExpandedByDefault;
  const [openIndex, setOpenIndex] = useState<number | null>(null);
  const open = openIndex === null ? null : (images[openIndex] ?? null);
  const session = useOptionalSessionMetadata();
  const projectId = session?.projectId;
  const sessionId = session?.sessionId;
  const share = usePublicShareContext();
  const openSessionMedia = useSessionMediaGallery();
  const sources = useMemo(
    () =>
      images.map((image) => imageSource(image, projectId, sessionId, share)),
    [images, projectId, sessionId, share],
  );
  const openSource = openIndex === null ? undefined : sources[openIndex];
  const prefetchTargets = useMemo(() => {
    if (openIndex === null || images.length < 2) return undefined;
    return [1, -1].flatMap((step): MediaSlideTarget[] => {
      const index = (openIndex + step + images.length) % images.length;
      const image = images[index];
      return image ? [{ path: image.path, mediaSource: sources[index] }] : [];
    });
  }, [images, openIndex, sources]);
  const label = t(
    images.length === 1 ? "exploredImagesOne" : "exploredImagesMany",
    { count: images.length },
  );

  return (
    <div className={styles.strip} data-explored-images={images.length}>
      <div className={mediaStyles.group}>
        <InlineMediaToggle
          expanded={expanded}
          label={expanded ? t("explorationCollapse") : label}
          onToggle={() => setOverride(!expanded)}
        />
        <span className={mediaStyles.type}>{label}</span>
      </div>
      {expanded && (
        <div className={styles.row}>
          {images.map((image, index) => (
            <ExploredImageThumbnail
              key={`${image.id}:${image.path}`}
              image={image}
              onOpen={() => {
                const galleryId = image.mediaId
                  ? transcriptStoredMediaId(image.mediaId)
                  : transcriptToolImageId(image.id);
                if (
                  !openSessionMedia?.(galleryId, {
                    mediaSource: sources[index],
                  })
                )
                  setOpenIndex(index);
              }}
            />
          ))}
        </div>
      )}
      {open ? (
        <LocalMediaModal
          path={open.path}
          mediaType="image"
          mediaSource={openSource}
          prefetchTargets={prefetchTargets}
          imageNavigation={
            images.length > 1 && openIndex !== null
              ? {
                  count: images.length,
                  current: openIndex + 1,
                  onNext: () =>
                    setOpenIndex((index) =>
                      index === null ? null : (index + 1) % images.length,
                    ),
                  onPrevious: () =>
                    setOpenIndex((index) =>
                      index === null
                        ? null
                        : (index - 1 + images.length) % images.length,
                    ),
                }
              : undefined
          }
          onClose={() => setOpenIndex(null)}
        />
      ) : null}
    </div>
  );
}
