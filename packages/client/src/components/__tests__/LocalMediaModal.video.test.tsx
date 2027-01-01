import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { useState } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { I18nProvider } from "../../i18n";
import { asClientSummarySourceKey } from "../../lib/clientSummaryStore";
import {
  clearCurrentSessionViewer,
  getSessionViewerSnapshot,
  useSessionViewerController,
} from "../../lib/sessionViewerController";
import { SourceRuntimeProvider } from "../../lib/sourceRuntimeReact";
import type { YaSourceRuntime } from "../../lib/sourceRuntimeTypes";
import {
  canStreamViewerMedia,
  registerStreamedMedia,
} from "../../lib/streamedMedia";
import { FakeSourceTransport } from "../../lib/transport";
import type { SourceTransport } from "../../lib/transport/types";
import { LocalMediaModal, type MediaSlideTarget } from "../LocalMediaModal";
import { SessionViewerProvider } from "../SessionManagedViewer";

vi.mock("../../lib/streamedMedia", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../lib/streamedMedia")>()),
  canStreamViewerMedia: vi.fn(() => true),
  registerStreamedMedia: vi.fn(),
}));

type FetchStream = NonNullable<SourceTransport["fetchStream"]>;

const play = vi.fn(() => Promise.resolve());
const pause = vi.fn();
const release = vi.fn();
const revokeObjectURL = vi.fn();
const MIB = 1024 * 1024;

beforeEach(() => {
  let urls = 0;
  let streams = 0;
  vi.stubGlobal(
    "URL",
    class extends URL {
      static override createObjectURL = () => `blob:${++urls}`;
      static override revokeObjectURL = revokeObjectURL;
    },
  );
  vi.spyOn(HTMLMediaElement.prototype, "play").mockImplementation(play);
  vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(pause);
  vi.mocked(canStreamViewerMedia).mockReturnValue(true);
  vi.mocked(registerStreamedMedia).mockReset();
  vi.mocked(registerStreamedMedia).mockImplementation(
    async (_path, fileName) => ({
      url: `https://app.test/__ya-media/${++streams}/${fileName}`,
      release,
    }),
  );
});

afterEach(() => {
  act(() => clearCurrentSessionViewer());
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  for (const mock of [play, pause, release, revokeObjectURL]) mock.mockClear();
});

/** A relayed body the test sends one piece at a time. */
function controlledStream(total: number, type: string) {
  let controller!: ReadableStreamDefaultController<Uint8Array>;
  const body = new ReadableStream<Uint8Array>({
    start: (value) => {
      controller = value;
    },
  });
  return {
    close: () => controller.close(),
    fail: () => controller.error(new Error("Relay closed")),
    response: new Response(body, {
      headers: { "content-length": String(total), "content-type": type },
    }),
    send: (bytes: number) => controller.enqueue(new Uint8Array(bytes)),
  };
}

function relayTransport(fetchStream: FetchStream): SourceTransport {
  return Object.assign(new FakeSourceTransport({ kind: "secure" }), {
    fetchStream,
  });
}

function renderModal(ui: React.ReactNode, transport: SourceTransport) {
  const runtime: YaSourceRuntime = {
    sourceKey: asClientSummarySourceKey("test:video-modal"),
    transport,
    api: {} as YaSourceRuntime["api"],
    summary: {} as YaSourceRuntime["summary"],
    sessionDetails: {} as YaSourceRuntime["sessionDetails"],
  };
  return render(
    <I18nProvider>
      <SourceRuntimeProvider runtime={runtime}>{ui}</SourceRuntimeProvider>
    </I18nProvider>,
  );
}

function Slideshow({ slides }: { slides: readonly string[] }) {
  const [index, setIndex] = useState(0);
  const step = (delta: number) =>
    setIndex((current) => (current + delta + slides.length) % slides.length);
  const path = slides[index] ?? "";
  return (
    <LocalMediaModal
      path={path}
      mediaType={path.endsWith(".png") ? "image" : "video"}
      imageNavigation={{
        count: slides.length,
        current: index + 1,
        onNext: () => step(1),
        onPrevious: () => step(-1),
      }}
      prefetchTargets={NO_PREFETCH}
      onClose={() => {}}
    />
  );
}
const NO_PREFETCH: MediaSlideTarget[] = [];

const findVideo = (name: string) =>
  screen.findByLabelText<HTMLVideoElement>(name, { selector: "video" });

describe("LocalMediaModal video", () => {
  it("parks a video in the image viewer's modal and pauses it", async () => {
    function Restore() {
      const viewer = useSessionViewerController();
      return viewer ? (
        <button type="button" onClick={viewer.restore}>
          Restore viewer
        </button>
      ) : null;
    }
    const clicked: HTMLAnchorElement[] = [];
    vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(function (
      this: HTMLAnchorElement,
    ) {
      clicked.push(this);
    });
    renderModal(
      <SessionViewerProvider sessionId="session-1">
        <LocalMediaModal
          path="/tmp/clip.mp4"
          mediaType="video"
          onClose={() => {}}
        />
        <Restore />
      </SessionViewerProvider>,
      new FakeSourceTransport(),
    );

    const video = await findVideo("clip.mp4");
    const url = "/api/local-image?path=%2Ftmp%2Fclip.mp4";
    expect(video.getAttribute("src")).toBe(url);
    const dialog = screen.getByRole("dialog");
    expect(dialog.hasAttribute("data-modal-image-viewer")).toBe(true);
    expect(
      within(dialog)
        .getByRole("toolbar", { name: "Video view controls" })
        .closest("[data-modal-header]"),
    ).not.toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "Download clip.mp4" }));
    expect(clicked.map((link) => link.getAttribute("href"))).toEqual([url]);

    expect(pause).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Minimize" }));
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(pause).toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Restore viewer" }));
    expect(await findVideo("clip.mp4")).toBe(video);
    expect(play).not.toHaveBeenCalled();
  });

  it("streams a relayed video, then shows a failed stream's Blob download", async () => {
    const bytes = controlledStream(4 * MIB, "video/mp4");
    const fetchStream = vi.fn<FetchStream>(async () => bytes.response);
    const { unmount } = renderModal(
      <LocalMediaModal
        path="/tmp/clip.mp4"
        mediaType="video"
        onClose={() => {}}
      />,
      relayTransport(fetchStream),
    );

    const streamed = await findVideo("clip.mp4");
    expect(streamed.getAttribute("src")).toBe(
      "https://app.test/__ya-media/1/clip.mp4",
    );
    expect(fetchStream).not.toHaveBeenCalled();

    fireEvent.error(streamed);
    expect(release).toHaveBeenCalledTimes(1);
    expect(
      screen.queryByLabelText("clip.mp4", { selector: "video" }),
    ).toBeNull();
    const bar = screen.getByRole("progressbar", { name: "Loading clip.mp4…" });
    expect(bar.hasAttribute("aria-valuenow")).toBe(false);
    await act(async () => bytes.send(MIB));
    await waitFor(() => expect(bar.getAttribute("aria-valuenow")).toBe("25"));
    expect(screen.getByText("1.0 / 4.0 MB (25%)")).toBeTruthy();

    await act(async () => {
      bytes.send(3 * MIB);
      bytes.close();
    });
    const played = await findVideo("clip.mp4");
    expect(played.getAttribute("src")).toBe("blob:1");
    expect(registerStreamedMedia).toHaveBeenCalledTimes(1);

    // Bytes already held cannot be fetched into something playable.
    fireEvent.error(played);
    expect((await screen.findByRole("alert")).textContent).toBe(
      "This browser cannot play this file.",
    );
    expect(fetchStream).toHaveBeenCalledTimes(1);
    unmount();
    expect(revokeObjectURL).toHaveBeenCalledWith("blob:1");
  });

  it("loads a Blob when the worker does not register the stream", async () => {
    vi.mocked(registerStreamedMedia).mockResolvedValue(null);
    const fetchStream = vi.fn<FetchStream>(
      async () => new Response("video", { status: 200 }),
    );
    renderModal(
      <LocalMediaModal
        path="/tmp/clip.mp4"
        mediaType="video"
        onClose={() => {}}
      />,
      relayTransport(fetchStream),
    );
    expect((await findVideo("clip.mp4")).getAttribute("src")).toBe("blob:1");
    expect(fetchStream).toHaveBeenCalledTimes(1);
  });

  it("releases a registration that finishes after the viewer closed", async () => {
    let register!: (handle: { url: string; release: () => void }) => void;
    vi.mocked(registerStreamedMedia).mockReturnValue(
      new Promise((resolve) => {
        register = resolve;
      }),
    );
    const fetchStream = vi.fn<FetchStream>();
    const { unmount } = renderModal(
      <LocalMediaModal
        path="/tmp/clip.mp4"
        mediaType="video"
        onClose={() => {}}
      />,
      relayTransport(fetchStream),
    );
    await waitFor(() => expect(registerStreamedMedia).toHaveBeenCalled());
    unmount();
    await act(async () => register({ url: "late", release }));
    expect(release).toHaveBeenCalledTimes(1);
    expect(fetchStream).not.toHaveBeenCalled();
  });

  it("steps between images and videos with arrows and keeps the focused button", async () => {
    const png = controlledStream(4 * MIB, "image/png");
    const fetchStream = vi
      .fn<FetchStream>()
      .mockResolvedValueOnce(new Response("png"))
      .mockResolvedValueOnce(png.response);
    renderModal(
      <Slideshow slides={["/tmp/one.png", "/tmp/two.mp4", "/tmp/three.png"]} />,
      relayTransport(fetchStream),
    );
    await screen.findByRole("img", { name: "one.png" });
    const nextImage = screen.getByRole("button", { name: "Next image" });
    nextImage.focus();
    fireEvent.keyDown(nextImage, { key: "ArrowRight" });
    const video = await findVideo("two.mp4");
    expect(screen.getByText("2 of 3")).toBeTruthy();
    const next = screen.getByRole("button", { name: "Next media" });
    expect(document.activeElement).toBe(next);

    // Arrows on the seek slider belong to the video.
    Object.defineProperties(video, {
      currentTime: { configurable: true, value: 0, writable: true },
      duration: { configurable: true, value: 60 },
    });
    fireEvent.loadedMetadata(video);
    const seek = screen.getByRole("slider", { name: "Seek" });
    seek.focus();
    fireEvent.keyDown(seek, { key: "ArrowRight" });
    expect(video.currentTime).toBe(5);
    expect(screen.getByText("2 of 3")).toBeTruthy();

    // The outgoing video stays, paused, above the incoming bytes, but its
    // stream ends.
    fireEvent.keyDown(video, { key: "ArrowRight" });
    expect(screen.getByLabelText("two.mp4", { selector: "video" })).toBe(video);
    expect(pause).toHaveBeenCalled();
    expect(release).toHaveBeenCalledTimes(1);
    await act(async () => png.send(2 * MIB));
    expect(
      await screen.findByText(
        "3 of 3 · Loading three.png (2.0 / 4.0 MB · 50%)",
      ),
    ).toBeTruthy();

    // Its late failure is not the incoming slide's.
    fireEvent.error(video);
    expect(screen.queryByRole("alert")).toBeNull();
    await act(async () => png.close());
    await screen.findByRole("img", { name: "three.png" });
    expect(release).toHaveBeenCalledTimes(1);

    fireEvent.keyDown(document.body, { key: "ArrowLeft" });
    await findVideo("two.mp4");
    expect(registerStreamedMedia).toHaveBeenCalledTimes(2);
    expect(fetchStream).toHaveBeenCalledTimes(2);
  });

  it("streams a slide again after a quick step away and back", async () => {
    const released: string[] = [];
    let pending: (() => void) | undefined;
    let streams = 0;
    vi.mocked(registerStreamedMedia).mockImplementation(
      async (_path, fileName, _transport, options) => {
        const url = `https://app.test/__ya-media/${++streams}/${fileName}`;
        if (fileName === "two.mp4") {
          await new Promise<void>((resolve) => {
            pending = resolve;
            options?.signal?.addEventListener("abort", () => resolve());
          });
          if (options?.signal?.aborted) return null;
        }
        return { url, release: () => released.push(url) };
      },
    );
    renderModal(
      <Slideshow slides={["/tmp/one.mp4", "/tmp/two.mp4"]} />,
      relayTransport(vi.fn<FetchStream>()),
    );
    const first = (await findVideo("one.mp4")).getAttribute("src");
    const arrow = (key: string) => fireEvent.keyDown(document.body, { key });

    arrow("ArrowRight");
    await waitFor(() => expect(pending).toBeDefined());
    expect(released).toEqual([first]);
    expect(
      screen.getByRole<HTMLButtonElement>("button", { name: "Play" }).disabled,
    ).toBe(true);
    arrow("ArrowLeft");
    // The video on screen is the requested one, but nothing serves it.
    expect(screen.getByText("1 of 2 · Loading one.mp4…")).toBeTruthy();
    await waitFor(() =>
      expect(
        screen
          .getByLabelText("one.mp4", { selector: "video" })
          .getAttribute("src"),
      ).toBe("https://app.test/__ya-media/3/one.mp4"),
    );
    expect(
      screen.getByRole<HTMLButtonElement>("button", { name: "Play" }).disabled,
    ).toBe(false);
    expect(screen.queryByRole("alert")).toBeNull();
    expect(released).toEqual([first]);
  });

  it("registers again when the page returns from the back/forward cache", async () => {
    renderModal(
      <LocalMediaModal
        path="/tmp/clip.mp4"
        mediaType="video"
        onClose={() => {}}
      />,
      relayTransport(vi.fn<FetchStream>()),
    );
    await findVideo("clip.mp4");
    await act(async () => {
      fireEvent(
        window,
        Object.assign(new Event("pageshow"), { persisted: true }),
      );
    });
    expect((await findVideo("clip.mp4")).getAttribute("src")).toBe(
      "https://app.test/__ya-media/2/clip.mp4",
    );
    expect(release).toHaveBeenCalledTimes(1);
  });

  it("leaves no live video behind a slide that fails to load", async () => {
    const fetchStream = vi.fn<FetchStream>(async () => {
      throw new Error("Relay closed");
    });
    renderModal(
      <Slideshow slides={["/tmp/one.mp4", "/tmp/two.png"]} />,
      relayTransport(fetchStream),
    );
    const video = await findVideo("one.mp4");
    fireEvent.keyDown(document.body, { key: "ArrowRight" });
    expect((await screen.findByRole("alert")).textContent).toContain(
      "Relay closed",
    );
    expect(release).toHaveBeenCalledTimes(1);
    play.mockClear();
    fireEvent.click(video);
    expect(play).not.toHaveBeenCalled();
    expect(
      screen.getByRole<HTMLButtonElement>("button", { name: "Play" }).disabled,
    ).toBe(true);

    fireEvent.keyDown(document.body, { key: "ArrowLeft" });
    await waitFor(() => expect(registerStreamedMedia).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(screen.queryByRole("alert")).toBeNull());
  });

  it("drops its parked viewer when its media has no path to register", async () => {
    const ui = (filePath: string | null) => (
      <I18nProvider>
        <SessionViewerProvider sessionId="session-1">
          <LocalMediaModal
            path="/tmp/clip.mp4"
            filePath={filePath}
            mediaType="video"
            onClose={() => {}}
          />
        </SessionViewerProvider>
      </I18nProvider>
    );
    const view = render(ui("/tmp/clip.mp4"));
    await findVideo("clip.mp4");
    fireEvent.click(screen.getByRole("button", { name: "Minimize" }));
    expect(getSessionViewerSnapshot()?.minimized).toBe(true);
    view.rerender(ui(null));
    expect(getSessionViewerSnapshot()).toBeNull();
    expect(screen.getByRole("dialog")).toBeTruthy();
  });

  it("falls back for streamed audio with the same progress", async () => {
    const bytes = controlledStream(2 * MIB, "audio/mpeg");
    renderModal(
      <LocalMediaModal
        path="/tmp/take.mp3"
        mediaType="audio"
        onClose={() => {}}
      />,
      relayTransport(async () => bytes.response),
    );
    const dialog = screen.getByRole("dialog");
    await waitFor(() => expect(dialog.querySelector("audio")).toBeTruthy());
    const audio = dialog.querySelector("audio");
    if (!audio) return;
    expect(audio.getAttribute("src")).toContain("/__ya-media/");
    fireEvent.error(audio);
    await act(async () => bytes.send(MIB));
    expect(await screen.findByText("1.0 / 2.0 MB (50%)")).toBeTruthy();
    await act(async () => bytes.fail());
    expect((await screen.findByRole("alert")).textContent).toBe("Relay closed");
  });
});
