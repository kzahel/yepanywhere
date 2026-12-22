import { type RefObject, useEffect, useRef, useState } from "react";
import { useCurrentSourceRuntime } from "../contexts/SourceRuntimeContext";
import { loadInlineThumbnail } from "../lib/inlineThumbLoader";
import { toSourceTransportApiPath } from "../lib/sourceTransportPaths";
import { useNearViewport } from "./useNearViewport";

interface RemoteImageResult {
  /** URL to use for the image src (either direct path or blob URL) */
  url: string | null;
  /** Fetched blob, when the hook loaded the image through XHR/relay */
  blob?: Blob | null;
  /** Whether the image is currently loading */
  loading: boolean;
  /** Error message if loading failed */
  error: string | null;
}

export interface InlineThumbnail {
  /** Route that accepts `?w=`; null loads the original instead. */
  apiPath: string | null;
  width: number;
  /** Element whose approach to the viewport starts the load. */
  frameRef: RefObject<HTMLElement | null>;
}

/**
 * Hook for loading images that may need to be fetched via relay in remote mode.
 *
 * In remote mode (when connected through a relay like staging.yepanywhere.com),
 * direct HTTP requests to /api/... will 404 because the static site doesn't have
 * API endpoints. This hook fetches the image via the WebSocket relay and creates
 * a blob URL for display.
 *
 * In direct mode (localhost/LAN), it simply returns the original URL.
 *
 * @param apiPath - The API path for the image (e.g., "/api/projects/.../upload/image.png")
 * @param thumbnail - For a preview: over a transport without same-origin URLs,
 *   show a cached or resized thumbnail once near the viewport. `blob` can then
 *   be a thumbnail, so viewers, downloads and copies must load the original.
 * @returns Object with url, loading state, and error
 */
export function useRemoteImage(
  apiPath: string | null,
  enabled = true,
  fetchBlob?: (apiPath: string) => Promise<Blob>,
  thumbnail?: InlineThumbnail,
): RemoteImageResult {
  const [image, setImage] = useState<{ url: string; blob: Blob } | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // Use ref to track blob URL for cleanup without triggering re-renders
  const blobUrlRef = useRef<string | null>(null);
  const { sourceKey, transport } = useCurrentSourceRuntime();
  const sameOriginUrls = !fetchBlob && transport.capabilities.sameOriginUrls;
  const thumbnailPath = transport.capabilities.sameOriginUrls
    ? null
    : (thumbnail?.apiPath ?? null);
  const thumbnailWidth = thumbnail?.width;
  const near = useNearViewport(
    thumbnail?.frameRef,
    enabled && thumbnailPath !== null,
  );
  const active = enabled && (thumbnailPath === null || near);

  // Fetch image through the transport when same-origin URLs cannot reach it.
  useEffect(() => {
    const revokeCurrentBlobUrl = () => {
      if (blobUrlRef.current) {
        URL.revokeObjectURL(blobUrlRef.current);
        blobUrlRef.current = null;
      }
    };

    if (!apiPath || !active) {
      revokeCurrentBlobUrl();
      setImage(null);
      setError(null);
      return;
    }

    if (sameOriginUrls) {
      revokeCurrentBlobUrl();
      setImage(null);
      setLoading(false);
      setError(null);
      return;
    }

    let cancelled = false;
    const controller = new AbortController();
    setLoading(true);
    setError(null);

    revokeCurrentBlobUrl();
    setImage(null);

    const request =
      thumbnailPath !== null && thumbnailWidth !== undefined
        ? loadInlineThumbnail({
            apiPath: thumbnailPath,
            width: thumbnailWidth,
            sourceKey,
            transport,
            signal: controller.signal,
          })
        : fetchBlob
          ? fetchBlob(apiPath)
          : transport.fetchBlob(toSourceTransportApiPath(apiPath));
    request
      .then((blob) => {
        if (cancelled) return;
        const url = URL.createObjectURL(blob);
        blobUrlRef.current = url;
        setImage({ url, blob });
        setLoading(false);
      })
      .catch((err) => {
        if (cancelled) return;
        console.error("[useRemoteImage] Failed to fetch image:", err);
        setError(err instanceof Error ? err.message : "Failed to load image");
        setLoading(false);
      });

    return () => {
      cancelled = true;
      controller.abort();
      revokeCurrentBlobUrl();
    };
  }, [
    apiPath,
    sameOriginUrls,
    active,
    transport,
    fetchBlob,
    sourceKey,
    thumbnailPath,
    thumbnailWidth,
  ]);

  // If same-origin URLs reach this source, the browser can use the path.
  if (!apiPath) {
    return { url: null, loading: false, error: null };
  }

  if (sameOriginUrls) {
    return { url: apiPath, loading: false, error: null };
  }

  return { url: image?.url ?? null, blob: image?.blob, loading, error };
}

/**
 * Hook that always fetches images via XHR and returns a blob URL.
 * Unlike useRemoteImage, this fetches in both direct and remote modes,
 * ensuring auth headers/cookies are included (important for endpoints
 * that require authentication like /api/local-image).
 */
export function useFetchedImage(
  apiPath: string | null,
  enabled = true,
): RemoteImageResult {
  const [blobUrl, setBlobUrl] = useState<string | null>(null);
  const [blob, setBlob] = useState<Blob | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const blobUrlRef = useRef<string | null>(null);
  const transport = useCurrentSourceRuntime().transport;

  useEffect(() => {
    const revokeCurrentBlobUrl = () => {
      if (blobUrlRef.current) {
        URL.revokeObjectURL(blobUrlRef.current);
        blobUrlRef.current = null;
      }
    };

    if (!apiPath || !enabled) {
      revokeCurrentBlobUrl();
      setBlobUrl(null);
      setBlob(null);
      setError(null);
      return;
    }

    let cancelled = false;
    setLoading(true);
    setError(null);

    revokeCurrentBlobUrl();
    setBlobUrl(null);

    transport
      .fetchBlob(toSourceTransportApiPath(apiPath))
      .then((nextBlob) => {
        if (cancelled) return;
        const url = URL.createObjectURL(nextBlob);
        blobUrlRef.current = url;
        setBlob(nextBlob);
        setBlobUrl(url);
        setLoading(false);
      })
      .catch((err) => {
        if (cancelled) return;
        console.error("[useFetchedImage] Failed to fetch image:", err);
        setError(err instanceof Error ? err.message : "Failed to load image");
        setLoading(false);
      });

    return () => {
      cancelled = true;
      revokeCurrentBlobUrl();
    };
  }, [apiPath, enabled, transport]);

  if (!apiPath) {
    return { url: null, blob: null, loading: false, error: null };
  }

  return { url: blobUrl, blob, loading, error };
}
