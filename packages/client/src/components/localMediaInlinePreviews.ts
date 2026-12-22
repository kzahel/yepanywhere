import type { LocalResourceMediaType } from "@yep-anywhere/shared";
import { type RefObject, useEffect } from "react";
import { useCurrentSourceRuntime } from "../contexts/SourceRuntimeContext";
import { useInlineMedia } from "../hooks/useInlineMedia";
import { useLocalFileScope } from "../hooks/useLocalFileScope";
import {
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
  mediaSource?: LocalMediaSource,
  options: { suppressAutomaticImages?: boolean } = {},
) {
  const { inlineMediaExpandedByDefault } = useInlineMedia();
  const { sourceKey, transport } = useCurrentSourceRuntime();
  const fileScope = useLocalFileScope();

  useEffect(() => {
    void refreshKey;
    const root = rootRef.current;
    if (!root) return;
    const objectUrls = new Set<string>();
    const loadedMedia = new Map<string, { url: string; sizing: ImageSizing }>();
    const pendingMedia = new Map<
      string,
      Promise<{ url: string; sizing: ImageSizing }>
    >();
    /** Cancels the viewport wait of each preview that has not started loading. */
    const waiting = new Map<HTMLElement, () => void>();
    const controller = new AbortController();
    let disposed = false;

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
        const defaultExpanded =
          options.suppressAutomaticImages && mediaType === "image"
            ? false
            : inlineMediaExpandedByDefault;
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

    const loadMedia = (
      path: string,
      mediaType: LocalResourceMediaType,
    ): Promise<{ url: string; sizing: ImageSizing }> => {
      const cacheKey = `${mediaType}\0${path}`;
      const loaded = loadedMedia.get(cacheKey);
      if (loaded) return Promise.resolve(loaded);

      const pending = pendingMedia.get(cacheKey);
      if (pending) return pending;

      const directUrl = directLocalPlayerUrl(
        path,
        mediaType,
        mediaSource,
        transport,
        fileScope,
      );
      if (directUrl) {
        const media = { url: directUrl, sizing: "raster" as const };
        loadedMedia.set(cacheKey, media);
        return Promise.resolve(media);
      }

      const thumbnailPath = relayedThumbnailPath(path, mediaType);
      const request = (
        thumbnailPath
          ? loadInlineThumbnail({
              apiPath: thumbnailPath,
              width: THUMB_WIDTH.inline,
              sourceKey,
              transport,
              signal: controller.signal,
            })
          : fetchLocalMediaBlob(
              path,
              mediaSource,
              "inline",
              transport,
              fileScope,
            )
      )
        .then(async (blob) => {
          const objectUrl = URL.createObjectURL(blob);
          objectUrls.add(objectUrl);
          const sizing = await describeImageSizing(blob, path);
          const media = { url: objectUrl, sizing };
          if (disposed) {
            objectUrls.delete(objectUrl);
            URL.revokeObjectURL(objectUrl);
          } else {
            loadedMedia.set(cacheKey, media);
          }
          return media;
        })
        .finally(() => pendingMedia.delete(cacheKey));
      pendingMedia.set(cacheKey, request);
      return request;
    };

    const refresh = () => {
      syncDefaultExpansion();
      for (const [element, stop] of waiting) {
        if (root.contains(element)) continue;
        stop();
        waiting.delete(element);
      }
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
        element.replaceChildren();

        const cacheKey = `${mediaType}\0${path}`;
        const loaded = loadedMedia.get(cacheKey);
        if (loaded) {
          renderInlinePreview(
            element,
            path,
            mediaType,
            loaded.url,
            loaded.sizing,
          );
          continue;
        }

        const loading = document.createElement("span");
        loading.className = inlinePreviewClass.loading;
        loading.textContent = "Loading...";
        element.append(loading);

        const load = () => {
          waiting.delete(element);
          loadMedia(path, mediaType)
            .then(({ url, sizing }) => {
              if (disposed || !element.isConnected) return;
              renderInlinePreview(element, path, mediaType, url, sizing);
            })
            .catch((err) => {
              if (disposed || !element.isConnected) return;
              const error = document.createElement("span");
              error.className = inlinePreviewClass.error;
              error.textContent =
                err instanceof Error ? err.message : "Failed to load media";
              element.replaceChildren(error);
            });
        };
        if (relayedThumbnailPath(path, mediaType))
          waiting.set(element, whenNearViewport(element, load));
        else load();
      }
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
      disposed = true;
      controller.abort();
      observer.disconnect();
      for (const stop of waiting.values()) stop();
      for (const url of objectUrls) {
        URL.revokeObjectURL(url);
      }
    };
  }, [
    inlineMediaExpandedByDefault,
    rootRef,
    refreshKey,
    mediaSource,
    options.suppressAutomaticImages,
    sourceKey,
    transport,
    fileScope,
  ]);
}
