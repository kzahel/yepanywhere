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
  const source: FileViewerSource = {
    loadFile: async () => ({
      metadata: { path, size: 2048, mimeType, isText: false },
      rawUrl,
    }),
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
  const view = render(
    <I18nProvider>
      <SourceRuntimeProvider runtime={runtime}>
        <LinkedFileViewer projectId="p" filePath={path} source={source} />
      </SourceRuntimeProvider>
    </I18nProvider>,
  );
  return {
    ...view,
    finish: (blob: Blob) => act(async () => finish(blob)),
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
    { contentType: "video/mp4" },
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
