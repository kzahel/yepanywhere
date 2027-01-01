import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import type {
  TextItem,
  ToolCallItem,
  UserPromptItem,
} from "@yep-anywhere/shared/transcript/items";
import {
  type ComponentProps,
  type ComponentType,
  Fragment,
  type ReactNode,
} from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { TextBlock } from "../../components/blocks/TextBlock";
import { ToolResultMediaRows } from "../../components/blocks/ToolResultMediaRows";
import { SessionViewerProvider } from "../../components/SessionManagedViewer";
import { TranscriptPathMediaRef } from "../../components/TranscriptPathMediaRef";
import { I18nProvider } from "../../i18n";
import { asClientSummarySourceKey } from "../../lib/clientSummaryStore";
import { getSessionViewerSnapshot } from "../../lib/sessionViewerController";
import { SourceRuntimeProvider } from "../../lib/sourceRuntimeReact";
import type { YaSourceRuntime } from "../../lib/sourceRuntimeTypes";
import { transcriptMarkdownMediaId } from "../../lib/transcriptMarkdownMedia";
import { FakeSourceTransport } from "../../lib/transport";
import { SessionMediaGalleryProvider } from "../SessionMediaGalleryContext";
import { SessionMetadataProvider } from "../SessionMetadataContext";

const link = (label: string, path: string, type: "image" | "video") =>
  `<span class="local-media-link-group"><a href="/api/local-image?path=${encodeURIComponent(path)}" class="local-media-link" data-ya-resource="local-media" data-ya-path="${path}" data-ya-media-type="${type}" data-media-type="${type}">${label}</a></span>`;

const answer: TextItem = {
  type: "text",
  id: "answer",
  text: "",
  sourceMessages: [],
  sourceBlockIndex: 0,
  augmentHtml: `<p>${link("Plot", "/repo/plot.png", "image")} ${link("Walkthrough", "/repo/walk.mp4", "video")}</p>`,
};
const stored = {
  state: "stored",
  toolCallId: "tool",
  id: "media-clip",
  mimeType: "video/mp4",
  byteLength: 64,
  filename: "capture.mp4",
} as const;
const tool: ToolCallItem = {
  type: "tool_call",
  id: "tool",
  toolName: "Record",
  toolInput: {},
  status: "complete",
  sourceMessages: [],
  toolResult: { content: "", isError: false, media: [stored] },
};
const prompt: UserPromptItem = {
  type: "user_prompt",
  id: "prompt",
  content: "See [bug](/repo/bug.mp4).",
  sourceMessages: [],
};

beforeEach(() => {
  let urls = 0;
  vi.stubGlobal(
    "URL",
    class extends URL {
      static override createObjectURL = () => `blob:${++urls}`;
      static override revokeObjectURL = () => {};
    },
  );
  vi.stubGlobal("CSS", { escape: (value: string) => value });
  vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(() => {});
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function renderTranscript(
  scrollToRenderId?: ComponentProps<
    typeof SessionMediaGalleryProvider
  >["scrollToRenderId"],
  SessionViewerBoundary: ComponentType<{ children: ReactNode }> = Fragment,
) {
  const fetchBlob = vi.fn(
    async (path: string) =>
      new Blob(["media"], {
        type: path.includes("png") ? "image/png" : "video/mp4",
      }),
  );
  const runtime: YaSourceRuntime = {
    sourceKey: asClientSummarySourceKey("test:session-gallery"),
    transport: new FakeSourceTransport({ kind: "secure", fetchBlob }),
    api: {} as YaSourceRuntime["api"],
    summary: {} as YaSourceRuntime["summary"],
    sessionDetails: {} as YaSourceRuntime["sessionDetails"],
  };
  render(
    <I18nProvider>
      <SourceRuntimeProvider runtime={runtime}>
        <SessionViewerBoundary>
          <SessionMetadataProvider
            projectId="p"
            projectPath="/repo"
            sessionId="s"
          >
            <SessionMediaGalleryProvider
              items={[prompt, answer, tool]}
              scrollToRenderId={scrollToRenderId}
            >
              <div data-message-list>
                <div data-render-id="prompt">
                  <TranscriptPathMediaRef
                    path="/repo/bug.mp4"
                    label="bug"
                    mediaType="video"
                    galleryId={transcriptMarkdownMediaId("prompt", 0, "video")}
                  />
                </div>
                <div data-render-id="answer">
                  <TextBlock
                    text=""
                    renderItemId="answer"
                    augmentHtml={answer.augmentHtml}
                  />
                </div>
                <div data-render-id="tool">
                  <ToolResultMediaRows
                    displayName="Recorded"
                    media={[stored]}
                    status="complete"
                  />
                </div>
              </div>
            </SessionMediaGalleryProvider>
          </SessionMetadataProvider>
        </SessionViewerBoundary>
      </SourceRuntimeProvider>
    </I18nProvider>,
  );
  return fetchBlob;
}

it("steps through transcript videos without fetching them ahead", async () => {
  const scrollToRenderId = vi.fn(
    (
      _id: string,
      _behavior: ScrollBehavior,
      _align: "center",
      _cue: boolean,
      _questionId?: string,
      onResolved?: (found: boolean) => void,
    ) => onResolved?.(true),
  );
  const fetchBlob = renderTranscript(scrollToRenderId);
  for (const [name, title, position] of [
    ["bug", "bug.mp4", 1],
    ["capture.mp4", "capture.mp4", 4],
  ] as const) {
    fireEvent.click(screen.getByRole("button", { name }));
    const dialog = screen.getByRole("dialog");
    await within(dialog).findByLabelText(title, { selector: "video" });
    expect(within(dialog).getByText(`${position} of 4`)).toBeTruthy();
    fireEvent.click(within(dialog).getByRole("button", { name: "Close" }));
  }

  fetchBlob.mockClear();
  const walkthrough = screen.getByRole("link", { name: "Walkthrough" });
  fireEvent.click(walkthrough);
  const dialog = screen.getByRole("dialog");
  await within(dialog).findByLabelText("walk.mp4", { selector: "video" });
  expect(within(dialog).getByText("3 of 4")).toBeTruthy();
  // Its neighbors are an image and a video: only the image is fetched ahead.
  await waitFor(() => expect(fetchBlob).toHaveBeenCalledTimes(2));
  const fetched = () =>
    fetchBlob.mock.calls.map(([path]) => decodeURIComponent(path));
  expect(fetched()).toEqual([
    expect.stringContaining("/repo/walk.mp4"),
    expect.stringContaining("/repo/plot.png"),
  ]);

  fireEvent.click(
    within(dialog).getByRole("button", { name: "Previous media" }),
  );
  await within(dialog).findByRole("img", { name: "plot.png" });
  // Both of the image's neighbors are videos.
  expect(fetchBlob).toHaveBeenCalledTimes(2);
  fireEvent.click(within(dialog).getByRole("button", { name: "Next image" }));
  await within(dialog).findByLabelText("walk.mp4", { selector: "video" });

  fireEvent.click(
    within(dialog).getByRole("button", { name: "Jump to source" }),
  );
  await waitFor(() => expect(document.activeElement).toBe(walkthrough));
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(scrollToRenderId.mock.calls[0]?.[0]).toBe("answer");
});

it("drops a parked slideshow when media without a path replaces it", async () => {
  renderTranscript(undefined, ({ children }) => (
    <SessionViewerProvider sessionId="s">{children}</SessionViewerProvider>
  ));
  fireEvent.click(screen.getByRole("link", { name: "Walkthrough" }));
  await screen.findByLabelText("walk.mp4", { selector: "video" });
  fireEvent.click(screen.getByRole("button", { name: "Minimize" }));
  expect(getSessionViewerSnapshot()).toMatchObject({
    filePath: "/repo/walk.mp4",
    minimized: true,
  });

  fireEvent.click(screen.getByRole("button", { name: "capture.mp4" }));
  await screen.findByLabelText("capture.mp4", { selector: "video" });
  expect(getSessionViewerSnapshot()).toBeNull();
  expect(screen.queryByLabelText("walk.mp4", { selector: "video" })).toBeNull();
});
