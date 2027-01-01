// @vitest-environment jsdom

import { type ToolResultMedia, toUrlProjectId } from "@yep-anywhere/shared";
import type { ToolCallItem } from "@yep-anywhere/shared/transcript/items";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  PublicShareProvider,
  type PublicShareContextValue,
} from "../../../contexts/PublicShareContext";
import { SessionMediaGalleryProvider } from "../../../contexts/SessionMediaGalleryContext";
import { SessionMetadataProvider } from "../../../contexts/SessionMetadataContext";
import { SchemaValidationProvider } from "../../../contexts/SchemaValidationContext";
import { ToastProvider } from "../../../contexts/ToastContext";
import { setInlineMediaExpandedPreference } from "../../../hooks/useInlineMedia";
import { I18nProvider } from "../../../i18n";
import { asClientSummarySourceKey } from "../../../lib/clientSummaryStore";
import type { YaSourceRuntime } from "../../../lib/sourceRuntimeTypes";
import { SourceRuntimeProvider } from "../../../lib/sourceRuntimeReact";
import { FakeSourceTransport } from "../../../lib/transport";
import { fetchPublicShareBlobViaRelay } from "../../../lib/publicShareRelay";
import { clearCurrentSessionViewer } from "../../../lib/sessionViewerController";
import { SessionViewerProvider } from "../../SessionManagedViewer";
import {
  getToolResultImageSourcePath,
  ToolResultMediaRows,
} from "../ToolResultMediaRows";
import { ToolCallRow } from "../ToolCallRow";

vi.mock("../../../lib/publicShareRelay", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../../lib/publicShareRelay")>()),
  fetchPublicShareBlobViaRelay: vi.fn(),
}));

const STORED_MEDIA: ToolResultMedia[] = [
  {
    state: "stored",
    toolCallId: "tool-media",
    id: "media-a",
    mimeType: "image/png",
    byteLength: 128,
    width: 640,
    height: 480,
    filename: "first.png",
  },
  {
    state: "stored",
    toolCallId: "tool-media",
    id: "media-b",
    mimeType: "image/png",
    byteLength: 256,
    width: 320,
    height: 200,
    filename: "second.png",
  },
];

function createRuntime(transport: FakeSourceTransport): YaSourceRuntime {
  return {
    sourceKey: asClientSummarySourceKey("test:tool-result-media"),
    transport,
    api: {} as YaSourceRuntime["api"],
    summary: {} as YaSourceRuntime["summary"],
    sessionDetails: {} as YaSourceRuntime["sessionDetails"],
  };
}

function renderRows(
  media: ToolResultMedia[],
  transport: FakeSourceTransport,
  sourcePath?: string,
  tool?: { name: string; input: unknown; result: unknown },
) {
  return render(
    <I18nProvider>
      <SourceRuntimeProvider runtime={createRuntime(transport)}>
        <SessionMetadataProvider
          projectId="project/id"
          projectPath="/project"
          sessionId="session id"
        >
          {tool ? (
            <ToastProvider>
              <SchemaValidationProvider>
                <ToolCallRow
                  id="tool-media"
                  toolName={tool.name}
                  toolInput={tool.input}
                  toolResult={{
                    content: "",
                    structured: tool.result,
                    media,
                    isError: false,
                  }}
                  status="complete"
                />
              </SchemaValidationProvider>
            </ToastProvider>
          ) : (
            <ToolResultMediaRows
              displayName="Viewed"
              media={media}
              sourcePath={sourcePath}
              status="complete"
            />
          )}
        </SessionMetadataProvider>
      </SourceRuntimeProvider>
    </I18nProvider>,
  );
}

function renderGalleryRows(
  media: ToolResultMedia[],
  transport: FakeSourceTransport,
  share?: PublicShareContextValue,
) {
  const projectPath = "/project";
  const projectId = toUrlProjectId(projectPath);
  const sessionId = "session-gallery";
  const rows = media.map((entry, index) => {
    const path = `${projectPath}/captures/${entry.filename}`;
    const item: ToolCallItem = {
      type: "tool_call",
      id: `read-${index}`,
      toolName: "Read",
      toolInput: { file_path: path },
      status: "complete",
      sourceMessages: [],
      toolResult: { content: "", isError: false, media: [entry] },
    };
    return { item, path, entry };
  });
  const gallery = (
    <SessionMediaGalleryProvider items={rows.map(({ item }) => item)}>
      {rows.map(({ item, path, entry }) => (
        <ToolResultMediaRows
          key={item.id}
          displayName="Read"
          media={[entry]}
          sourcePath={path}
          status="complete"
        />
      ))}
    </SessionMediaGalleryProvider>
  );
  return render(
    <I18nProvider>
      <SourceRuntimeProvider runtime={createRuntime(transport)}>
        <SessionMetadataProvider
          projectId={projectId}
          projectPath={projectPath}
          sessionId={sessionId}
        >
          {share ? (
            <PublicShareProvider value={share}>{gallery}</PublicShareProvider>
          ) : (
            <SessionViewerProvider sessionId={sessionId}>
              {gallery}
            </SessionViewerProvider>
          )}
        </SessionMetadataProvider>
      </SourceRuntimeProvider>
    </I18nProvider>,
  );
}

describe("ToolResultMediaRows", () => {
  beforeEach(() => {
    Object.defineProperty(URL, "createObjectURL", {
      configurable: true,
      value: vi.fn(() => "blob:tool-result"),
    });
    Object.defineProperty(URL, "revokeObjectURL", {
      configurable: true,
      value: vi.fn(),
    });
    act(() => setInlineMediaExpandedPreference(false));
  });

  afterEach(() => {
    act(() => clearCurrentSessionViewer());
    cleanup();
    act(() => setInlineMediaExpandedPreference(false));
    vi.restoreAllMocks();
  });

  // Reduced from the 2026-09-11 retained Exec result: two text blocks and an
  // input_image whose bytes were already materialized by the server. These
  // shapes are independent of the renderer's positive fixture catalogue.
  const retainedOutput = [
    {
      type: "input_text",
      text: "Script completed\nWall time 1.1 seconds\nOutput:\n",
    },
    { type: "input_text", text: "Checked deployment status.\n" },
    {
      type: "input_image",
      image_url: "[inline image/png data omitted, 156 kb]",
      detail: "high",
    },
  ];
  it.each([
    { name: "Exec", input: { calls: [], source: "image(result)" } },
    { name: "WriteStdin", input: { cell_id: "42" } },
    { name: "ViewImage", input: { path: "/tmp/first.png" } },
    // Even unusable text arguments cannot invalidate independently stored media.
    { name: "ViewImage", input: {} },
  ])(
    "keeps stored media actionable through the complete $name row",
    async (tool) => {
      const fetchResponse = vi.fn(
        async (_path: string) =>
          new Response("webp", { headers: { "Content-Type": "image/webp" } }),
      );
      const { container } = renderRows(
        [STORED_MEDIA[0]!],
        new FakeSourceTransport({ kind: "secure", fetchResponse }),
        undefined,
        { ...tool, result: retainedOutput },
      );
      expect(container.querySelector('[data-tool-display="raw"]')).toBeNull();
      expect(screen.getByRole("button", { name: "first.png" })).toBeTruthy();
      expect(screen.getByText("640×480")).toBeTruthy();
      expect(screen.getByText("(image)")).toBeTruthy();
      expect(fetchResponse).not.toHaveBeenCalled();
      fireEvent.click(
        screen.getByRole("button", { name: "Expand image preview" }),
      );
      expect(
        await screen.findByRole("img", { name: "first.png tool result" }),
      ).toBeTruthy();
      expect(fetchResponse.mock.lastCall?.[0]).toBe(
        "/projects/project%2Fid/sessions/session%20id/media/media-a?w=720",
      );
    },
  );

  for (const transportCase of [
    {
      name: "direct",
      kind: "localhost" as const,
      sameOriginUrls: true,
      query: "",
    },
    {
      name: "relay",
      kind: "secure" as const,
      sameOriginUrls: false,
      query: "?w=720",
    },
  ]) {
    it(`fetches an expanded row through the ${transportCase.name} transport`, async () => {
      const requested = vi.fn();
      const transport = new FakeSourceTransport({
        kind: transportCase.kind,
        capabilities: { sameOriginUrls: transportCase.sameOriginUrls },
        fetchBlob: async (path) => {
          requested(path);
          return new Blob(["png"], { type: "image/png" });
        },
        fetchResponse: async (path) => {
          requested(path);
          return new Response("webp", {
            headers: { "Content-Type": "image/webp" },
          });
        },
      });
      renderRows(STORED_MEDIA, transport);

      expect(requested).not.toHaveBeenCalled();
      const toggles = screen.getAllByRole("button", {
        name: "Expand image preview",
      });
      fireEvent.click(toggles[0] as HTMLElement);

      await waitFor(() => {
        expect(requested).toHaveBeenCalledWith(
          `/projects/project%2Fid/sessions/session%20id/media/media-a${transportCase.query}`,
        );
      });
      expect(requested).toHaveBeenCalledTimes(1);
      expect(
        await screen.findByRole("img", { name: "first.png tool result" }),
      ).toBeTruthy();
      expect(
        screen.getByRole("button", { name: "Expand image preview" }),
      ).toBeTruthy();
    });
  }

  it("uses the setting only as each row's initial expansion state", async () => {
    setInlineMediaExpandedPreference(true);
    const fetchBlob = vi.fn(
      async () => new Blob(["png"], { type: "image/png" }),
    );
    renderRows(STORED_MEDIA, new FakeSourceTransport({ fetchBlob }));

    await waitFor(() => expect(fetchBlob).toHaveBeenCalledTimes(2));
    const collapseButtons = screen.getAllByRole("button", {
      name: "Collapse image preview",
    });
    fireEvent.click(collapseButtons[0] as HTMLElement);
    expect(
      screen.getAllByRole("button", { name: "Collapse image preview" }),
    ).toHaveLength(1);

    act(() => {
      setInlineMediaExpandedPreference(false);
    });
    expect(
      screen.getAllByRole("button", { name: "Collapse image preview" }),
    ).toHaveLength(1);
  });

  it("opens the clicked slide again after advancing and parking the gallery", async () => {
    const transport = new FakeSourceTransport({
      fetchBlob: async () => new Blob(["png"], { type: "image/png" }),
    });
    renderGalleryRows(STORED_MEDIA, transport);

    const first = screen.getByRole("button", { name: "first.png" });
    fireEvent.click(first);
    await screen.findByRole("img", { name: "first.png" });
    fireEvent.click(screen.getByRole("button", { name: "Next image" }));
    await screen.findByRole("img", { name: "second.png" });
    fireEvent.click(screen.getByRole("button", { name: "Minimize" }));
    expect(screen.queryByRole("dialog")).toBeNull();

    fireEvent.click(first);
    expect(screen.getByRole("dialog")).toBeTruthy();
    expect(await screen.findByRole("img", { name: "first.png" })).toBeTruthy();
    expect(screen.getByText("1 of 2")).toBeTruthy();
  });

  it("loads a stored image preview and gallery slide through the share file route", async () => {
    const fetchBlob = vi.fn(
      async () => new Blob(["png"], { type: "image/png" }),
    );
    const fetchSharedBlob = vi.mocked(fetchPublicShareBlobViaRelay);
    fetchSharedBlob.mockResolvedValue(
      new Blob(["shared image"], { type: "image/png" }),
    );
    const share = {
      projectId: toUrlProjectId("/project"),
      relayUrl: "wss://relay.example/ws",
      relayUsername: "owner",
      secret: "public-secret",
      viewerId: "viewer-123",
    };
    renderGalleryRows(
      STORED_MEDIA.slice(0, 1),
      new FakeSourceTransport({ fetchBlob }),
      share,
    );

    const shareRequest = {
      relayUrl: share.relayUrl,
      relayUsername: share.relayUsername,
      path: `/public-api/shares/public-secret/files/raw?${new URLSearchParams({ path: "captures/first.png", viewerId: "viewer-123" })}`,
    };
    await screen.findByRole("img", { name: "first.png tool result" });
    expect(fetchSharedBlob).toHaveBeenCalledExactlyOnceWith(shareRequest);

    fireEvent.click(screen.getByRole("button", { name: "first.png" }));
    await screen.findByRole("img", { name: "first.png" });
    expect(fetchSharedBlob.mock.calls).toEqual([
      [shareRequest],
      // The viewer can give up on a read it no longer shows.
      [{ ...shareRequest, signal: expect.any(AbortSignal) }],
    ]);
    expect(fetchBlob).not.toHaveBeenCalled();
  });

  it("renders a stored video with a video player", async () => {
    setInlineMediaExpandedPreference(true);
    const fetchBlob = vi.fn(
      async () => new Blob(["ftyp"], { type: "video/mp4" }),
    );
    renderRows(
      [
        {
          state: "stored",
          toolCallId: "tool-video",
          id: "media-v",
          mimeType: "video/mp4",
          byteLength: 64,
          filename: "1.mp4",
        },
      ],
      new FakeSourceTransport({ fetchBlob }),
    );

    await waitFor(() => expect(fetchBlob).toHaveBeenCalledTimes(1));
    expect(screen.getByText("(video)")).toBeTruthy();
    fireEvent.contextMenu(screen.getByRole("button", { name: "1.mp4" }));
    expect(screen.queryByRole("menu")).toBeNull();
    const player = await screen.findByLabelText("1.mp4 tool result");
    expect(player.tagName).toBe("VIDEO");
    expect(player.getAttribute("src")).toBe("blob:tool-result");
  });

  it("shows rejected media explicitly without fetching", () => {
    const fetchBlob = vi.fn();
    renderRows(
      [
        {
          state: "rejected",
          toolCallId: "tool-media",
          reason: "unsupported-media",
          filename: "vector.svg",
        },
      ],
      new FakeSourceTransport({ fetchBlob }),
    );

    expect(screen.getByText("vector.svg")).toBeTruthy();
    expect(screen.getByText("(image unavailable)")).toBeTruthy();
    expect(screen.queryByRole("button", { name: /Expand/ })).toBeNull();
    expect(fetchBlob).not.toHaveBeenCalled();
  });

  it("offers image and semantic path actions from the filename", () => {
    const transport = new FakeSourceTransport({
      fetchBlob: vi.fn(async () => new Blob(["png"], { type: "image/png" })),
    });
    renderRows(
      [STORED_MEDIA[0] as ToolResultMedia],
      transport,
      "/project/captures/first.png",
    );

    fireEvent.contextMenu(screen.getByRole("button", { name: "first.png" }));
    expect(
      screen.getAllByRole("menuitem").map((item) => item.textContent),
    ).toEqual([
      "Open",
      "Download",
      "Copy image",
      "Copy project-relative path",
      "Copy absolute file path",
      "Copy viewer link",
    ]);
  });

  it("uses a tool-input path only for a single path-backed image", () => {
    expect(
      getToolResultImageSourcePath(
        "ViewImage",
        { path: "/tmp/capture.png" },
        1,
      ),
    ).toBe("/tmp/capture.png");
    expect(
      getToolResultImageSourcePath(
        "Read",
        { file_path: "captures/first.png" },
        1,
      ),
    ).toBe("captures/first.png");
    expect(
      getToolResultImageSourcePath(
        "ViewImage",
        { path: "/tmp/capture.png" },
        2,
      ),
    ).toBeUndefined();
    expect(
      getToolResultImageSourcePath(
        "GenerateImage",
        { path: "/tmp/capture.png" },
        1,
      ),
    ).toBeUndefined();
  });
});
