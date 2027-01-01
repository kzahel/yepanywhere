import type { LocalResourceMediaType } from "@yep-anywhere/shared";
import type { MediaPlayerUrl, MediaProgressListener } from "./localMediaSource";
import type { MediaDownloadProgress } from "./mediaDownloadProgress";
import type { ResourceDownload } from "./resourceDownload";
import { registerStreamedMedia } from "./streamedMedia";
import { getPathBasename } from "./text";
import type { SourceTransport } from "./transport";
import { isVectorImage } from "./vectorImageSizing";

const fetcherIds = new WeakMap<object, number>();
let nextFetcherId = 0;

export function mediaSlideKey(
  mediaType: LocalResourceMediaType,
  path: string,
  apiPath: string | null,
  fetcher?: object,
): string {
  let fetcherId = fetcher && fetcherIds.get(fetcher);
  if (fetcher && fetcherId === undefined) {
    fetcherId = ++nextFetcherId;
    fetcherIds.set(fetcher, fetcherId);
  }
  return JSON.stringify([mediaType, path, apiPath, fetcherId]);
}

export interface MediaSlideRequest {
  key: string;
  path: string;
  mediaType: LocalResourceMediaType;
  directUrl: string | null;
  /** A source's own way to open a player's URL, used before `streamApiPath`. */
  openPlayer?: (signal: AbortSignal) => Promise<MediaPlayerUrl>;
  /** API path the service worker can stream; the `Blob` is its fallback. */
  streamApiPath?: string | null;
  fetchBlob: (
    signal: AbortSignal,
    onProgress?: MediaProgressListener,
  ) => Promise<Blob>;
  /** Saves the source again in full, for a slide that holds no `Blob`. */
  download: ResourceDownload;
}

export interface MediaSlide {
  key: string;
  blob: Blob | null;
  url: string;
  vector: boolean;
  /** Ends the service-worker registration behind a streamed slide's `url`. */
  releaseStream?: () => void;
}

interface SlideLoad {
  controller: AbortController;
  promise: Promise<MediaSlide>;
  foreground: boolean;
  /** Kept so that selecting a slide mid-prefetch shows where it stands. */
  progress?: MediaDownloadProgress;
  onProgress?: MediaProgressListener;
}

function releaseSlide(slide: MediaSlide) {
  slide.releaseStream?.();
  if (slide.blob) URL.revokeObjectURL(slide.url);
}

async function decodeImageUrl(url: string, signal: AbortSignal): Promise<void> {
  const image = new Image();
  const abort = () => image.removeAttribute("src");
  signal.addEventListener("abort", abort, { once: true });
  try {
    image.src = url;
    await image.decode();
  } finally {
    signal.removeEventListener("abort", abort);
  }
}

export class MediaSlideCache {
  private readonly entries = new Map<string, MediaSlide>();
  private readonly pending = new Map<string, SlideLoad>();
  private bytes = 0;
  private displayed: MediaSlide | undefined;
  /** Slides whose stream failed, so that another try does not repeat it. */
  private readonly blobOnly = new Set<string>();

  constructor(
    private readonly transport: SourceTransport,
    private readonly maxEntries = 16,
    private readonly maxBytes = 64 * 1024 * 1024,
  ) {}

  get(key: string): MediaSlide | undefined {
    const cached = this.entries.get(key);
    if (cached) {
      this.entries.delete(key);
      this.entries.set(key, cached);
      return cached;
    }
    return this.displayed?.key === key ? this.displayed : undefined;
  }

  show(slide: MediaSlide) {
    const previous = this.displayed;
    this.displayed = slide;
    if (previous && previous !== slide && !this.entries.has(previous.key)) {
      releaseSlide(previous);
    }
  }

  /**
   * Ends the displayed slide's stream, if it has one, so that its next load
   * registers a new one. Returns whether its URL stopped answering.
   */
  releaseStream(): boolean {
    const slide = this.displayed;
    if (!slide?.releaseStream) return false;
    this.displayed = undefined;
    releaseSlide(slide);
    return true;
  }

  /** Drops a displayed stream that failed, so the next load gets a `Blob`. */
  abandonStream(key: string): boolean {
    if (this.displayed?.key !== key || !this.releaseStream()) return false;
    this.blobOnly.add(key);
    return true;
  }

  load(
    request: MediaSlideRequest,
    foreground: boolean,
    onProgress?: MediaProgressListener,
  ): Promise<MediaSlide> {
    const existing = this.pending.get(request.key);
    if (existing) {
      existing.foreground ||= foreground;
      existing.onProgress = onProgress;
      if (existing.progress) onProgress?.(existing.progress);
      return existing.promise;
    }

    const controller = new AbortController();
    const load: SlideLoad = {
      controller,
      foreground,
      onProgress,
      promise: Promise.resolve()
        .then(async () => {
          const { signal } = controller;
          signal.throwIfAborted();
          const streamed = foreground && (await this.stream(request, signal));
          if (streamed) return streamed;
          const blob = await request.fetchBlob(signal, (progress) => {
            load.progress = progress;
            load.onProgress?.(progress);
          });
          signal.throwIfAborted();
          const url = URL.createObjectURL(blob);
          const revoke = () => URL.revokeObjectURL(url);
          signal.addEventListener("abort", revoke, { once: true });
          let retained = false;
          try {
            if (
              request.mediaType === "image" &&
              typeof Image.prototype.decode === "function"
            ) {
              await decodeImageUrl(url, signal);
            }
            signal.throwIfAborted();
            const slide = {
              key: request.key,
              blob,
              url,
              vector: isVectorImage(blob.type, request.path),
            };
            if (load.foreground) this.show(slide);
            retained =
              request.mediaType === "image" && this.store(slide, blob.size);
            retained ||= load.foreground;
            return slide;
          } finally {
            signal.removeEventListener("abort", revoke);
            if (!retained && !signal.aborted) revoke();
          }
        })
        .finally(() => {
          if (this.pending.get(request.key) === load) {
            this.pending.delete(request.key);
          }
        }),
    };
    this.pending.set(request.key, load);
    return load.promise;
  }

  private async stream(
    { key, openPlayer, path, streamApiPath }: MediaSlideRequest,
    signal: AbortSignal,
  ): Promise<MediaSlide | undefined> {
    if (this.blobOnly.has(key)) return undefined;
    let handle: MediaPlayerUrl | null;
    if (openPlayer) handle = await openPlayer(signal);
    else if (streamApiPath)
      handle = await registerStreamedMedia(
        streamApiPath,
        getPathBasename(path),
        this.transport,
        { signal },
      );
    else return undefined;
    if (signal.aborted) {
      handle?.release();
      signal.throwIfAborted();
    }
    if (!handle) {
      this.blobOnly.add(key);
      return undefined;
    }
    const slide: MediaSlide = {
      key,
      blob: null,
      url: handle.url,
      vector: false,
      releaseStream: handle.release,
    };
    this.show(slide);
    return slide;
  }

  has(key: string): boolean {
    return this.entries.has(key) || this.displayed?.key === key;
  }

  abortExcept(keys: ReadonlySet<string>) {
    for (const [key, load] of this.pending) {
      if (!keys.has(key)) {
        this.pending.delete(key);
        load.controller.abort();
      }
    }
  }

  clear() {
    this.abortExcept(new Set());
    for (const slide of this.entries.values()) {
      if (slide !== this.displayed) releaseSlide(slide);
    }
    this.entries.clear();
    this.bytes = 0;
    if (this.displayed) releaseSlide(this.displayed);
    this.displayed = undefined;
  }

  private store(slide: MediaSlide, size: number): boolean {
    if (size > this.maxBytes || this.maxEntries === 0) return false;
    this.entries.set(slide.key, slide);
    this.bytes += size;
    for (const [key, oldest] of this.entries) {
      if (this.entries.size <= this.maxEntries && this.bytes <= this.maxBytes) {
        break;
      }
      if (oldest === this.displayed) continue;
      this.entries.delete(key);
      this.bytes -= oldest.blob?.size ?? 0;
      releaseSlide(oldest);
    }
    return true;
  }
}
