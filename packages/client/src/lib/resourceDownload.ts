/**
 * What a Download action saves: bytes the client fetches, or a URL the
 * browser downloads itself.
 */
export type ResourceDownload =
  | {
      fileName: string;
      loadBlob: () => Promise<Blob>;
      /**
       * The same bytes as a same-origin `/api` attachment URL. A transport
       * whose `/api` URLs the browser can address saves through it, so the
       * file streams to disk instead of being buffered whole in the page.
       */
      directUrl?: string;
      /** The same bytes as they arrive, for a page that can stream to disk. */
      openStream?: () => Promise<Response>;
    }
  /** With a name, a failed download never navigates the page. */
  | { url: string; fileName?: string };
