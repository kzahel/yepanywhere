import {
  createFrameScrollTracker,
  readFrameScroll,
  trackFrameScroll,
} from "@yep-anywhere/shared/find/frameScroll";
import { cleanup, fireEvent, render } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { useArtifactScroll } from "../useArtifactScroll";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

function Preview({ file, revision }: { file: string; revision: number }) {
  const load = useArtifactScroll(file, revision);
  return <iframe title="preview" srcDoc="" onLoad={load} />;
}

it("restores the scriptless preview on reload only while its identity matches", () => {
  const { container, rerender } = render(<Preview file="a" revision={0} />);
  const frame = container.querySelector("iframe")!;
  const view = frame.contentWindow!;
  const scroll = vi.spyOn(view, "scrollTo").mockImplementation(() => {});
  fireEvent.load(frame);
  Object.defineProperty(view, "scrollY", { value: 812 });
  fireEvent.scroll(view.document);
  rerender(<Preview file="a" revision={1} />);
  fireEvent.load(frame);
  expect(scroll).toHaveBeenCalledWith({
    left: 0,
    top: 812,
    behavior: "instant",
  });
  scroll.mockClear();
  fireEvent.scroll(view.document);
  rerender(<Preview file="b" revision={2} />);
  fireEvent.load(frame);
  expect(scroll).not.toHaveBeenCalled();
});

it("keeps a panel scrolled by the reader before load instead of restoring over it", () => {
  const tracker = createFrameScrollTracker(document)!;
  const form = document.createElement("form");
  form.innerHTML = '<input name="id">';
  document.body.append(form);
  const report = vi.fn();
  try {
    fireEvent.wheel(form);
    form.scrollTop = 240;
    fireEvent.scroll(form);
    tracker.connect({ x: 0, y: 90 }, report);
    expect(report).toHaveBeenCalledWith({
      x: 0,
      y: 0,
      panel: { x: 0, y: 240, id: "", path: expect.any(Array) },
    });
  } finally {
    form.remove();
    tracker.stop();
  }
});

it("retains the requested position while the page is too short and bounds retries", () => {
  vi.useFakeTimers();
  const scroll = vi.spyOn(window, "scrollTo").mockImplementation(() => {});
  const report = vi.fn();
  const stop = trackFrameScroll(document, { x: 0, y: 520 }, report);
  try {
    fireEvent.scroll(document);
    vi.advanceTimersByTime(500);
    expect(report).not.toHaveBeenCalled();
    const attempts = scroll.mock.calls.length;
    vi.advanceTimersByTime(2000);
    expect(scroll.mock.calls.length).toBeGreaterThan(attempts);
    scroll.mockClear();
    vi.advanceTimersByTime(5000);
    expect(scroll).not.toHaveBeenCalled();
    fireEvent.scroll(document);
    expect(report).toHaveBeenCalledOnce();
  } finally {
    stop();
    vi.useRealTimers();
  }
});

it("cancels pending font restoration when the reader navigates", async () => {
  const scroll = vi.spyOn(window, "scrollTo").mockImplementation(() => {});
  const ready = Promise.resolve();
  const doc = document.implementation.createHTMLDocument();
  Object.defineProperties(doc, {
    defaultView: { value: window },
    fonts: { value: { ready } },
  });
  const stop = trackFrameScroll(doc, { x: 32, y: 520 }, vi.fn());
  try {
    fireEvent.keyDown(doc, { key: "PageDown" });
    await ready;
    expect(scroll).toHaveBeenCalledTimes(1);
  } finally {
    stop();
  }
});

it("rejects malformed frame reports and copies only bounded scroll data", () => {
  const point = { x: 0, y: 12 };
  const panel = { ...point, id: "notes", path: [2, 0] };
  expect(readFrameScroll({ ...point, extra: true, panel })).toEqual({
    ...point,
    panel,
  });
  expect(readFrameScroll({ ...point, y: Infinity })).toBeUndefined();
  for (const path of [[-1], ["id"], Array(25).fill(0)])
    expect(
      readFrameScroll({ ...point, panel: { ...panel, path } }),
    ).toBeUndefined();
});
