import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
} from "@testing-library/react";
import { type ComponentProps, StrictMode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { I18nProvider } from "../../i18n";
import { VideoViewer } from "../VideoViewer";

/** jsdom has no media engine, so the element's state is driven by hand. */
function setMedia(video: HTMLVideoElement, values: Record<string, unknown>) {
  for (const [name, value] of Object.entries(values)) {
    Object.defineProperty(video, name, {
      configurable: true,
      value,
      writable: true,
    });
  }
}

function viewer(props: Partial<ComponentProps<typeof VideoViewer>> = {}) {
  return (
    <StrictMode>
      <I18nProvider>
        <VideoViewer fileName="clip.mp4" url="/clip.mp4" {...props} />
      </I18nProvider>
    </StrictMode>
  );
}

function getVideo(): HTMLVideoElement {
  return screen.getByLabelText<HTMLVideoElement>("clip.mp4");
}

function loadClip(duration = 105) {
  const video = getVideo();
  setMedia(video, {
    buffered: {
      end: (index: number) => [20, 60][index],
      length: 2,
      start: (index: number) => [0, 40][index],
    },
    duration,
    videoHeight: 1080,
    videoWidth: 1920,
  });
  fireEvent.loadedMetadata(video);
  return video;
}

function pointer(
  target: Element,
  type: string,
  values: { clientX?: number; pointerId?: number; pointerType?: string },
) {
  const event = new MouseEvent(type, {
    bubbles: true,
    cancelable: true,
    clientX: values.clientX ?? 0,
  });
  Object.defineProperties(event, {
    pointerId: { value: values.pointerId ?? 1 },
    pointerType: { value: values.pointerType ?? "touch" },
  });
  fireEvent(target, event);
}

const play = vi.fn(function (this: HTMLVideoElement) {
  setMedia(this, { paused: false });
  this.dispatchEvent(new Event("play"));
  return Promise.resolve();
});
const pause = vi.fn(function (this: HTMLVideoElement) {
  setMedia(this, { paused: true });
  this.dispatchEvent(new Event("pause"));
});

beforeEach(() => {
  play.mockClear();
  pause.mockClear();
  vi.spyOn(HTMLMediaElement.prototype, "play").mockImplementation(play);
  vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(pause);
  Object.defineProperty(Element.prototype, "setPointerCapture", {
    configurable: true,
    value: vi.fn(),
  });
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  Reflect.deleteProperty(Element.prototype, "setPointerCapture");
});

describe("VideoViewer playback", () => {
  it("plays and pauses from the video and the bar, without native controls", () => {
    render(viewer());
    const video = loadClip();
    expect(video.controls).toBe(false);
    expect(video.autoplay).toBe(false);

    fireEvent.click(screen.getByRole("button", { name: "Play" }));
    expect(play).toHaveBeenCalledTimes(1);
    fireEvent.click(video);
    expect(pause).toHaveBeenCalledTimes(1);
    expect(screen.getByRole("button", { name: "Play" })).toBeTruthy();
  });

  it("does not take the click that ends a pan or pinch for a tap", () => {
    render(viewer());
    const video = loadClip();

    pointer(video, "pointerdown", { clientX: 100 });
    pointer(video, "pointermove", { clientX: 140 });
    pointer(video, "pointerup", { clientX: 140 });
    fireEvent.click(video);
    expect(play).not.toHaveBeenCalled();

    pointer(video, "pointerdown", { clientX: 100, pointerId: 1 });
    pointer(video, "pointerdown", { clientX: 200, pointerId: 2 });
    pointer(video, "pointermove", { clientX: 300, pointerId: 2 });
    pointer(video, "pointerup", { clientX: 300, pointerId: 2 });
    pointer(video, "pointerup", { clientX: 100, pointerId: 1 });
    fireEvent.click(video);
    expect(play).not.toHaveBeenCalled();

    pointer(video, "pointerdown", { clientX: 100 });
    pointer(video, "pointerup", { clientX: 100 });
    fireEvent.click(video);
    expect(play).toHaveBeenCalledTimes(1);
  });

  it("does not take a still two-finger touch for a tap", () => {
    render(viewer());
    const video = loadClip();
    pointer(video, "pointerdown", { clientX: 100, pointerId: 1 });
    pointer(video, "pointerdown", { clientX: 200, pointerId: 2 });
    pointer(video, "pointerup", { clientX: 200, pointerId: 2 });
    pointer(video, "pointerup", { clientX: 100, pointerId: 1 });
    fireEvent.click(video);
    expect(play).not.toHaveBeenCalled();
  });

  it("forgets a pointer whose capture is lost", () => {
    render(viewer());
    const video = loadClip();
    const captured = vi.mocked(Element.prototype.setPointerCapture);
    pointer(video, "pointerdown", { clientX: 100, pointerId: 1 });
    // A child losing its implicit capture to the stage ends nothing.
    pointer(video, "lostpointercapture", { pointerId: 1 });
    pointer(video, "pointerdown", { clientX: 200, pointerId: 2 });
    const stage = captured.mock.contexts[0] as Element;
    pointer(stage, "lostpointercapture", { pointerId: 1 });
    pointer(stage, "lostpointercapture", { pointerId: 2 });

    // With a stale pointer left, this finger would count as a second one.
    pointer(video, "pointerdown", { clientX: 100, pointerId: 3 });
    pointer(video, "pointerup", { clientX: 100, pointerId: 3 });
    fireEvent.click(video);
    expect(play).toHaveBeenCalledTimes(1);
  });

  it("keeps an outgoing video paused whatever tries to play it", () => {
    const { rerender } = render(viewer({ autoPlay: true }));
    const video = loadClip();
    fireEvent.click(screen.getByRole("button", { name: "Play" }));
    play.mockClear();
    rerender(viewer({ autoPlay: true, outgoing: true }));
    expect(video.paused).toBe(true);
    expect(video.autoplay).toBe(false);
    for (const name of ["Play", "Mute"])
      expect(
        screen.getByRole<HTMLButtonElement>("button", { name }).disabled,
      ).toBe(true);
    expect(screen.getByRole<HTMLInputElement>("slider").disabled).toBe(true);
    fireEvent.click(video);
    expect(play).not.toHaveBeenCalled();
    // A media key starts the element itself.
    act(() => void video.play());
    expect(video.paused).toBe(true);
  });

  it("pauses when its viewer is parked and does not resume", () => {
    const { rerender } = render(viewer({ autoPlay: true }));
    const video = loadClip();
    expect(video.autoplay).toBe(true);
    fireEvent.click(screen.getByRole("button", { name: "Play" }));
    play.mockClear();
    pause.mockClear();

    rerender(viewer({ autoPlay: true, paused: true }));
    expect(pause).toHaveBeenCalledTimes(1);
    rerender(viewer({ autoPlay: true }));
    expect(play).not.toHaveBeenCalled();
  });

  it("cycles the speed and toggles sound", () => {
    render(viewer());
    const video = loadClip();
    const rates = [1.5, 2, 0.5, 1].map(() => {
      fireEvent.click(screen.getByRole("button", { name: /^Playback speed/ }));
      return video.playbackRate;
    });
    expect(rates).toEqual([1.5, 2, 0.5, 1]);

    fireEvent.click(screen.getByRole("button", { name: "Mute" }));
    expect(video.muted).toBe(true);
    fireEvent.click(screen.getByRole("button", { name: "Unmute" }));
    expect(video.muted).toBe(false);
  });
});

describe("VideoViewer seek bar", () => {
  it("shows the position, and hours only for long videos", () => {
    render(viewer());
    const video = loadClip();
    setMedia(video, { currentTime: 12 });
    fireEvent.timeUpdate(video);
    expect(screen.getByText("0:12 / 1:45")).toBeTruthy();
    expect(screen.getByRole("slider").getAttribute("aria-valuetext")).toBe(
      "0:12 of 1:45",
    );

    setMedia(video, { currentTime: 3725, duration: 7200 });
    fireEvent.durationChange(video);
    expect(screen.getByText("1:02:05 / 2:00:00")).toBeTruthy();
  });

  it("seeks with arrows before a slideshow's capturing listener sees them", () => {
    const changeSlide = vi.fn();
    document.addEventListener("keydown", changeSlide, true);
    render(viewer());
    const video = loadClip();
    const slider = screen.getByRole("slider", { name: "Seek" });

    fireEvent.change(slider, { target: { value: "50" } });
    expect(video.currentTime).toBe(50);
    fireEvent.seeked(video);
    fireEvent.keyDown(slider, { key: "ArrowRight" });
    expect(video.currentTime).toBe(55);
    fireEvent.seeked(video);
    fireEvent.keyDown(slider, { key: "ArrowLeft" });
    expect(video.currentTime).toBe(50);
    expect(changeSlide).not.toHaveBeenCalled();

    fireEvent.keyDown(screen.getByRole("button", { name: "Mute" }), {
      key: "ArrowRight",
    });
    expect(changeSlide).toHaveBeenCalledTimes(1);
    document.removeEventListener("keydown", changeSlide, true);
  });

  it("cannot seek a stream that reports no end", () => {
    render(viewer());
    loadClip(Number.POSITIVE_INFINITY);
    expect(screen.getByRole<HTMLInputElement>("slider").disabled).toBe(true);
    expect(screen.getByText("0:00")).toBeTruthy();
  });
});

describe("VideoViewer stage", () => {
  it("zooms to the video's natural size", () => {
    render(viewer());
    const video = loadClip();
    fireEvent.click(screen.getByRole("radio", { name: "100%" }));
    expect(video.style.width).toBe("1920px");
    expect(video.style.height).toBe("1080px");
  });

  it("shows buffering until playback continues, and reports failures", () => {
    const onError = vi.fn();
    render(viewer({ onError }));
    const video = loadClip();
    expect(screen.queryByText("Buffering…")).toBeNull();
    fireEvent.waiting(video);
    expect(screen.getByText("Buffering…")).toBeTruthy();
    fireEvent.playing(video);
    expect(screen.queryByText("Buffering…")).toBeNull();

    fireEvent.waiting(video);
    act(() => void video.dispatchEvent(new Event("error")));
    expect(screen.queryByText("Buffering…")).toBeNull();
    expect(onError).toHaveBeenCalledTimes(1);
  });

  it("shows the transfer, with playback disabled, until there is a URL", () => {
    render(
      viewer({
        downloadProgress: null,
        loadingFileName: "clip.mp4",
        url: undefined,
      }),
    );
    expect(
      screen.getByRole("progressbar", { name: "Loading clip.mp4…" }),
    ).toBeTruthy();
    expect(
      screen.getByRole<HTMLButtonElement>("button", { name: "Play" }).disabled,
    ).toBe(true);
  });
});
