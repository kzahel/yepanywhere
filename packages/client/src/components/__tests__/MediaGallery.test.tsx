// @vitest-environment jsdom

import type {
  MediaGalleryItem,
  MediaGalleryPage,
} from "@yep-anywhere/shared/media-gallery";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import type { ComponentProps } from "react";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { I18nProvider } from "../../i18n";
import { invalidateLocalStorageValues } from "../../lib/localStorageValue";
import { UI_KEYS } from "../../lib/storageKeys";
import { MediaGalleryPage as GalleryRoute } from "../../pages/MediaGalleryPage";
import type { LocalMediaModal } from "../LocalMediaModal";
import { MediaGalleryView } from "../MediaGalleryView";

const { fetch, version, gallery, modal, source } = vi.hoisted(() => ({
  fetch:
    vi.fn<(path: string, init?: RequestInit) => Promise<MediaGalleryPage>>(),
  version: { current: "0.15.2" },
  gallery: { enabled: true, canAdminister: true },
  modal: vi.fn<(props: ComponentProps<typeof LocalMediaModal>) => void>(),
  source: { basePath: "", sourceKey: "local" },
}));

vi.mock("../../contexts/SourceRuntimeContext", () => ({
  useCurrentSourceRuntime: () => ({ sourceKey: source.sourceKey, transport }),
}));
const transport = {
  fetch,
  status: { getSnapshot: () => ({ state: "ready" }) },
};
vi.mock("../../hooks/useVersion", () => ({
  useVersion: () => ({ version: { current: version.current }, loading: false }),
}));
vi.mock("../../hooks/useServerSettings", () => ({
  useServerSettings: () => ({
    settings: {
      mediaGallery: {
        enabled: gallery.enabled,
        backfill: "off",
        recentDays: 14,
      },
    },
    isLoading: false,
  }),
}));
vi.mock("../../hooks/useActingPrincipal", () => ({
  useCanAdministerHost: () => gallery.canAdminister,
}));
vi.mock("../../hooks/useRemoteBasePath", () => ({
  useRemoteBasePath: () => source.basePath,
}));
vi.mock("../../hooks/useProjects", () => ({
  useProjects: () => ({
    projects: [{ id: "project-1", name: "Atlas", path: "/atlas" }],
  }),
  useProject: () => ({ project: null }),
}));
vi.mock("../../hooks/useMediaThumb", () => ({
  useMediaThumb: () => ({ frameRef: null, url: undefined }),
}));
vi.mock("../../layouts", () => ({
  useNavigationLayout: () => ({ isWideScreen: true }),
  MainContent: ({ children }: { children: React.ReactNode }) => <>{children}</>,
}));
vi.mock("../PageHeader", () => ({
  PageHeader: ({ title }: { title: string }) => <h1>{title}</h1>,
}));
vi.mock("../LocalMediaModal", () => ({
  LocalMediaModal: (props: ComponentProps<typeof LocalMediaModal>) => {
    modal(props);
    return (
      <div role="dialog" aria-label={props.path}>
        <button type="button" onClick={props.imageNavigation?.onPrevious}>
          Previous
        </button>
        <button type="button" onClick={props.imageNavigation?.onNext}>
          Next
        </button>
        <button type="button" onClick={props.onClose}>
          Close
        </button>
      </div>
    );
  },
}));

function item(
  id: string,
  label: string,
  fields?: Partial<MediaGalleryItem>,
): MediaGalleryItem {
  return {
    id,
    label,
    projectId: "project-1",
    sessionId: "session-1",
    messageId: "turn/1",
    provider: "claude",
    timestampMs: Date.UTC(2026, 11, 20),
    mediaKind: "image",
    sourceKind: "attachment",
    role: "user",
    mimeType: "image/png",
    projectName: "Atlas",
    sessionTitle: "Review screenshots",
    ...fields,
  };
}

function result(
  items: MediaGalleryItem[],
  nextCursor: string | null = null,
): MediaGalleryPage {
  return {
    items,
    nextCursor,
    indexing: { inProgress: false, indexedSessions: 1, totalSessions: 1 },
  };
}

const first = item("first", "first.png", { filePath: "/project/first.png" });
const second = item("second", "second.png", { sourceKind: "tool_result" });
const third = item("third", "third.mp4", {
  mediaKind: "video",
  mimeType: "video/mp4",
});
const fourth = item("fourth", "fourth.png", { sourceKind: "markdown_path" });

function renderGallery() {
  return render(
    <I18nProvider>
      <MemoryRouter>
        <MediaGalleryView scope="server" />
      </MemoryRouter>
    </I18nProvider>,
  );
}

describe("MediaGallery", () => {
  beforeEach(() => {
    version.current = "0.15.2";
    gallery.enabled = true;
    gallery.canAdminister = true;
    source.basePath = "";
    source.sourceKey = "local";
    fetch.mockReset();
    modal.mockReset();
    localStorage.clear();
    invalidateLocalStorageValues();
  });
  afterEach(() => {
    cleanup();
    vi.useRealTimers();
  });

  it("persists list mode and sends media, attachment, project and dedup filters", async () => {
    fetch.mockImplementation(async (path) => {
      const params = new URL(path, "http://local").searchParams;
      return result(
        params.get("sourceKind") === "attachment" ? [first] : [first, second],
      );
    });
    const { unmount } = renderGallery();
    await screen.findByText("second.png");
    expect(
      screen.getByRole("radio", { name: "Grid" }).getAttribute("aria-checked"),
    ).toBe("true");
    fireEvent.click(screen.getByRole("radio", { name: "List" }));
    expect(localStorage.getItem(UI_KEYS.mediaGalleryViewMode)).toBe("list");
    fireEvent.change(screen.getByLabelText("Media type"), {
      target: { value: "image" },
    });
    fireEvent.change(screen.getByLabelText("Source"), {
      target: { value: "attachment" },
    });
    fireEvent.change(screen.getByLabelText("Project"), {
      target: { value: "project-1" },
    });
    fireEvent.click(
      screen.getByRole("checkbox", { name: "Collapse duplicates" }),
    );
    await screen.findByText("first.png");
    expect(screen.queryByText("second.png")).toBeNull();
    expect(fetch.mock.lastCall?.[0]).toBe(
      "/media?projectId=project-1&mediaKind=image&sourceKind=attachment&dedup=false",
    );
    unmount();
    renderGallery();
    expect(
      screen.getByRole("radio", { name: "List" }).getAttribute("aria-checked"),
    ).toBe("true");
    await screen.findByText("first.png");
  });

  it("follows cursors, steps through results, prefetches neighboring stills and links to the source message", async () => {
    fetch
      .mockResolvedValueOnce(result([first, second, third], "older"))
      .mockResolvedValueOnce(result([third, fourth]));
    source.basePath = "/-/relay/host";
    renderGallery();
    await screen.findByText("first.png");
    fireEvent.click(screen.getByRole("button", { name: "Load more" }));
    await screen.findByText("fourth.png");
    expect(fetch.mock.lastCall?.[0]).toContain("cursor=older");
    expect(screen.getAllByText("third.mp4")).toHaveLength(1);
    expect(
      screen
        .getAllByRole("link", { name: "Open in session" })[0]
        ?.getAttribute("href"),
    ).toBe(
      "/-/relay/host/projects/project-1/sessions/session-1?searchMatch=turn%2F1",
    );

    fireEvent.click(screen.getByRole("button", { name: /first\.png/ }));
    const props = modal.mock.lastCall?.[0];
    expect(props?.filePath).toBe("/project/first.png");
    expect(props?.mediaSource?.buildApiPath?.(props.path)).toBe(
      "/api/media/first/content",
    );
    expect(props?.imageNavigation).toMatchObject({ current: 1, count: 4 });
    expect(props?.prefetchTargets?.map(({ path }) => path)).toEqual([
      "fourth.png",
      "second.png",
    ]);

    fireEvent.click(
      within(screen.getByRole("dialog")).getByRole("button", { name: "Next" }),
    );
    expect(modal.mock.lastCall?.[0]).toMatchObject({
      path: "second.png",
      filePath: null,
    });
    fireEvent.click(
      within(screen.getByRole("dialog")).getByRole("button", { name: "Next" }),
    );
    expect(modal.mock.lastCall?.[0]).toMatchObject({
      path: "third.mp4",
      mediaType: "video",
    });
    fireEvent.click(
      within(screen.getByRole("dialog")).getByRole("button", {
        name: "Previous",
      }),
    );
    expect(modal.mock.lastCall?.[0].path).toBe("second.png");
  });

  it("retains search input identity and ignores an obsolete query response", async () => {
    fetch.mockResolvedValueOnce(result([first]));
    let completeObsolete: (page: MediaGalleryPage) => void = () => {};
    fetch.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          completeObsolete = resolve;
        }),
    );
    fetch.mockResolvedValueOnce(result([fourth]));
    renderGallery();
    await screen.findByText("first.png");
    const field = screen.getByRole("searchbox");
    field.focus();
    vi.useFakeTimers();
    fireEvent.change(field, { target: { value: "f" } });
    expect(fetch).toHaveBeenCalledTimes(1);
    await act(async () => vi.advanceTimersByTimeAsync(250));
    const obsoleteSignal = fetch.mock.lastCall?.[1]?.signal;
    fireEvent.change(field, { target: { value: "fo" } });
    fireEvent.change(field, { target: { value: "fou" } });
    expect(fetch).toHaveBeenCalledTimes(2);
    await act(async () => vi.advanceTimersByTimeAsync(250));
    expect(fetch.mock.lastCall?.[0]).toContain("search=fou");
    expect(obsoleteSignal?.aborted).toBe(true);
    await act(async () => completeObsolete(result([second])));
    expect(screen.getByText("fourth.png")).toBeDefined();
    expect(screen.queryByText("second.png")).toBeNull();
    expect(screen.getByRole("searchbox")).toBe(field);
    expect((field as HTMLInputElement).value).toBe("fou");
    expect(document.activeElement).toBe(field);
  });

  it("offers a session-scoped jump only for items with a source message", async () => {
    fetch.mockResolvedValue(result([first, { ...second, messageId: "" }]));
    render(
      <I18nProvider>
        <MemoryRouter>
          <MediaGalleryView
            scope="session"
            projectId="project-1"
            sessionId="session-1"
          />
        </MemoryRouter>
      </I18nProvider>,
    );
    await screen.findByText("second.png");
    const [jump] = screen.getAllByRole("link", { name: "Jump to message" });
    expect(jump?.getAttribute("href")).toBe(
      "/projects/project-1/sessions/session-1?searchMatch=turn%2F1",
    );
    expect(screen.getAllByRole("link")).toHaveLength(1);
  });

  it("bounds indexing rechecks and releases the timer when the gallery closes", async () => {
    fetch.mockResolvedValue({
      ...result([]),
      indexing: { inProgress: true, indexedSessions: 2, totalSessions: 5 },
    });
    const visibility = vi
      .spyOn(document, "visibilityState", "get")
      .mockReturnValue("visible");
    try {
      vi.useFakeTimers();
      const gallery = renderGallery();
      await act(async () => {});
      expect(screen.getByText("Indexing sessions (2 of 5)")).toBeDefined();
      for (let n = 0; n < 4; n++) {
        await act(async () => vi.advanceTimersByTimeAsync(2000));
      }
      expect(fetch).toHaveBeenCalledTimes(4);
      fireEvent.click(screen.getByRole("button", { name: "Refresh" }));
      await act(async () => {});
      expect(fetch).toHaveBeenCalledTimes(5);
      gallery.unmount();
      await act(async () => vi.advanceTimersByTimeAsync(4000));
      expect(fetch).toHaveBeenCalledTimes(5);
    } finally {
      visibility.mockRestore();
    }
  });

  it.each(["/media", "/projects/project-1/media"])(
    "gates direct visits to %s on the active server",
    async (path) => {
      version.current = "0.15.1";
      fetch.mockResolvedValue(result([]));
      const renderRoute = () => (
        <I18nProvider>
          <MemoryRouter initialEntries={[path]}>
            <Routes>
              <Route path="/media" element={<GalleryRoute />} />
              <Route
                path="/projects/:projectId/media"
                element={<GalleryRoute />}
              />
            </Routes>
          </MemoryRouter>
        </I18nProvider>
      );
      const ui = render(renderRoute());
      expect(
        screen.getByText("This server does not support the media gallery."),
      ).toBeDefined();
      expect(fetch).not.toHaveBeenCalled();

      // Supported but not opted in: the routes would answer 403, so the page
      // explains the setting instead of asking.
      version.current = "0.15.2";
      gallery.enabled = false;
      ui.rerender(renderRoute());
      expect(screen.getByText("Media gallery is off")).toBeDefined();
      expect(
        screen
          .getByRole("link", { name: "Open Storage settings" })
          .getAttribute("href"),
      ).toBe("/settings/storage");
      gallery.canAdminister = false;
      ui.rerender(renderRoute());
      expect(
        screen.getByText("The media gallery is turned off on this server."),
      ).toBeDefined();
      expect(
        screen.queryByRole("link", { name: "Open Storage settings" }),
      ).toBeNull();
      expect(fetch).not.toHaveBeenCalled();

      gallery.enabled = true;
      ui.rerender(renderRoute());
      await waitFor(() => expect(fetch).toHaveBeenCalledTimes(1));
      expect(fetch.mock.lastCall?.[0]).toContain(
        path.startsWith("/projects") ? "projectId=project-1" : "dedup=true",
      );
      await screen.findByText("No media matches these filters.");
    },
  );
});
