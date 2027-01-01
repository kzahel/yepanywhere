import type { LocalResourceMediaType } from "@yep-anywhere/shared";
import { type RefObject, useEffect } from "react";
import { usePublicShareContext } from "../contexts/PublicShareContext";
import { useCurrentSourceRuntime } from "../contexts/SourceRuntimeContext";
import { useInlineMedia } from "../hooks/useInlineMedia";
import { useLocalFileScope } from "../hooks/useLocalFileScope";
import { usePublicShareMediaSource } from "../hooks/usePublicShareMediaSource";
import {
  enqueueThumbnail,
  loadInlineThumbnail,
  THUMB_WIDTH,
  whenNearViewport,
} from "../lib/inlineThumbLoader";
import {
  directLocalPlayerUrl,
  fetchLocalMediaBlob,
  isLocalMediaType,
  type LocalMediaSource,
  thumbnailApiPath,
} from "../lib/localMediaSource";
import { getPathBasename } from "../lib/text";
import {
  describeImageSizing,
  type ImageSizing,
} from "../lib/vectorImageSizing";
import styles from "./LocalMediaModal.module.css";

/**
 * The inline preview nodes are built imperatively, so their module classes are
 * resolved once into a finite map instead of being looked up by computed key.
 */
const inlinePreviewClass = {
  error: styles.inlineError ?? "",
  frame: styles.inlineFrame ?? "",
  frameVector: styles.inlineFrameVector ?? "",
  image: styles.inlineImage ?? "",
  imageButton: styles.inlineImageButton ?? "",
  loading: styles.inlineLoading ?? "",
  player: styles.inlinePlayer ?? "",
} as const;

interface MediaLoad {
  media?: { url: string; sizing: ImageSizing };
  /** Ends the URL in `media`, where something holds it open. */
  releaseUrl?: () => void;
  /** Settles once `media` is set. Absent for media that needs no fetch. */
  promise?: Promise<void>;
  /** A later preview of the same media tries again. */
  failed?: boolean;
  release: () => void;
}

interface MountedPreview {
  cacheKey: string;
  /** Cancels the wait for an element that is not near the viewport yet. */
  stopWaiting?: () => void;
}

function renderInlinePreview(
  target: HTMLElement,
  path: string,
  mediaType: LocalResourceMediaType,
  url: string,
  sizing: ImageSizing,
) {
  const frame = document.createElement("span");
  frame.className =
    sizing === "vector-unsized"
      ? `${inlinePreviewClass.frame} ${inlinePreviewClass.frameVector}`
      : inlinePreviewClass.frame;

  if (mediaType === "video") {
    const video = document.createElement("video");
    video.controls = true;
    video.muted = true;
    video.className = inlinePreviewClass.player;
    // A server URL is read on demand; fetch only what the poster frame needs
    // until the reader plays it.
    video.preload = "metadata";
    video.src = url;
    frame.append(video);
  } else if (mediaType === "audio") {
    const audio = document.createElement("audio");
    audio.controls = true;
    audio.className = inlinePreviewClass.player;
    audio.preload = "metadata";
    audio.src = url;
    frame.append(audio);
  } else {
    const button = document.createElement("button");
    button.type = "button";
    button.className = inlinePreviewClass.imageButton;
    button.title = `Open ${getPathBasename(path)}`;
    button.setAttribute("aria-label", `Open ${getPathBasename(path)}`);
    button.dataset.localMediaPreviewTrigger = "true";

    const image = document.createElement("img");
    image.className = inlinePreviewClass.image;
    image.src = url;
    image.alt = getPathBasename(path);
    button.append(image);

    frame.append(button);
  }

  target.replaceChildren(frame);
}

export function useLocalMediaInlinePreviews(
  rootRef: RefObject<HTMLElement | null>,
  refreshKey?: unknown,
  ownMediaSource?: LocalMediaSource,
  options: { suppressAutomaticImages?: boolean } = {},
) {
  const { inlineMediaExpandedByDefault, inlinePlayersExpandedByDefault } =
    useInlineMedia();
  const { sourceKey, transport } = useCurrentSourceRuntime();
  const fileScope = useLocalFileScope();
  const mediaSource = usePublicShareMediaSource(ownMediaSource);
  const inShare = usePublicShareContext() !== null;

  useEffect(() => {
    void refreshKey;
    const root = rootRef.current;
    if (!root) return;
    /** Media by type and path, kept while any preview element shows it. */
    const loads = new Map<string, MediaLoad>();
    const mounted = new Map<HTMLElement, MountedPreview>();

    const relayedThumbnailPath = (
      path: string,
      mediaType: LocalResourceMediaType,
    ) =>
      transport.capabilities.sameOriginUrls
        ? null
        : thumbnailApiPath(path, mediaSource, fileScope, mediaType);

    const getInlineMediaType = (element: HTMLElement) => {
      const mediaType = element.getAttribute("data-media-type");
      return isLocalMediaType(mediaType) ? mediaType : "image";
    };

    const setToggleExpanded = (
      toggle: HTMLButtonElement,
      expanded: boolean,
      mediaType: LocalResourceMediaType,
    ) => {
      toggle.dataset.expanded = String(expanded);
      toggle.setAttribute("aria-expanded", String(expanded));
      toggle.setAttribute(
        "aria-label",
        `${expanded ? "Collapse" : "Expand"} ${mediaType}`,
      );
      toggle.title = expanded
        ? "Collapse inline preview"
        : "Expand inline preview";
      toggle.textContent = expanded ? "-" : "+";
    };

    const getPreviewForToggle = (
      toggle: HTMLButtonElement,
    ): HTMLElement | null => {
      const preview =
        toggle.closest(".local-media-link-group")?.nextElementSibling ?? null;
      return preview instanceof HTMLElement &&
        preview.classList.contains("local-media-inline-preview")
        ? preview
        : null;
    };

    const syncDefaultExpansion = () => {
      const toggles = root.querySelectorAll<HTMLButtonElement>(
        "button.local-media-inline-toggle",
      );
      for (const toggle of toggles) {
        if (toggle.dataset.userToggled === "true") continue;
        const mediaType = getInlineMediaType(toggle);
        const imageExpanded =
          inlineMediaExpandedByDefault && !options.suppressAutomaticImages;
        const defaultExpanded =
          mediaType === "image"
            ? imageExpanded
            : inlinePlayersExpandedByDefault;
        if (toggle.dataset.defaultExpanded === String(defaultExpanded)) {
          continue;
        }

        setToggleExpanded(toggle, defaultExpanded, mediaType);
        toggle.dataset.defaultExpanded = String(defaultExpanded);

        const preview = getPreviewForToggle(toggle);
        if (preview && preview.dataset.userToggled !== "true") {
          preview.setAttribute("data-expanded", String(defaultExpanded));
          preview.dataset.defaultExpanded = String(defaultExpanded);
        }
      }
    };

    const startLoad = (
      cacheKey: string,
      path: string,
      mediaType: LocalResourceMediaType,
    ): MediaLoad => {
      const controller = new AbortController();
      const load: MediaLoad = {
        release: () => {
          controller.abort();
          loads.delete(cacheKey);
          load.releaseUrl?.();
        },
      };
      loads.set(cacheKey, load);

      const directUrl = directLocalPlayerUrl(
        path,
        mediaType,
        mediaSource,
        transport,
        fileScope,
      );
      if (directUrl) {
        load.media = { url: directUrl, sizing: "raster" };
        return load;
      }

      const openPlayer = mediaSource?.openPlayer;
      if (mediaType !== "image" && openPlayer) {
        load.promise = openPlayer(path, controller.signal)
          .then(({ url, release }) => {
            if (controller.signal.aborted) release();
            controller.signal.throwIfAborted();
            load.releaseUrl = release;
            load.media = { url, sizing: "raster" };
          })
          .catch((error) => {
            load.failed = true;
            throw error;
          });
        return load;
      }

      const readBytes = () =>
        fetchLocalMediaBlob(
          path,
          mediaSource,
          "inline",
          transport,
          fileScope,
          inShare ? controller.signal : undefined,
        );
      const thumbnailPath = relayedThumbnailPath(path, mediaType);
      load.promise = (
        thumbnailPath
          ? loadInlineThumbnail({
              apiPath: thumbnailPath,
              width: THUMB_WIDTH.inline,
              sourceKey,
              transport,
              signal: controller.signal,
            })
          : inShare
            ? enqueueThumbnail(sourceKey, controller.signal, readBytes)
            : readBytes()
      )
        .then(async (blob) => {
          controller.signal.throwIfAborted();
          if (!blob) return;
          const url = URL.createObjectURL(blob);
          load.releaseUrl = () => URL.revokeObjectURL(url);
          const sizing = await describeImageSizing(blob, path);
          load.media = { url, sizing };
        })
        .catch((error) => {
          load.failed = true;
          throw error;
        });
      return load;
    };

    const mountPreview = (
      element: HTMLElement,
      cacheKey: string,
      path: string,
      mediaType: LocalResourceMediaType,
    ) => {
      const existing = loads.get(cacheKey);
      if (existing?.failed) existing.release();
      const load = loads.get(cacheKey) ?? startLoad(cacheKey, path, mediaType);
      const render = () => {
        if (load.media)
          renderInlinePreview(
            element,
            path,
            mediaType,
            load.media.url,
            load.media.sizing,
          );
      };
      const isCurrent = () =>
        loads.get(cacheKey) === load && mounted.has(element);
      if (load.media) {
        render();
        return;
      }
      load.promise?.then(
        () => {
          if (isCurrent()) render();
        },
        (err) => {
          if (!isCurrent()) return;
          const error = document.createElement("span");
          error.className = inlinePreviewClass.error;
          error.textContent =
            err instanceof Error ? err.message : "Failed to load media";
          element.replaceChildren(error);
        },
      );
    };

    /** Forgets removed elements, then releases media that none still shows. */
    const releaseDetached = () => {
      for (const [element, preview] of mounted) {
        if (root.contains(element)) continue;
        preview.stopWaiting?.();
        mounted.delete(element);
        // Lets an element that is attached again load its media again.
        delete element.dataset.inlineMounted;
      }
      const shown = new Set(
        Array.from(mounted.values(), ({ cacheKey }) => cacheKey),
      );
      for (const [cacheKey, load] of loads)
        if (!shown.has(cacheKey)) load.release();
    };

    const refresh = () => {
      syncDefaultExpansion();
      const elements = Array.from(
        root.querySelectorAll<HTMLElement>(".local-media-inline-preview"),
      );
      for (const element of elements) {
        if (element.getAttribute("data-expanded") === "false") continue;
        if (element.dataset.inlineMounted === "true") continue;
        const path = element.getAttribute("data-media-path");
        if (!path) continue;
        const mediaType = getInlineMediaType(element);
        element.dataset.inlineMounted = "true";

        const loading = document.createElement("span");
        loading.className = inlinePreviewClass.loading;
        loading.textContent = "Loading...";
        element.replaceChildren(loading);

        const cacheKey = `${mediaType}\0${path}`;
        const preview: MountedPreview = { cacheKey };
        mounted.set(element, preview);
        const mount = () => mountPreview(element, cacheKey, path, mediaType);
        const waits = inShare || relayedThumbnailPath(path, mediaType);
        if (waits && !loads.has(cacheKey))
          preview.stopWaiting = whenNearViewport(element, mount);
        else mount();
      }
      // After mounting, so replaced HTML reuses what the old elements loaded.
      releaseDetached();
    };

    refresh();
    const observer = new MutationObserver(refresh);
    observer.observe(root, {
      attributeFilter: ["data-expanded"],
      attributes: true,
      childList: true,
      subtree: true,
    });
    return () => {
      observer.disconnect();
      for (const [element, preview] of mounted) {
        preview.stopWaiting?.();
        // Surviving elements would otherwise keep a revoked URL, and a
        // restarted effect would skip them.
        delete element.dataset.inlineMounted;
        element.replaceChildren();
      }
      for (const load of loads.values()) load.release();
    };
  }, [
    inlineMediaExpandedByDefault,
    inlinePlayersExpandedByDefault,
    inShare,
    rootRef,
    refreshKey,
    mediaSource,
    options.suppressAutomaticImages,
    sourceKey,
    transport,
    fileScope,
  ]);
}
