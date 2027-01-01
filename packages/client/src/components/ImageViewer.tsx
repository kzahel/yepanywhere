import {
  type MouseEvent as ReactMouseEvent,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import {
  type MediaDimensions,
  MediaZoomStage,
  type MediaZoomStageSharedProps,
} from "./MediaZoomStage";

export type {
  ImageViewerNavigation,
  ImageViewerNavigationInput,
} from "./MediaZoomStage";

function imageDimensions(image: HTMLImageElement): MediaDimensions {
  return { height: image.naturalHeight, width: image.naturalWidth };
}

export function ImageViewer({
  onContextMenu,
  onDownload,
  placeholderUrl,
  vector = false,
  ...stage
}: MediaZoomStageSharedProps & {
  onContextMenu?: (event: ReactMouseEvent<Element>) => void;
  /** Shown until `url` is known; the viewer's controls ignore it. */
  placeholderUrl?: string;
  /**
   * Vector sources have no pixel grid to preserve, so "Fit" may enlarge them to
   * the stage. Raster sources stay shrink-only: scaling one past its natural
   * size shows interpolation, not detail.
   */
  vector?: boolean;
}) {
  const { fileName, url } = stage;
  const imageRef = useRef<HTMLImageElement>(null);
  const [dimensions, setDimensions] = useState<MediaDimensions | null>(null);

  useLayoutEffect(() => {
    const image = imageRef.current;
    setDimensions(
      url && image?.complete && image.naturalWidth > 0
        ? imageDimensions(image)
        : null,
    );
  }, [url]);

  return (
    <MediaZoomStage
      {...stage}
      dimensions={dimensions}
      downloadHref={url}
      onDownload={onDownload}
      placeholderUrl={placeholderUrl}
      vector={vector}
      renderMedia={(media) => (
        <img
          ref={imageRef}
          className={media.className}
          src={url}
          alt={fileName}
          draggable={false}
          onContextMenu={onContextMenu}
          style={media.style}
          onLoad={(event) =>
            setDimensions(imageDimensions(event.currentTarget))
          }
        />
      )}
    />
  );
}
