import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { LinkedFileViewer } from "../../components/LinkedFileViewer";
import { I18nProvider } from "../../i18n";
import { asClientSummarySourceKey } from "../../lib/clientSummaryStore";
import type { FileViewerSource } from "../../lib/fileViewerTypes";
import type { MediaProgressListener } from "../../lib/localMediaSource";
import { SourceRuntimeProvider } from "../../lib/sourceRuntimeReact";
import type { YaSourceRuntime } from "../../lib/sourceRuntimeTypes";
import { registerStreamedMedia } from "../../lib/streamedMedia";
import { FakeSourceTransport } from "../../lib/transport";

vi.mock("../../lib/streamedMedia", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../lib/streamedMedia")>()),
  registerStreamedMedia: vi.fn(),
}));

const release = vi.fn();
const MIB = 1024 * 1024;

beforeEach(() => {
  vi.stubGlobal(
    "URL",
    class extends URL {
      static override createObjectURL = () => "blob:whole-file";
      static override revokeObjectURL = () => {};
    },
  );
  vi.mocked(registerStreamedMedia).mockReset();
  vi.mocked(registerStreamedMedia).mockResolvedValue({
    url: "https://app.test/__ya-media/1/demo",
    release,
  });
});
afterEach(() => {
  cleanup();
  release.mockClear();
  vi.unstubAllGlobals();
});

function open(path: string, mimeType: string) {
  let finish!: (blob: Blob) => void;
  let report: MediaProgressListener | undefined;
  let signal: AbortSignal | undefined;
  const rawUrl = `/api/projects/p/files/raw?path=${path}`;
  const loadFile = vi.fn<FileViewerSource["loadFile"]>(async () => ({
    metadata: { path, size: 2048, mimeType, isText: false },
    rawUrl,
  }));
  const source: FileViewerSource = {
    loadFile,
    fetchRawFileBlob: vi.fn((_file, _path, _download, options) => {
      report = options?.onProgress;
      signal = options?.signal;
      return new Promise<Blob>((resolve) => {
        finish = resolve;
      });
    }),
    getRawFileStreamPath: (file) => file.rawUrl ?? null,
  };
  const transport = new FakeSourceTransport({ kind: "secure" });
  const runtime: YaSourceRuntime = {
    sourceKey: asClientSummarySourceKey("test:raw-object-url"),
    transport,
    api: {} as YaSourceRuntime["api"],
    summary: {} as YaSourceRuntime["summary"],
    sessionDetails: {} as YaSourceRuntime["sessionDetails"],
  };
  const viewer = (filePath: string) => (
    <I18nProvider>
      <SourceRuntimeProvider runtime={runtime}>
        <LinkedFileViewer projectId="p" filePath={filePath} source={source} />
      </SourceRuntimeProvider>
    </I18nProvider>
  );
  const view = render(viewer(path));
  return {
    ...view,
    finish: (blob: Blob) => act(async () => finish(blob)),
    loadFile,
    navigate: (filePath: string) => view.rerender(viewer(filePath)),
    rawUrl,
    report: (loaded: number) => act(() => report?.({ loaded, total: 4 * MIB })),
    signal: () => signal,
    source,
    transport,
  };
}

it("streams a relayed video and falls back to the whole file with progress", async () => {
  const viewer = open("demo.mp4", "video/mp4");
  const streamed = await screen.findByLabelText<HTMLVideoElement>("demo.mp4");
  expect(streamed.getAttribute("src")).toContain("/__ya-media/");
  expect(registerStreamedMedia).toHaveBeenCalledExactlyOnceWith(
    viewer.rawUrl,
    "demo.mp4",
    viewer.transport,
    { contentType: "video/mp4", signal: expect.any(AbortSignal) },
  );
  expect(viewer.source.fetchRawFileBlob).not.toHaveBeenCalled();

  fireEvent.error(streamed);
  expect(release).toHaveBeenCalledTimes(1);
  const bar = await screen.findByRole("progressbar");
  viewer.report(MIB);
  expect(bar.getAttribute("aria-valuenow")).toBe("25");
  await viewer.finish(new Blob(["video"]));
  const whole = await screen.findByLabelText("demo.mp4");
  expect(whole.getAttribute("src")).toBe("blob:whole-file");
  expect(registerStreamedMedia).toHaveBeenCalledTimes(1);

  fireEvent.error(whole);
  expect(
    await screen.findByText("This file cannot be displayed inline."),
  ).toBeTruthy();
});

it("reports an image's bytes without streaming it, and stops on close", async () => {
  const viewer = open("plot.png", "image/png");
  await waitFor(() => expect(viewer.source.fetchRawFileBlob).toBeCalled());
  viewer.report(2 * MIB);
  expect(screen.getByText("2.0 / 4.0 MB (50%)")).toBeTruthy();
  expect(registerStreamedMedia).not.toHaveBeenCalled();
  viewer.unmount();
  expect(viewer.signal()?.aborted).toBe(true);
});

it("does not fetch, or report, the previous file under the next one's name", async () => {
  const viewer = open("a.png", "image/png");
  const fetchBlob = vi.mocked(viewer.source.fetchRawFileBlob!);
  await waitFor(() => expect(fetchBlob).toHaveBeenCalledTimes(1));
  viewer.report(2 * MIB);
  const first = viewer.signal();

  const next = {
    metadata: { path: "b.png", size: 9, mimeType: "image/png", isText: false },
    rawUrl: "/api/projects/p/files/raw?path=b.png",
  };
  let load!: (file: typeof next) => void;
  viewer.loadFile.mockReturnValue(
    new Promise((resolve) => {
      load = resolve;
    }),
  );
  viewer.navigate("b.png");
  expect(first?.aborted).toBe(true);
  expect(screen.queryByText("2.0 / 4.0 MB (50%)")).toBeNull();
  expect(fetchBlob).toHaveBeenCalledTimes(1);

  await act(async () => load(next));
  await waitFor(() => expect(fetchBlob).toHaveBeenCalledTimes(2));
  expect(fetchBlob.mock.calls[1]?.slice(0, 2)).toEqual([next, "b.png"]);
  expect(screen.queryByText("2.0 / 4.0 MB (50%)")).toBeNull();
});

it("streams again when the page returns from the back/forward cache", async () => {
  open("demo.mp4", "video/mp4");
  await screen.findByLabelText("demo.mp4");
  vi.mocked(registerStreamedMedia).mockResolvedValue({
    url: "https://app.test/__ya-media/2/demo",
    release,
  });
  const pageshow = (persisted: boolean) =>
    act(async () => {
      fireEvent(window, Object.assign(new Event("pageshow"), { persisted }));
    });
  await pageshow(false);
  expect(registerStreamedMedia).toHaveBeenCalledTimes(1);
  await pageshow(true);
  await waitFor(() =>
    expect(screen.getByLabelText("demo.mp4").getAttribute("src")).toContain(
      "/__ya-media/2/",
    ),
  );
  expect(registerStreamedMedia).toHaveBeenCalledTimes(2);
});
