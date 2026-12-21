import { parseLocalResourceLink } from "@yep-anywhere/shared";
import { getPathBasename } from "./text";
import {
  getRenderedTranscriptMedia,
  transcriptMarkdownMediaId,
} from "./transcriptMarkdownMedia";
import type { RenderItem } from "@yep-anywhere/shared/transcript/items";

const INLINE_IMAGE_LINK_SELECTOR =
  'a.local-media-link[data-media-type="image"], a.local-media-link[data-ya-media-type="image"]';

const EMBEDDED_IMAGE_SELECTOR =
  'img[data-ya-resource="local-media"][data-ya-media-type="image"]';

export interface TurnInlineImage {
  basename: string;
  id: string;
  label: string;
  originalIndex: number;
  path: string;
  sourceIndex: number;
  sourceItemId: string;
}

export interface TurnInlineImageTarget {
  id: string;
  kind: "link" | "toggle";
}

export interface GalleryImageDimensions {
  height: number;
  width: number;
}

export interface GalleryLayoutItem {
  height: number;
  id: string;
  naturalHeight: number | null;
  naturalWidth: number | null;
  width: number;
}

export interface GalleryLayoutRow {
  height: number;
  items: GalleryLayoutItem[];
}

function getInlineImageAnchors(root: ParentNode): HTMLAnchorElement[] {
  return Array.from(
    root.querySelectorAll<HTMLAnchorElement>(INLINE_IMAGE_LINK_SELECTOR),
  );
}

export function collectTurnInlineImages(
  items: readonly RenderItem[],
): TurnInlineImage[] {
  const images: TurnInlineImage[] = [];
  for (const item of items) {
    if (item.type !== "text") continue;
    for (const ref of getRenderedTranscriptMedia(item)) {
      if (ref.mediaType !== "image" || ref.embedded) continue;
      images.push({
        basename: getPathBasename(ref.path),
        id: ref.id,
        label: ref.label,
        originalIndex: images.length,
        path: ref.path,
        sourceIndex: ref.sourceIndex,
        sourceItemId: item.id,
      });
    }
  }
  return images;
}

export function getTurnInlineImageTargetForTarget(
  root: ParentNode,
  sourceItemId: string,
  target: EventTarget | null,
):
  | (TurnInlineImageTarget & {
      anchor: HTMLElement;
      path?: string;
      embedded?: boolean;
    })
  | null {
  if (!(target instanceof Element)) return null;
  const toggle = target.closest(
    "button.local-media-inline-toggle[data-media-type='image']",
  );
  const preview = target.closest(".local-media-inline-preview");
  const embedded =
    !preview && target.closest<HTMLElement>(EMBEDDED_IMAGE_SELECTOR);
  if (embedded && root.contains(embedded)) {
    const index = Array.from(
      root.querySelectorAll(EMBEDDED_IMAGE_SELECTOR),
    ).indexOf(embedded);
    return {
      id: transcriptMarkdownMediaId(sourceItemId, index, "image", true),
      kind: "link",
      embedded: true,
      path: embedded.getAttribute("data-ya-path") ?? undefined,
      anchor: embedded,
    };
  }
  const alternateGroup =
    toggle?.closest(".local-media-link-group") ??
    preview?.previousElementSibling;
  const anchor =
    target.closest<HTMLAnchorElement>(INLINE_IMAGE_LINK_SELECTOR) ??
    alternateGroup?.querySelector<HTMLAnchorElement>(
      INLINE_IMAGE_LINK_SELECTOR,
    );
  if (!anchor || !root.contains(anchor)) return null;
  const sourceIndex = getInlineImageAnchors(root).indexOf(anchor);
  if (sourceIndex < 0) return null;
  const path =
    anchor.getAttribute("data-ya-path") ??
    parseLocalResourceLink({ href: anchor.getAttribute("href") })?.path ??
    undefined;
  return {
    id: transcriptMarkdownMediaId(sourceItemId, sourceIndex),
    kind: toggle ? "toggle" : "link",
    path,
    anchor,
  };
}

export function findTranscriptMarkdownImage(
  root: ParentNode,
  sourceIndex: number,
  embedded: boolean | undefined,
) {
  return embedded
    ? (root.querySelectorAll<HTMLElement>(EMBEDDED_IMAGE_SELECTOR)[
        sourceIndex
      ] ?? null)
    : findTurnInlineImageAnchor(root, sourceIndex);
}

export function findTurnInlineImageAnchor(
  root: ParentNode,
  sourceIndex: number,
): HTMLAnchorElement | null {
  return getInlineImageAnchors(root)[sourceIndex] ?? null;
}

function validImageDimensions(
  dimensions: GalleryImageDimensions | undefined,
): GalleryImageDimensions | null {
  if (
    !dimensions ||
    !Number.isFinite(dimensions.width) ||
    !Number.isFinite(dimensions.height) ||
    dimensions.width <= 0 ||
    dimensions.height <= 0
  ) {
    return null;
  }
  return dimensions;
}

function validAspectRatio(dimensions: GalleryImageDimensions | null) {
  return dimensions
    ? Math.max(0.2, Math.min(5, dimensions.width / dimensions.height))
    : 4 / 3;
}

interface GalleryAspectImage {
  aspect: number;
  id: string;
  naturalHeight: number | null;
  naturalWidth: number | null;
  originalIndex: number;
}

function packGalleryRowCount(
  images: readonly GalleryAspectImage[],
  rowCount: number,
  availableWidth: number,
  maxHeight: number,
  gap: number,
): GalleryLayoutRow[] {
  const rows = Array.from({ length: rowCount }, () => ({
    aspectSum: 0,
    images: [] as GalleryAspectImage[],
  }));
  for (const image of images) {
    let target = rows[0];
    if (!target) {
      continue;
    }
    for (const row of rows.slice(1)) {
      if (row.aspectSum < target.aspectSum) {
        target = row;
      }
    }
    target.images.push(image);
    target.aspectSum += image.aspect;
  }

  const usableHeight = Math.max(1, maxHeight - gap * (rowCount - 1));
  const perRowHeight = usableHeight / rowCount;
  return rows
    .filter((row) => row.images.length > 0)
    .map((row) => {
      const usableWidth = Math.max(
        1,
        availableWidth - gap * (row.images.length - 1),
      );
      const height = Math.max(
        1,
        Math.min(perRowHeight, usableWidth / row.aspectSum),
      );
      const items = row.images.map((image) => {
        const itemHeight =
          image.naturalHeight === null
            ? height
            : Math.min(height, image.naturalHeight);
        return {
          height: itemHeight,
          id: image.id,
          naturalHeight: image.naturalHeight,
          naturalWidth: image.naturalWidth,
          width: image.aspect * itemHeight,
        };
      });
      return {
        height: Math.max(...items.map((item) => item.height)),
        items,
      };
    });
}

/**
 * Stable justified-row packing. Compare a small bounded set of row counts and
 * choose the one with the largest minimum thumbnail height. Iterating upward
 * means equally legible layouts keep the fewer-row arrangement.
 */
export function packTurnGalleryRows(
  images: readonly Pick<TurnInlineImage, "id" | "originalIndex">[],
  dimensions: ReadonlyMap<string, GalleryImageDimensions>,
  availableWidth: number,
  maxHeight: number,
  gap = 8,
): GalleryLayoutRow[] {
  if (images.length === 0 || availableWidth <= 0 || maxHeight <= 0) {
    return [];
  }

  const sorted = images
    .map((image) => {
      const imageDimensions = validImageDimensions(dimensions.get(image.id));
      return {
        ...image,
        aspect: validAspectRatio(imageDimensions),
        naturalHeight: imageDimensions?.height ?? null,
        naturalWidth: imageDimensions?.width ?? null,
      };
    })
    .sort(
      (left, right) =>
        right.aspect - left.aspect || left.originalIndex - right.originalIndex,
    );

  let bestLayout: GalleryLayoutRow[] = [];
  let bestMinimumHeight = 0;
  const maximumRowCount = Math.min(3, images.length);
  for (let rowCount = 1; rowCount <= maximumRowCount; rowCount += 1) {
    const layout = packGalleryRowCount(
      sorted,
      rowCount,
      availableWidth,
      maxHeight,
      gap,
    );
    const minimumHeight = Math.min(
      ...layout.flatMap((row) => row.items.map((item) => item.height)),
    );
    if (minimumHeight > bestMinimumHeight) {
      bestLayout = layout;
      bestMinimumHeight = minimumHeight;
    }
  }
  return bestLayout;
}
