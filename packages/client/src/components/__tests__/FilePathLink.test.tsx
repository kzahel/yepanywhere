import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { toUrlProjectId } from "@yep-anywhere/shared";
import { type ReactNode, StrictMode } from "react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PublicShareProvider } from "../../contexts/PublicShareContext";
import { ToastProvider } from "../../contexts/ToastContext";
import { I18nProvider } from "../../i18n";
import { LOCAL_CLIENT_SUMMARY_SOURCE_KEY } from "../../lib/clientSummaryStore";
import { getNewSessionPrefill } from "../../lib/newSessionPrefill";
import { useFileViewerController } from "../../lib/fileViewerController";
import { sessionRightPaneSetting } from "../../lib/sessionViewerPlacement";
import type { YaSourceRuntime } from "../../lib/sourceRuntimeTypes";
import { SourceRuntimeProvider } from "../../lib/sourceRuntimeReact";
import { UI_KEYS } from "../../lib/storageKeys";
import { FakeSourceTransport } from "../../lib/transport";
import type { FileViewerSource } from "../../lib/fileViewerTypes";
import { FilePathLink, FileViewerModal } from "../FilePathLink";
import { SessionViewerProvider } from "../SessionManagedViewer";

const mocks = vi.hoisted(() => ({
  useFileVersionControl: vi.fn(),
}));

function FileViewerControllerProbe() {
  const viewer = useFileViewerController();
  if (!viewer) return null;
  const location = `${viewer.filePath}${viewer.lineSuffix}`;
  return (
    <>
      <button
        type="button"
        onClick={viewer.minimized ? viewer.restore : viewer.minimize}
      >
        {viewer.minimized ? `Restore ${location}` : `Park ${location}`}
      </button>
      <button type="button" onClick={viewer.close}>
        {`Close ${location}`}
      </button>
    </>
  );
}

/** A source whose `/api` URLs the browser cannot address, as over relay. */
function RelayedRuntime({
  children,
  fetchBlob,
}: {
  children: ReactNode;
  fetchBlob: (path: string) => Promise<Blob>;
}) {
  const runtime: YaSourceRuntime = {
    sourceKey: LOCAL_CLIENT_SUMMARY_SOURCE_KEY,
    transport: new FakeSourceTransport({
      kind: "secure",
      capabilities: { sameOriginUrls: false },
      fetchBlob,
    }),
    api: {} as YaSourceRuntime["api"],
    summary: {} as YaSourceRuntime["summary"],
    sessionDetails: {} as YaSourceRuntime["sessionDetails"],
  };
  return (
    <SourceRuntimeProvider runtime={runtime}>{children}</SourceRuntimeProvider>
  );
}

function SessionViewerHarness({ children }: { children: ReactNode }) {
  return (
    <I18nProvider>
      <SessionViewerProvider sessionId="session-1">
        {children}
        <FileViewerControllerProbe />
      </SessionViewerProvider>
    </I18nProvider>
  );
}

vi.mock("../../hooks/useFileVersionControl", () => ({
  useFileVersionControl: mocks.useFileVersionControl,
}));

describe("FilePathLink", () => {
  beforeEach(() => {
    mocks.useFileVersionControl.mockReset();
    mocks.useFileVersionControl.mockImplementation(
      (_projectId: string, filePath: string) => ({
        cumulativeFile: null,
        loading: false,
        relativePath: filePath,
        supported: false,
        worktreeFile: null,
      }),
    );
  });

  afterEach(() => {
    cleanup();
    sessionStorage.clear();
    window.history.replaceState({}, "", "/");
    vi.unstubAllGlobals();
    // A spy on a shared prototype, such as the download tests' anchor click,
    // would otherwise carry its calls into the next test that spies on it.
    vi.restoreAllMocks();
    window.localStorage.removeItem(UI_KEYS.tooltipMode);
  });

  it("renders a native link to the standalone file viewer", () => {
    window.localStorage.setItem(UI_KEYS.tooltipMode, "native");
    render(
      <FilePathLink
        projectId="project-id"
        filePath="docs/guide.md"
        lineNumber={12}
        displayText="guide.md"
      />,
    );

    const link = screen.getByRole("link", { name: /guide\.md\s*:12/ });
    expect(link.getAttribute("href")).toBe(
      "/projects/project-id/file?path=docs%2Fguide.md&line=12",
    );
    expect(link.getAttribute("title")).toBe("docs/guide.md:12");
    expect(link.getAttribute("data-tooltip")).toBeNull();
  });

  it("copies the standalone viewer URL from the context menu", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.assign(navigator, { clipboard: { writeText } });

    render(
      <I18nProvider>
        <FilePathLink
          projectId="project-id"
          filePath="docs/guide.md"
          lineNumber={12}
          displayText="guide.md"
        />
      </I18nProvider>,
    );

    fireEvent.contextMenu(
      screen.getByRole("link", { name: /guide\.md\s*:12/ }),
    );
    fireEvent.click(screen.getByRole("menuitem", { name: "Copy viewer link" }));

    await waitFor(() => {
      expect(writeText).toHaveBeenCalledWith(
        "http://localhost:3000/projects/project-id/file?path=docs%2Fguide.md&line=12",
      );
    });
  });

  it("does not traverse history while opening in Strict Mode", async () => {
    const historyBack = vi
      .spyOn(window.history, "back")
      .mockImplementation(() => {});
    const source: FileViewerSource = {
      loadFile: vi.fn(() => new Promise<never>(() => {})),
    };

    const { unmount } = render(
      <StrictMode>
        <I18nProvider>
          <FileViewerModal
            projectId="project-id"
            filePath="docs/guide.md"
            source={source}
            onClose={() => {}}
          />
        </I18nProvider>
      </StrictMode>,
    );

    expect(screen.getByRole("dialog")).toBeDefined();
    expect(historyBack).not.toHaveBeenCalled();

    unmount();
    await waitFor(() => expect(historyBack).toHaveBeenCalledTimes(1));
  });

  it("keeps a minimized viewer mounted and restores it", async () => {
    const source: FileViewerSource = {
      loadFile: vi.fn(async () => ({
        content: "# Guide",
        metadata: {
          isText: true,
          mimeType: "text/markdown",
          path: "docs/guide.md",
          size: 7,
        },
        rawUrl: "/api/projects/project-id/files/raw?path=docs%2Fguide.md",
        renderedMarkdownHtml: "<h1>Guide</h1>",
      })),
    };

    render(
      <I18nProvider>
        <FileViewerModal
          projectId="project-id"
          filePath="docs/guide.md"
          lineNumber={12}
          source={source}
          onClose={() => {}}
        />
        <FileViewerControllerProbe />
      </I18nProvider>,
    );

    fireEvent.click(
      await screen.findByRole("button", { name: "Minimize file viewer" }),
    );

    expect(screen.queryByRole("dialog")).toBeNull();
    fireEvent.click(
      screen.getByRole("button", { name: "Restore docs/guide.md:12" }),
    );
    expect(screen.getByRole("dialog")).toBeTruthy();
    expect(source.loadFile).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["video", "clip.mp4", "video/mp4"],
    ["audio", "take.mp3", "audio/mpeg"],
  ])(
    "pauses a project %s file while parked and leaves it paused",
    async (kind, filePath, mimeType) => {
      const play = vi
        .spyOn(HTMLMediaElement.prototype, "play")
        .mockResolvedValue();
      const pause = vi
        .spyOn(HTMLMediaElement.prototype, "pause")
        .mockImplementation(() => {});
      const source: FileViewerSource = {
        loadFile: async () => ({
          metadata: { isText: false, mimeType, path: filePath, size: 7 },
          rawUrl: `/api/projects/project-id/files/raw?path=${filePath}`,
        }),
      };
      render(
        <SessionViewerHarness>
          <FileViewerModal
            projectId="project-id"
            filePath={filePath}
            source={source}
            onClose={() => {}}
          />
        </SessionViewerHarness>,
      );
      await waitFor(() =>
        expect(screen.getByRole("dialog").querySelector(kind)).toBeTruthy(),
      );
      const player = screen.getByRole("dialog").querySelector(kind);
      expect(pause).not.toHaveBeenCalled();
      fireEvent.click(screen.getByRole("button", { name: `Park ${filePath}` }));
      expect(pause.mock.contexts).toEqual([player]);
      fireEvent.click(
        screen.getByRole("button", { name: `Restore ${filePath}` }),
      );
      expect(screen.getByRole("dialog").querySelector(kind)).toBe(player);
      expect(play).not.toHaveBeenCalled();
      fireEvent.click(
        screen.getByRole("button", { name: `Close ${filePath}` }),
      );
    },
  );

  it("keeps a session viewer through source-link replacement", () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(() => new Promise<Response>(() => {})),
    );
    const { rerender } = render(
      <SessionViewerHarness>
        <FilePathLink
          projectId="project-id"
          filePath="docs/guide.md"
          displayText="guide.md"
        />
      </SessionViewerHarness>,
    );

    fireEvent.click(screen.getByRole("link", { name: "guide.md" }));
    expect(screen.getByRole("dialog")).toBeTruthy();

    rerender(
      <SessionViewerHarness>
        <span>Settled transcript content</span>
      </SessionViewerHarness>,
    );

    expect(screen.getByRole("dialog")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Park docs/guide.md" }));
    expect(screen.queryByRole("dialog")).toBeNull();
    fireEvent.click(
      screen.getByRole("button", { name: "Restore docs/guide.md" }),
    );
    expect(screen.getByRole("dialog")).toBeTruthy();
    fireEvent.click(
      screen.getByRole("button", { name: "Close docs/guide.md" }),
    );
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("keeps a parked session viewer through source-link replacement", () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(() => new Promise<Response>(() => {})),
    );
    const { rerender } = render(
      <SessionViewerHarness>
        <FilePathLink
          projectId="project-id"
          filePath="docs/guide.md"
          displayText="guide.md"
        />
      </SessionViewerHarness>,
    );

    fireEvent.click(screen.getByRole("link", { name: "guide.md" }));
    fireEvent.click(screen.getByRole("button", { name: "Park docs/guide.md" }));

    rerender(
      <SessionViewerHarness>
        <span>Settled transcript content</span>
      </SessionViewerHarness>,
    );

    fireEvent.click(
      screen.getByRole("button", { name: "Restore docs/guide.md" }),
    );
    expect(screen.getByRole("dialog")).toBeTruthy();
    fireEvent.click(
      screen.getByRole("button", { name: "Close docs/guide.md" }),
    );
  });

  it("leaves Escape outside a viewer docked in the wide pane to its target", () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(() => new Promise<Response>(() => {})),
    );
    sessionRightPaneSetting.set(true);
    const target = document.createElement("div");
    document.body.append(target);
    const onComposerEscape = vi.fn();
    try {
      render(
        <I18nProvider>
          <SessionViewerProvider
            sessionId="session-1"
            rightPaneTarget={target}
            rightPaneWide
          >
            <input
              aria-label="Composer"
              onKeyDown={(event) => {
                if (event.key === "Escape") onComposerEscape();
              }}
            />
            <FilePathLink
              projectId="project-id"
              filePath="docs/guide.md"
              displayText="guide.md"
            />
            <FileViewerControllerProbe />
          </SessionViewerProvider>
        </I18nProvider>,
      );

      fireEvent.click(screen.getByRole("link", { name: "guide.md" }));
      const viewer = target.firstElementChild;
      expect(viewer).not.toBeNull();
      expect(document.body.style.overflow).toBe("");

      fireEvent.keyDown(screen.getByRole("textbox", { name: "Composer" }), {
        key: "Escape",
      });
      expect(onComposerEscape).toHaveBeenCalledTimes(1);
      expect(
        screen.getByRole("button", { name: "Close docs/guide.md" }),
      ).toBeTruthy();

      fireEvent.keyDown(viewer as Element, { key: "Escape" });
      expect(
        screen.queryByRole("button", { name: "Close docs/guide.md" }),
      ).toBeNull();
    } finally {
      act(() => sessionRightPaneSetting.set(false));
      target.remove();
    }
  });

  it("replaces a hosted file viewer when another file opens", () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(() => new Promise<Response>(() => {})),
    );
    render(
      <SessionViewerHarness>
        <FilePathLink
          projectId="project-id"
          filePath="docs/guide.md"
          displayText="guide.md"
        />
        <FilePathLink
          projectId="project-id"
          filePath="docs/notes.md"
          displayText="notes.md"
        />
      </SessionViewerHarness>,
    );

    fireEvent.click(screen.getByRole("link", { name: "guide.md" }));
    fireEvent.click(screen.getByRole("link", { name: "notes.md" }));

    expect(screen.getAllByRole("dialog")).toHaveLength(1);
    expect(
      screen.queryByRole("button", { name: "Park docs/guide.md" }),
    ).toBeNull();
    fireEvent.click(
      screen.getByRole("button", { name: "Close docs/notes.md" }),
    );
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("does not publish viewer controls from a public share", async () => {
    const source: FileViewerSource = {
      loadFile: vi.fn(async () => ({
        content: "# Guide",
        metadata: {
          isText: true,
          mimeType: "text/markdown",
          path: "docs/guide.md",
          size: 7,
        },
        rawUrl: "/share/share-secret/file/raw?path=docs%2Fguide.md",
        renderedMarkdownHtml: "<h1>Guide</h1>",
      })),
    };

    render(
      <I18nProvider>
        <PublicShareProvider
          value={{
            projectId: "project-id",
            relayUrl: "wss://relay.example/ws",
            relayUsername: "viewer",
            secret: "share-secret",
          }}
        >
          <FileViewerModal
            projectId="project-id"
            filePath="docs/guide.md"
            source={source}
            onClose={() => {}}
          />
          <FileViewerControllerProbe />
        </PublicShareProvider>
      </I18nProvider>,
    );

    await screen.findByRole("dialog");
    expect(
      screen.queryByRole("button", { name: "Minimize file viewer" }),
    ).toBeNull();
    expect(
      screen.queryByRole("button", { name: /Park docs\/guide\.md/ }),
    ).toBeNull();
  });

  it("uses only the concise native path hint in native tooltip mode", () => {
    window.localStorage.setItem(UI_KEYS.tooltipMode, "native");
    render(
      <FilePathLink
        projectId="project-id"
        filePath="docs/guide.md"
        lineNumber={12}
        lineEnd={16}
        displayText="5 lines"
        showLineSuffix={false}
      />,
    );

    const link = screen.getByRole("link", { name: "5 lines" });
    expect(link.getAttribute("title")).toBe("docs/guide.md:12-16");
    expect(link.getAttribute("data-tooltip")).toBeNull();
  });

  it("renders file range links with lineEnd", () => {
    render(
      <FilePathLink
        projectId="project-id"
        filePath="docs/guide.md"
        lineNumber={12}
        lineEnd={16}
        displayText="guide.md"
      />,
    );

    const link = screen.getByRole("link", { name: /guide\.md\s*:12-16/ });
    expect(link.getAttribute("href")).toBe(
      "/projects/project-id/file?path=docs%2Fguide.md&line=12&lineEnd=16",
    );
  });

  it("renders compact range links with view=range", () => {
    render(
      <FilePathLink
        projectId="project-id"
        filePath="docs/guide.md"
        lineNumber={12}
        lineEnd={16}
        displayText="5 lines"
        showLineSuffix={false}
        viewMode="range"
      />,
    );

    const link = screen.getByRole("link", { name: "5 lines" });
    expect(link.getAttribute("href")).toBe(
      "/projects/project-id/file?path=docs%2Fguide.md&line=12&lineEnd=16&view=range",
    );
  });

  it("links absolute paths under the project as project-relative paths", () => {
    const projectId = toUrlProjectId("/local/graehl/yepanywhere");

    render(
      <FilePathLink
        projectId={projectId}
        filePath="/local/graehl/yepanywhere/ui-report/README.md"
        lineNumber={8}
        displayText="ui-report/README.md"
      />,
    );

    const link = screen.getByRole("link", {
      name: /ui-report\/README\.md\s*:8/,
    });
    expect(link.getAttribute("href")).toBe(
      `/projects/${projectId}/file?path=ui-report%2FREADME.md&line=8`,
    );
  });

  it("links Windows absolute paths under the project as project-relative paths", () => {
    const projectRoot = "C:\\Users\\user\\Documents\\code\\playbox";
    const projectId = toUrlProjectId(projectRoot);

    render(
      <FilePathLink
        projectId={projectId}
        filePath={`${projectRoot}\\docs\\tactical\\note.md`}
        lineNumber={8}
        displayText="docs/tactical/note.md"
      />,
    );

    const link = screen.getByRole("link", {
      name: /docs\/tactical\/note\.md\s*:8/,
    });
    expect(link.getAttribute("href")).toBe(
      `/projects/${projectId}/file?path=docs%2Ftactical%2Fnote.md&line=8`,
    );
  });

  it("keeps Windows absolute paths outside the project absolute", () => {
    const projectRoot = "C:\\Users\\user\\Documents\\code\\playbox";
    const projectId = toUrlProjectId(projectRoot);

    render(
      <FilePathLink
        projectId={projectId}
        filePath={"D:\\scratch\\outside.md"}
        lineNumber={4}
        displayText="outside.md"
      />,
    );

    const link = screen.getByRole("link", { name: /outside\.md\s*:4/ });
    expect(link.getAttribute("href")).toBe(
      `/projects/${projectId}/file?path=D%3A%5Cscratch%5Coutside.md&line=4`,
    );
  });

  it("renders a copy-path button that copies the path without bubbling", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.assign(navigator, { clipboard: { writeText } });
    const containerClick = vi.fn();

    render(
      // biome-ignore lint/a11y/noStaticElementInteractions: asserts non-bubbling
      // biome-ignore lint/a11y/useKeyWithClickEvents: test-only wrapper
      <div onClick={containerClick}>
        <FilePathLink
          projectId="project-id"
          filePath="docs/guide.md"
          lineNumber={12}
          displayText="guide.md"
        />
      </div>,
    );

    const copyButton = screen.getByRole("button", { name: "Copy path" });
    fireEvent.click(copyButton);
    await waitFor(() => {
      expect(screen.getByRole("button", { name: "Copied path" })).toBeDefined();
    });

    expect(writeText).toHaveBeenCalledWith("docs/guide.md");
    expect(containerClick).not.toHaveBeenCalled();
  });

  it("copies absolute paths under the project as project-relative", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.assign(navigator, { clipboard: { writeText } });
    const projectId = toUrlProjectId("/local/graehl/yepanywhere");

    render(
      <FilePathLink
        projectId={projectId}
        filePath="/local/graehl/yepanywhere/ui-report/README.md"
        displayText="ui-report/README.md"
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "Copy path" }));
    await waitFor(() => {
      expect(screen.getByRole("button", { name: "Copied path" })).toBeDefined();
    });

    expect(writeText).toHaveBeenCalledWith("ui-report/README.md");
  });

  it("copies paths outside the project verbatim", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.assign(navigator, { clipboard: { writeText } });
    const projectId = toUrlProjectId("/local/graehl/yepanywhere");

    render(
      <FilePathLink
        projectId={projectId}
        filePath="/home/graehl/.claude/CLAUDE.md"
        displayText="CLAUDE.md"
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "Copy path" }));
    await waitFor(() => {
      expect(screen.getByRole("button", { name: "Copied path" })).toBeDefined();
    });

    expect(writeText).toHaveBeenCalledWith("/home/graehl/.claude/CLAUDE.md");
  });

  it("omits the copy button when showCopyButton is false", () => {
    render(
      <FilePathLink
        projectId="project-id"
        filePath="docs/guide.md"
        displayText="guide.md"
        showCopyButton={false}
      />,
    );

    expect(screen.queryByRole("button", { name: "Copy path" })).toBeNull();
  });

  it("links files to exact worktree and cumulative viewer diffs", () => {
    mocks.useFileVersionControl.mockReturnValue({
      cumulativeFile: {
        path: "docs/guide.md",
        status: "M",
        staged: false,
        linesAdded: 2,
        linesDeleted: 1,
      },
      loading: false,
      relativePath: "docs/guide.md",
      supported: true,
      worktreeFile: {
        path: "docs/guide.md",
        status: "M",
        staged: false,
        linesAdded: 1,
        linesDeleted: 0,
      },
    });
    const containerClick = vi.fn();

    render(
      <I18nProvider>
        <MemoryRouter>
          {/* biome-ignore lint/a11y/noStaticElementInteractions: asserts non-bubbling */}
          {/* biome-ignore lint/a11y/useKeyWithClickEvents: test-only wrapper */}
          <div onClick={containerClick}>
            <FilePathLink
              projectId="project-id"
              filePath="docs/guide.md"
              displayText="guide.md"
            />
          </div>
        </MemoryRouter>
      </I18nProvider>,
    );

    const worktree = screen.getByRole("link", {
      name: "View HEAD to working tree diff for docs/guide.md",
    });
    const cumulative = screen.getByRole("link", {
      name: "View cumulative HEAD^1 to working tree diff for docs/guide.md",
    });
    expect(worktree.getAttribute("href")).toBe(
      "/projects/project-id/file?path=docs%2Fguide.md&diff=worktree",
    );
    expect(cumulative.getAttribute("href")).toBe(
      "/projects/project-id/file?path=docs%2Fguide.md&diff=cumulative",
    );

    worktree.addEventListener("click", (event) => event.preventDefault());
    fireEvent.click(worktree);
    expect(containerClick).not.toHaveBeenCalled();
  });

  it("omits viewer diff links when the exact corpus has no path", () => {
    mocks.useFileVersionControl.mockReturnValue({
      cumulativeFile: null,
      loading: false,
      relativePath: "docs/guide.md",
      supported: true,
      worktreeFile: null,
    });

    render(
      <I18nProvider>
        <FilePathLink
          projectId="project-id"
          filePath="docs/guide.md"
          displayText="guide.md"
        />
      </I18nProvider>,
    );

    expect(screen.queryByLabelText("File versions")).toBeNull();
  });

  it("opens a context menu that can prefill a new session from the path", () => {
    render(
      <I18nProvider>
        <FilePathLink
          projectId="project-id"
          filePath="docs/guide.md"
          displayText="guide.md"
        />
      </I18nProvider>,
    );

    fireEvent.contextMenu(screen.getByRole("link", { name: "guide.md" }), {
      clientX: 20,
      clientY: 30,
    });
    fireEvent.click(screen.getByRole("menuitem", { name: "New session" }));

    expect(getNewSessionPrefill(LOCAL_CLIENT_SUMMARY_SOURCE_KEY)).toBe(
      "docs/guide.md",
    );
    expect(window.location.pathname).toBe("/new-session");
    expect(window.location.search).toBe("?projectId=project-id");
  });

  it("hands a direct file-link download to the browser without fetching its body", async () => {
    const fetchFile = vi.fn();
    vi.stubGlobal("fetch", fetchFile);
    const clicked: HTMLAnchorElement[] = [];
    vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(function (
      this: HTMLAnchorElement,
    ) {
      clicked.push(this);
    });

    render(
      <I18nProvider>
        <FilePathLink
          projectId="project-id"
          filePath="docs/guide.md"
          displayText="guide.md"
        />
      </I18nProvider>,
    );

    fireEvent.contextMenu(screen.getByRole("link", { name: "guide.md" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "Download" }));

    expect(clicked).toHaveLength(1);
    expect(clicked[0]?.getAttribute("href")).toBe(
      "/api/projects/project-id/files/raw?path=docs%2Fguide.md&download=true",
    );
    expect(clicked[0]?.download).toBe("guide.md");
    expect(
      fetchFile.mock.calls.some(([url]) =>
        /\/files(?:\/|\?)/.test(String(url)),
      ),
    ).toBe(false);
  });

  it("fetches a file-link download through a relayed transport", async () => {
    const fetchBlob = vi.fn(
      async () => new Blob(["guide bytes"], { type: "text/plain" }),
    );
    Object.defineProperty(URL, "createObjectURL", {
      configurable: true,
      value: vi.fn(() => "blob:guide-download"),
    });
    Object.defineProperty(URL, "revokeObjectURL", {
      configurable: true,
      value: vi.fn(),
    });
    const click = vi
      .spyOn(HTMLAnchorElement.prototype, "click")
      .mockImplementation(() => {});

    render(
      <RelayedRuntime fetchBlob={fetchBlob}>
        <I18nProvider>
          <FilePathLink
            projectId="project-id"
            filePath="docs/guide.md"
            displayText="guide.md"
          />
        </I18nProvider>
      </RelayedRuntime>,
    );

    fireEvent.contextMenu(screen.getByRole("link", { name: "guide.md" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "Download" }));

    await waitFor(() => expect(click).toHaveBeenCalledTimes(1));
    expect(fetchBlob).toHaveBeenCalledWith(
      "/projects/project-id/files/raw?path=docs%2Fguide.md&download=true",
    );
  });

  it("reports a relayed file-link download that cannot be fetched", async () => {
    const fetchBlob = vi.fn(async () => {
      throw new Error("File not found");
    });
    const click = vi
      .spyOn(HTMLAnchorElement.prototype, "click")
      .mockImplementation(() => {});

    render(
      <RelayedRuntime fetchBlob={fetchBlob}>
        <I18nProvider>
          <ToastProvider>
            <FilePathLink
              projectId="project-id"
              filePath="docs/gone.md"
              displayText="gone.md"
            />
          </ToastProvider>
        </I18nProvider>
      </RelayedRuntime>,
    );

    fireEvent.contextMenu(screen.getByRole("link", { name: "gone.md" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "Download" }));

    expect(
      await screen.findByText("Could not download gone.md: File not found"),
    ).toBeTruthy();
    expect(click).not.toHaveBeenCalled();
  });

  it("opens the selected HTML presentation from the context menu", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        return new Response(
          JSON.stringify({
            metadata: {
              path: "reports/demo.html",
              size: 24,
              mimeType: "text/html",
              isText: true,
            },
            rawUrl: "",
            content: "<h1>Selected preview</h1>",
          }),
          {
            headers: { "Content-Type": "application/json" },
            status: 200,
          },
        );
      }),
    );

    render(
      <I18nProvider>
        <FilePathLink
          projectId="project-id"
          filePath="reports/demo.html"
          displayText="demo.html"
        />
      </I18nProvider>,
    );

    fireEvent.contextMenu(screen.getByRole("link", { name: "demo.html" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "Open" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "Preview" }));

    await waitFor(() => expect(document.querySelector("iframe")).toBeTruthy());
    expect(
      document.querySelector<HTMLIFrameElement>("iframe")?.srcdoc,
    ).toContain("Selected preview");
  });

  it("copies file contents from the context menu", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.assign(navigator, { clipboard: { writeText } });
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        return new Response(
          JSON.stringify({
            metadata: {
              path: "docs/guide.md",
              size: 9,
              mimeType: "text/markdown",
              isText: true,
            },
            rawUrl: "",
            content: "# Guide\n",
          }),
          {
            headers: { "Content-Type": "application/json" },
            status: 200,
          },
        );
      }),
    );

    render(
      <I18nProvider>
        <FilePathLink
          projectId="project-id"
          filePath="docs/guide.md"
          displayText="guide.md"
        />
      </I18nProvider>,
    );

    fireEvent.contextMenu(screen.getByRole("link", { name: "guide.md" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "Copy contents" }));

    await waitFor(() => {
      expect(writeText).toHaveBeenCalledWith("# Guide\n");
    });
  });

  it("copies rendered file contents as HTML and plain text", async () => {
    const clipboardItems: Array<Record<string, Promise<Blob>>> = [];
    class FakeClipboardItem {
      constructor(data: Record<string, Promise<Blob>>) {
        clipboardItems.push(data);
      }
    }
    const write = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal("ClipboardItem", FakeClipboardItem);
    Object.assign(navigator, { clipboard: { write } });
    const fetchFile = vi.fn(async (_input: RequestInfo | URL) => {
      return new Response(
        JSON.stringify({
          metadata: {
            path: "docs/guide.md",
            size: 9,
            mimeType: "text/markdown",
            isText: true,
          },
          rawUrl: "",
          content: "# Guide\n",
          renderedMarkdownHtml: '<h1 class="rendered">Guide</h1>',
        }),
        {
          headers: { "Content-Type": "application/json" },
          status: 200,
        },
      );
    });
    vi.stubGlobal("fetch", fetchFile);

    render(
      <I18nProvider>
        <FilePathLink
          projectId="project-id"
          filePath="docs/guide.md"
          displayText="guide.md"
        />
      </I18nProvider>,
    );

    fireEvent.contextMenu(screen.getByRole("link", { name: "guide.md" }));
    fireEvent.click(
      screen.getByRole("menuitem", { name: "Copy rendered contents" }),
    );

    await waitFor(() => expect(write).toHaveBeenCalledTimes(1));
    const contentRequest = fetchFile.mock.calls.find(([url]) =>
      String(url).includes("/files?"),
    );
    expect(String(contentRequest?.[0])).toContain("highlight=true");
    await expect(clipboardItems[0]?.["text/html"]).resolves.toMatchObject({
      type: "text/html",
    });
    await expect(clipboardItems[0]?.["text/plain"]).resolves.toMatchObject({
      type: "text/plain",
    });
  });

  it("uses share-scoped file routes when rendered in a public share", () => {
    const projectId = toUrlProjectId("/local/graehl/yepanywhere");

    render(
      <PublicShareProvider
        value={{
          projectId,
          relayUrl: "wss://relay.graehl.org/ws",
          relayUsername: "ygraehl",
          secret: "share-secret",
        }}
      >
        <FilePathLink
          projectId={projectId}
          filePath="/local/graehl/yepanywhere/ui-report/README.md"
          lineNumber={8}
          lineEnd={12}
          displayText="ui-report/README.md"
          viewMode="range"
        />
      </PublicShareProvider>,
    );

    const link = screen.getByRole("link", {
      name: /ui-report\/README\.md\s*:8/,
    });
    expect(link.getAttribute("href")).toBe(
      `/share/share-secret/file?path=ui-report%2FREADME.md&h=ygraehl&r=wss%3A%2F%2Frelay.graehl.org%2Fws&projectId=${projectId}&line=8&lineEnd=12&view=range`,
    );
    expect(mocks.useFileVersionControl).not.toHaveBeenCalled();
  });
});
