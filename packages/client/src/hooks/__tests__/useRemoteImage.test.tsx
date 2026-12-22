// @vitest-environment jsdom

import {
  act,
  cleanup,
  render,
  renderHook,
  waitFor,
} from "@testing-library/react";
import { type ReactNode, useRef } from "react";
import { IDBFactory } from "fake-indexeddb";
import { afterEach, describe, expect, it, vi } from "vitest";
import { asClientSummarySourceKey } from "../../lib/clientSummaryStore";
import type { YaSourceRuntime } from "../../lib/sourceRuntime";
import { SourceRuntimeProvider } from "../../lib/sourceRuntimeReact";
import { FakeSourceTransport } from "../../lib/transport";
import { useFetchedImage, useRemoteImage } from "../useRemoteImage";

const originalCreateObjectUrlDescriptor = Object.getOwnPropertyDescriptor(
  URL,
  "createObjectURL",
);
const originalRevokeObjectUrlDescriptor = Object.getOwnPropertyDescriptor(
  URL,
  "revokeObjectURL",
);

function restoreObjectProperty(
  target: object,
  name: PropertyKey,
  descriptor: PropertyDescriptor | undefined,
) {
  if (descriptor) {
    Object.defineProperty(target, name, descriptor);
  } else {
    Reflect.deleteProperty(target, name);
  }
}

function createRuntime(transport: FakeSourceTransport): YaSourceRuntime {
  return {
    sourceKey: asClientSummarySourceKey("test:remote-image"),
    transport,
    api: {} as YaSourceRuntime["api"],
    summary: {} as YaSourceRuntime["summary"],
    sessionDetails: {} as YaSourceRuntime["sessionDetails"],
  };
}

function createWrapper(runtime: YaSourceRuntime) {
  return function TestSourceRuntimeProvider({
    children,
  }: {
    children: ReactNode;
  }) {
    return (
      <SourceRuntimeProvider runtime={runtime}>
        {children}
      </SourceRuntimeProvider>
    );
  };
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  restoreObjectProperty(
    URL,
    "createObjectURL",
    originalCreateObjectUrlDescriptor,
  );
  restoreObjectProperty(
    URL,
    "revokeObjectURL",
    originalRevokeObjectUrlDescriptor,
  );
});

describe("useRemoteImage", () => {
  it("returns same-origin API paths directly", () => {
    const fetchBlob = vi.fn();
    const transport = new FakeSourceTransport({
      capabilities: { sameOriginUrls: true },
      fetchBlob,
    });

    const { result } = renderHook(
      () => useRemoteImage("/api/projects/p/upload/image.png"),
      { wrapper: createWrapper(createRuntime(transport)) },
    );

    expect(result.current).toMatchObject({
      url: "/api/projects/p/upload/image.png",
      loading: false,
      error: null,
    });
    expect(fetchBlob).not.toHaveBeenCalled();
  });

  it("fetches through the source transport when same-origin URLs are unavailable", async () => {
    const fetchBlob = vi.fn(
      async () => new Blob(["png"], { type: "image/png" }),
    );
    const transport = new FakeSourceTransport({
      kind: "secure",
      capabilities: { sameOriginUrls: false },
      fetchBlob,
    });
    Object.defineProperty(URL, "createObjectURL", {
      configurable: true,
      value: vi.fn(() => "blob:remote-image"),
    });
    Object.defineProperty(URL, "revokeObjectURL", {
      configurable: true,
      value: vi.fn(),
    });

    const { result } = renderHook(
      () => useRemoteImage("/api/projects/p/upload/image.png"),
      { wrapper: createWrapper(createRuntime(transport)) },
    );

    await waitFor(() => {
      expect(result.current.url).toBe("blob:remote-image");
    });
    expect(fetchBlob).toHaveBeenCalledWith("/projects/p/upload/image.png");
  });

  it("always fetches useFetchedImage through the source transport", async () => {
    const fetchBlob = vi.fn(
      async () => new Blob(["png"], { type: "image/png" }),
    );
    const transport = new FakeSourceTransport({
      capabilities: { sameOriginUrls: true },
      fetchBlob,
    });
    Object.defineProperty(URL, "createObjectURL", {
      configurable: true,
      value: vi.fn(() => "blob:fetched-image"),
    });
    Object.defineProperty(URL, "revokeObjectURL", {
      configurable: true,
      value: vi.fn(),
    });

    const { result } = renderHook(
      () => useFetchedImage("/api/local-image?path=%2Ftmp%2Fplot.png"),
      { wrapper: createWrapper(createRuntime(transport)) },
    );

    await waitFor(() => {
      expect(result.current.url).toBe("blob:fetched-image");
      expect(result.current.blob).toBeInstanceOf(Blob);
    });
    expect(fetchBlob).toHaveBeenCalledWith(
      "/local-image?path=%2Ftmp%2Fplot.png",
    );
  });
});

describe("useRemoteImage thumbnails", () => {
  const imagePath = "/api/projects/p/sessions/s/upload/image.png";

  function Preview() {
    const frameRef = useRef<HTMLSpanElement>(null);
    const { url } = useRemoteImage(imagePath, true, undefined, {
      apiPath: imagePath,
      width: 360,
      frameRef,
    });
    return <span ref={frameRef}>{url}</span>;
  }

  it("loads a cached or resized image near the viewport and revokes it on unmount", async () => {
    vi.stubGlobal("indexedDB", new IDBFactory());
    let visibility!: IntersectionObserverCallback;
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
    const createObjectURL = vi.fn(() => "blob:thumbnail");
    const revokeObjectURL = vi.fn();
    Object.defineProperty(URL, "createObjectURL", {
      configurable: true,
      value: createObjectURL,
    });
    Object.defineProperty(URL, "revokeObjectURL", {
      configurable: true,
      value: revokeObjectURL,
    });
    const fetchBlob = vi.fn();
    const fetchResponse = vi.fn(
      async (_path: string) =>
        new Response("webp", {
          headers: { "Content-Type": "image/webp", "X-Yep-Thumbnail": "1" },
        }),
    );
    const runtime = createRuntime(
      new FakeSourceTransport({ kind: "secure", fetchBlob, fetchResponse }),
    );
    for (const mount of [1, 2]) {
      const { container, unmount } = render(<Preview />, {
        wrapper: createWrapper(runtime),
      });
      const frame = container.firstElementChild as Element;
      const show = (isIntersecting: boolean) =>
        act(() =>
          visibility(
            [{ target: frame, isIntersecting } as IntersectionObserverEntry],
            {} as IntersectionObserver,
          ),
        );
      show(false);
      expect(createObjectURL).toHaveBeenCalledTimes(mount - 1);
      show(true);
      await waitFor(() => expect(frame.textContent).toBe("blob:thumbnail"));
      unmount();
      expect(revokeObjectURL).toHaveBeenCalledTimes(mount);
    }
    expect(fetchResponse).toHaveBeenCalledExactlyOnceWith(
      "/projects/p/sessions/s/upload/image.png?w=360",
      expect.anything(),
    );
    expect(fetchBlob).not.toHaveBeenCalled();
  });

  it("keeps the original URL where the browser can use it", () => {
    const { container } = render(<Preview />, {
      wrapper: createWrapper(createRuntime(new FakeSourceTransport())),
    });
    expect(container.textContent).toBe(imagePath);
  });
});
