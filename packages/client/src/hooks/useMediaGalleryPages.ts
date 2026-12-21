import type {
  MediaGalleryPage,
  MediaGalleryQuery,
} from "@yep-anywhere/shared/media-gallery";
import { startTransition, useEffect, useRef, useState } from "react";
import { fetchMediaGalleryPage } from "../api/mediaGalleryClient";
import { useCurrentSourceRuntime } from "../contexts/SourceRuntimeContext";

const INDEX_RECHECK_MS = 2000;
const MAX_INDEX_RECHECKS = 3;

type PageRequest = { cursor?: string; indexing?: boolean };

export function useMediaGalleryPages(
  query: MediaGalleryQuery,
  viewing: boolean,
) {
  const { transport } = useCurrentSourceRuntime();
  const [request, setRequest] = useState<PageRequest | null>({});
  const [page, setPage] = useState<MediaGalleryPage | null>(null);
  const [error, setError] = useState<"refresh" | "more" | null>(null);
  const paginated = useRef(false);
  const rechecks = useRef(0);

  useEffect(() => {
    if (!request) return;
    const controller = new AbortController();
    void fetchMediaGalleryPage(
      { ...query, cursor: request.cursor },
      transport,
      controller.signal,
    ).then(
      (next) => {
        if (controller.signal.aborted) return;
        startTransition(() => {
          setPage((current) => {
            if (!request.cursor || !current) return next;
            const known = new Set(current.items.map(({ id }) => id));
            return {
              ...next,
              items: [
                ...current.items,
                ...next.items.filter(({ id }) => !known.has(id)),
              ],
            };
          });
          setError(null);
          setRequest(null);
        });
      },
      () => {
        if (controller.signal.aborted) return;
        if (!request.indexing) setError(request.cursor ? "more" : "refresh");
        setRequest(null);
      },
    );
    return () => controller.abort();
  }, [query, request, transport]);

  useEffect(() => {
    if (
      !page?.indexing.inProgress ||
      request ||
      error ||
      viewing ||
      paginated.current ||
      rechecks.current >= MAX_INDEX_RECHECKS
    )
      return;
    const timer = setTimeout(() => {
      if (
        document.visibilityState === "hidden" ||
        transport.status.getSnapshot().state !== "ready"
      )
        return;
      rechecks.current++;
      setRequest({ indexing: true });
    }, INDEX_RECHECK_MS);
    return () => clearTimeout(timer);
  }, [page, request, error, transport, viewing]);

  return {
    page,
    error,
    loading: request !== null && !request.indexing,
    refresh: () => {
      paginated.current = false;
      rechecks.current = 0;
      setError(null);
      setRequest({});
    },
    loadMore: () => {
      if (!page?.nextCursor) return;
      paginated.current = true;
      setError(null);
      setRequest({ cursor: page.nextCursor });
    },
  };
}
