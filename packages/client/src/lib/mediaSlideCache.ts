import type { LocalResourceMediaType } from "@yep-anywhere/shared";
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
  fetchBlob: (signal: AbortSignal) => Promise<Blob>;
}

export interface MediaSlide {
  key: string;
  blob: Blob | null;
  url: string;
  vector: boolean;
}

interface SlideLoad {
  controller: AbortController;
  promise: Promise<MediaSlide>;
  foreground: boolean;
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

  constructor(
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
    if (
      previous?.blob &&
      previous !== slide &&
      !this.entries.has(previous.key)
    ) {
      URL.revokeObjectURL(previous.url);
    }
  }

  load(request: MediaSlideRequest, foreground: boolean): Promise<MediaSlide> {
    const existing = this.pending.get(request.key);
    if (existing) {
      existing.foreground ||= foreground;
      return existing.promise;
    }

    const controller = new AbortController();
    const load: SlideLoad = {
      controller,
      foreground,
      promise: Promise.resolve()
        .then(async () => {
          const { signal } = controller;
          signal.throwIfAborted();
          const blob = await request.fetchBlob(signal);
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
      if (slide.blob && slide !== this.displayed)
        URL.revokeObjectURL(slide.url);
    }
    this.entries.clear();
    this.bytes = 0;
    if (this.displayed?.blob) URL.revokeObjectURL(this.displayed.url);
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
      URL.revokeObjectURL(oldest.url);
    }
    return true;
  }
}
