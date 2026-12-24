// @vitest-environment jsdom

import { act, cleanup, render, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mediaThumbCache } from "../../lib/mediaThumbCache";
import { useMediaThumb } from "../useMediaThumb";

const { fetchResponse, runtime } = vi.hoisted(() => {
  const fetchResponse = vi.fn();
  return {
    fetchResponse,
    runtime: {
      sourceKey: "relay",
      transport: { capabilities: { sameOriginUrls: false }, fetchResponse },
    },
  };
});

vi.mock("../../contexts/SourceRuntimeContext", () => ({
  useCurrentSourceRuntime: () => runtime,
}));
vi.mock("../../lib/mediaThumbCache", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../lib/mediaThumbCache")>()),
  mediaThumbCache: {
    load: vi.fn().mockResolvedValue(null),
    store: vi.fn().mockResolvedValue(undefined),
  },
}));

let visibility: IntersectionObserverCallback;
function markVisible(elements: Element[], isIntersecting = true) {
  act(() => {
    visibility(
      elements.map(
        (target) => ({ target, isIntersecting }) as IntersectionObserverEntry,
      ),
      {} as IntersectionObserver,
    );
  });
}

function Thumb({
  id,
  video = false,
  videoThumbnails = false,
}: {
  id: string;
  video?: boolean;
  videoThumbnails?: boolean;
}) {
  const { frameRef, url } = useMediaThumb(
    { id, mediaKind: video ? "video" : "image" },
    360,
    videoThumbnails,
  );
  return <span ref={frameRef}>{url}</span>;
}

describe("useMediaThumb", () => {
  beforeEach(() => {
    fetchResponse.mockReset();
    vi.mocked(mediaThumbCache.store).mockClear();
    vi.stubGlobal(
      "IntersectionObserver",
      class {
        constructor(callback: IntersectionObserverCallback) {
          visibility = callback;
        }
        observe() {}
        unobserve() {}
        disconnect() {}
      },
    );
  });
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("waits for visibility, limits relay reads to four, and drops offscreen queued work", async () => {
    const pending: Array<(response: Response) => void> = [];
    fetchResponse.mockImplementation(
      () => new Promise<Response>((resolve) => pending.push(resolve)),
    );
    const { container } = render(
      Array.from({ length: 9 }, (_, i) => <Thumb key={i} id={String(i)} />),
    );
    expect(fetchResponse).not.toHaveBeenCalled();
    const elements = [...container.children];
    markVisible(elements);
    await waitFor(() => expect(fetchResponse).toHaveBeenCalledTimes(4));
    markVisible(elements.slice(4, 5), false);
    await act(async () => {
      for (const resolve of pending.splice(0))
        resolve(new Response(null, { status: 204 }));
    });
    expect(fetchResponse).toHaveBeenCalledTimes(8);
    expect(fetchResponse.mock.calls.map(([path]) => path)).not.toContain(
      "/media/4/thumb?w=360",
    );
    await act(async () => {
      for (const resolve of pending)
        resolve(new Response(null, { status: 204 }));
    });
  });

  it("skips videos and leaves an empty response on a stable placeholder", async () => {
    fetchResponse.mockResolvedValue(new Response(null, { status: 204 }));
    const { container } = render(
      <>
        <Thumb id="video" video />
        <Thumb id="image" />
      </>,
    );
    const elements = [...container.children];
    markVisible(elements);
    await waitFor(() => expect(fetchResponse).toHaveBeenCalledTimes(1));
    expect(fetchResponse.mock.calls[0]?.[0]).toBe("/media/image/thumb?w=360");
    expect(container.textContent).toBe("");
    markVisible(elements, false);
    markVisible(elements);
    await act(async () => {});
    expect(fetchResponse).toHaveBeenCalledTimes(1);
  });

  it("retries a 503 on scroll re-entry and suppresses further requests after a 204", async () => {
    fetchResponse
      .mockResolvedValueOnce(new Response("Try again", { status: 503 }))
      .mockResolvedValueOnce(new Response(null, { status: 204 }));
    const { container } = render(<Thumb id="image" />);
    const elements = [...container.children];

    markVisible(elements);
    await act(async () => {});
    expect(fetchResponse).toHaveBeenCalledTimes(1);

    markVisible(elements, false);
    markVisible(elements);
    await act(async () => {});
    expect(fetchResponse).toHaveBeenCalledTimes(2);

    markVisible(elements, false);
    markVisible(elements);
    await act(async () => {});
    expect(fetchResponse).toHaveBeenCalledTimes(2);
    expect(container.textContent).toBe("");
  });

  it("suppresses a 404 rejected by the source transport", async () => {
    fetchResponse.mockRejectedValue(
      Object.assign(new Error("Not found"), { status: 404 }),
    );
    const { container } = render(<Thumb id="image" />);
    const elements = [...container.children];

    markVisible(elements);
    await act(async () => {});
    expect(fetchResponse).toHaveBeenCalledTimes(1);

    markVisible(elements, false);
    markVisible(elements);
    await act(async () => {});
    expect(fetchResponse).toHaveBeenCalledTimes(1);
  });

  it("revokes the blob URL when the thumbnail leaves the load window", async () => {
    vi.stubGlobal(
      "URL",
      class extends URL {
        static override createObjectURL = vi.fn(() => "blob:preview");
        static override revokeObjectURL = vi.fn();
      },
    );
    fetchResponse.mockResolvedValue(
      new Response("preview", { headers: { "content-type": "image/webp" } }),
    );
    const { container } = render(<Thumb id="image" />);
    const elements = [...container.children];
    markVisible(elements);
    await waitFor(() => expect(container.textContent).toBe("blob:preview"));
    markVisible(elements, false);
    expect(URL.revokeObjectURL).toHaveBeenCalledWith("blob:preview");
    expect(container.textContent).toBe("");
  });

  const webp = { "content-type": "image/webp" };
  const weak = { etag: 'W/"original"' };
  it.each([
    ["a marked thumbnail", { ...webp, "x-yep-thumbnail": "1" }, true],
    ["an older server's thumbnail", { ...webp, etag: '"thumb"' }, true],
    ["a small WebP original", { ...webp, ...weak }, false],
    ["a PNG original", { "content-type": "image/png", ...weak }, false],
    ["an unidentified image", webp, false],
  ])(
    "displays %s and caches only thumbnails",
    async (_name, headers, cached) => {
      vi.stubGlobal(
        "URL",
        class extends URL {
          static override createObjectURL = vi.fn(() => "blob:preview");
          static override revokeObjectURL = vi.fn();
        },
      );
      fetchResponse.mockResolvedValue(
        new Response("image", { headers: headers as HeadersInit }),
      );
      const { container } = render(<Thumb id="image" />);
      markVisible([...container.children]);
      await waitFor(() => expect(container.textContent).toBe("blob:preview"));
      expect(mediaThumbCache.store).toHaveBeenCalledTimes(cached ? 1 : 0);
    },
  );

  it("loads video thumbnails when videoThumbnails is enabled", async () => {
    vi.stubGlobal(
      "URL",
      class extends URL {
        static override createObjectURL = vi.fn(() => "blob:video-poster");
        static override revokeObjectURL = vi.fn();
      },
    );
    fetchResponse.mockResolvedValue(
      new Response("poster", { headers: { "content-type": "image/webp" } }),
    );
    const { container } = render(<Thumb id="clip-1" video videoThumbnails />);
    const elements = [...container.children];
    markVisible(elements);
    await waitFor(() =>
      expect(container.textContent).toBe("blob:video-poster"),
    );
    expect(fetchResponse).toHaveBeenCalledTimes(1);
    expect(fetchResponse.mock.calls[0]?.[0]).toBe("/media/clip-1/thumb?w=360");
  });
});
