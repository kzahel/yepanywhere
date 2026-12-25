// @vitest-environment jsdom

import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import {
  type AppSession,
  type PublicSessionSharePublicMetadata,
  type PublicSessionShareResponse,
  type PublicShareDelegationMember,
  type PublicShareHistory,
  toUrlProjectId,
} from "@yep-anywhere/shared";
import { Link, MemoryRouter, Route, Routes } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getPublicShareCautionKey } from "../../components/PublicShareTranscriptPane";
import {
  isPublicShareLocalAppHref,
  rewritePublicShareLocalAppHref,
  rewritePublicShareLocalAppLinks,
} from "../../contexts/PublicShareContext";
import { I18nProvider } from "../../i18n";
import { buildPublicShareRawFileApiPath } from "../../lib/publicShareFiles";
import {
  fetchPublicShareV2ViaRelay,
  fetchPublicShareViaRelay,
  PublicShareRelayError,
} from "../../lib/publicShareRelay";
import { PublicSharePage } from "../PublicSharePage";

vi.mock("../../lib/publicShareRelay", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../lib/publicShareRelay")>()),
  fetchPublicShareV2ViaRelay: vi.fn(),
  fetchPublicShareViaRelay: vi.fn(),
}));

const fetchPublicShareV2ViaRelayMock = vi.mocked(fetchPublicShareV2ViaRelay);
const fetchPublicShareViaRelayMock = vi.mocked(fetchPublicShareViaRelay);

beforeEach(() => {
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
});

afterEach(() => {
  cleanup();
  sessionStorage.clear();
  vi.clearAllMocks();
  vi.unstubAllGlobals();
});

const pageProjectId = toUrlProjectId("/repo");

function publicShareResult(
  title: string,
  options: { messageId?: string; mode?: "frozen" | "live" } = {},
): {
  metadata: PublicSessionSharePublicMetadata;
  share: PublicSessionShareResponse;
} {
  const mode = options.mode ?? "frozen";
  const messages: AppSession["messages"] = options.messageId
    ? [
        {
          type: "user",
          isSidechain: false,
          userType: "external",
          cwd: "/repo",
          sessionId: "session-1",
          version: "2.1.0",
          uuid: options.messageId,
          parentUuid: null,
          message: { role: "user", content: `${title} transcript row` },
          timestamp: "2026-08-06T00:00:00.000Z",
        },
      ]
    : [];
  const session: AppSession = {
    id: "session-1",
    projectId: pageProjectId,
    projectName: "repo",
    title,
    fullTitle: title,
    createdAt: "2026-08-06T00:00:00.000Z",
    updatedAt: "2026-08-06T00:01:00.000Z",
    messageCount: messages.length,
    ownership: { owner: "none" },
    provider: "claude",
    messages,
  };
  const metadata: PublicSessionSharePublicMetadata = {
    mode,
    title,
    initialPrompt: null,
    projectName: "repo",
    provider: "claude",
    createdAt: session.createdAt,
    updatedAt: session.updatedAt,
    capturedAt: session.updatedAt,
    linkedFileMode: "cow",
  };
  return {
    metadata,
    share: {
      share: {
        mode,
        title,
        createdAt: session.createdAt,
        updatedAt: session.updatedAt,
        capturedAt: session.updatedAt,
        linkedFileMode: "cow",
        source: {
          projectId: pageProjectId,
          sessionId: session.id,
          projectName: "repo",
          provider: "claude",
        },
      },
      session,
    },
  };
}

describe("isPublicShareLocalAppHref", () => {
  const shareUrl = "https://ya.graehl.org/share/secret";

  it("blocks authenticated local file routes inside public shares", () => {
    expect(
      isPublicShareLocalAppHref(
        "/projects/project-1/file?path=README.md",
        shareUrl,
      ),
    ).toBe(true);
    expect(
      isPublicShareLocalAppHref(
        "/api/local-file?path=%2Frepo%2FREADME.md",
        shareUrl,
      ),
    ).toBe(true);
    expect(
      isPublicShareLocalAppHref(
        "/api/local-image?path=%2Frepo%2Fplot.png",
        shareUrl,
      ),
    ).toBe(true);
  });

  it("leaves external and public share links alone", () => {
    expect(
      isPublicShareLocalAppHref("https://example.com/README.md", shareUrl),
    ).toBe(false);
    expect(isPublicShareLocalAppHref("/share/other", shareUrl)).toBe(false);
  });
});

describe("getPublicShareCautionKey", () => {
  it("uses the stronger secret warning for live shares", () => {
    expect(getPublicShareCautionKey("live")).toBe(
      "publicShareLiveSecretWarning",
    );
  });

  it("uses the milder public-output caution for snapshots", () => {
    expect(getPublicShareCautionKey("frozen")).toBe(
      "publicShareReadOnlySecretCaution",
    );
  });
});

describe("PublicSharePage", () => {
  it("aborts stale v2 work and keeps the replacement share published", async () => {
    window.history.replaceState(null, "", "/share/secret-one?h=host-one#v=2");
    const releaseResources = vi.fn();
    let firstSignal: AbortSignal | undefined;
    let publishFirstMetadata:
      | ((metadata: PublicSessionSharePublicMetadata) => void)
      | undefined;
    let resolveFirst!: (value: ReturnType<typeof publicShareResult>) => void;
    const firstResult = new Promise<ReturnType<typeof publicShareResult>>(
      (resolve) => {
        resolveFirst = resolve;
      },
    );
    fetchPublicShareV2ViaRelayMock
      .mockImplementationOnce((options) => {
        firstSignal = options.signal;
        publishFirstMetadata = options.onMetadata;
        options.signal?.addEventListener("abort", releaseResources, {
          once: true,
        });
        return firstResult;
      })
      .mockResolvedValueOnce(publicShareResult("Second share"));

    render(
      <I18nProvider>
        <MemoryRouter initialEntries={["/share/secret-one?h=host-one#v=2"]}>
          <Link to="/share/secret-two?h=host-one#v=2">Next share</Link>
          <Routes>
            <Route path="/share/:secret" element={<PublicSharePage />} />
          </Routes>
        </MemoryRouter>
      </I18nProvider>,
    );
    await waitFor(() => {
      expect(fetchPublicShareV2ViaRelayMock).toHaveBeenCalledTimes(1);
    });

    fireEvent.click(screen.getByRole("link", { name: "Next share" }));
    expect(
      await screen.findByRole("heading", { name: "Second share" }),
    ).toBeTruthy();
    expect(firstSignal?.aborted).toBe(true);
    expect(releaseResources).toHaveBeenCalledTimes(1);

    act(() => {
      publishFirstMetadata?.(publicShareResult("Stale metadata").metadata);
    });
    expect(
      screen.queryByRole("heading", { name: "Stale metadata" }),
    ).toBeNull();

    await act(async () => {
      resolveFirst(publicShareResult("Stale first share"));
      await firstResult;
    });
    expect(screen.getByRole("heading", { name: "Second share" })).toBeTruthy();
    expect(
      screen.queryByRole("heading", { name: "Stale first share" }),
    ).toBeNull();
    expect(fetchPublicShareViaRelayMock).not.toHaveBeenCalled();
  });

  it("starts a fresh bootstrap when every share identity coordinate changes", async () => {
    const first = publicShareResult("First share", {
      mode: "live",
      messageId: "first-message-id",
    });
    const second = publicShareResult("Second share", {
      messageId: "second-message-id",
    });
    let resolveSecond!: (value: typeof second) => void;
    const secondResult = new Promise<typeof second>((resolve) => {
      resolveSecond = resolve;
    });
    fetchPublicShareV2ViaRelayMock
      .mockImplementationOnce(async (options) => {
        options.onMetadata?.(first.metadata);
        return first;
      })
      .mockImplementationOnce((options) => {
        options.onMetadata?.(second.metadata);
        return secondResult;
      });

    render(
      <I18nProvider>
        <MemoryRouter
          initialEntries={[
            "/share/secret-one?h=host-one&r=wss%3A%2F%2Frelay.one%2Fws&viewerId=viewer-one#v=2&t=First%20hint",
          ]}
        >
          <Link to="/share/secret-two?h=host-two&r=wss%3A%2F%2Frelay.two%2Fws&viewerId=viewer-two#v=2&t=Second%20hint">
            Next identity
          </Link>
          <Routes>
            <Route path="/share/:secret" element={<PublicSharePage />} />
          </Routes>
        </MemoryRouter>
      </I18nProvider>,
    );

    expect(await screen.findByText("First share transcript row")).toBeTruthy();
    fireEvent.click(screen.getByRole("link", { name: "Next identity" }));

    await waitFor(() => {
      expect(fetchPublicShareV2ViaRelayMock).toHaveBeenCalledTimes(2);
    });
    expect(fetchPublicShareV2ViaRelayMock.mock.calls[1]?.[0]).toMatchObject({
      relayUrl: "wss://relay.two/ws",
      relayUsername: "host-two",
      secret: "secret-two",
      viewerId: "viewer-two",
    });
    expect(fetchPublicShareViaRelayMock).not.toHaveBeenCalled();
    expect(screen.queryByText("First share transcript row")).toBeNull();
    expect(screen.getByRole("heading", { name: "Second share" })).toBeTruthy();

    await act(async () => {
      resolveSecond(second);
      await secondResult;
    });
    expect(await screen.findByText("Second share transcript row")).toBeTruthy();
    expect(screen.queryByText("First share transcript row")).toBeNull();
  });
});

describe("a share that includes delegated work", () => {
  const members: PublicShareDelegationMember[] = [
    { key: "root", kind: "root", title: "Boss", state: "waiting" },
    {
      key: "worker-1",
      kind: "worker",
      parentKey: "root",
      title: "First worker",
      projectName: "one",
      state: "working",
    },
    {
      key: "worker-2",
      kind: "worker",
      parentKey: "root",
      title: "Second worker",
      projectName: "two",
      state: "idle",
    },
  ];
  const projects: Record<string, string> = {
    root: "/boss",
    "worker-1": "/one",
    "worker-2": "/two",
  };

  /** A live reply whose text links the same relative file in each project. */
  function reply(key: string, history?: PublicShareHistory) {
    const { share, session } = publicShareResult(`${key} title`, {
      mode: "live",
      messageId: `${key}-row`,
    }).share;
    const projectId = toUrlProjectId(projects[key] ?? "/boss");
    return {
      share: {
        ...share,
        source: { projectId, sessionId: `session-${key}` },
        delegation: { currentKey: key, members },
        history,
      },
      session: { ...session, id: `session-${key}`, projectId },
    } satisfies PublicSessionShareResponse;
  }

  function open(address = "/share/s?h=host") {
    window.history.replaceState(null, "", address);
    return render(
      <I18nProvider>
        <MemoryRouter initialEntries={[address]}>
          <Routes>
            <Route path="/share/:secret" element={<PublicSharePage />} />
          </Routes>
        </MemoryRouter>
      </I18nProvider>,
    );
  }

  const pane = (key: string) =>
    document.querySelector<HTMLElement>(`[data-public-share-pane="${key}"]`);
  const choose = async (name: RegExp) => {
    fireEvent.click(
      await screen.findByRole("button", { name: /Delegated work|worker/ }),
    );
    fireEvent.click(screen.getByRole("menuitem", { name }));
  };

  it("opens a worker by its key and keeps the boss's transcript mounted", async () => {
    fetchPublicShareViaRelayMock.mockImplementation(async ({ memberKey }) =>
      reply(memberKey ?? "root"),
    );
    open();
    const bossRow = await screen.findByText("root title transcript row");

    await choose(/First worker/);
    expect(
      await screen.findByText("worker-1 title transcript row"),
    ).toBeTruthy();
    expect(fetchPublicShareViaRelayMock.mock.lastCall?.[0]).toMatchObject({
      memberKey: "worker-1",
      afterMessageId: undefined,
    });
    // The same DOM node: position, open rows and search were never torn down.
    expect(bossRow.isConnected).toBe(true);
    expect(pane("root")?.getAttribute("aria-hidden")).toBe("true");

    fireEvent.click(screen.getByRole("link", { name: "Back to Boss" }));
    await waitFor(() =>
      expect(pane("root")?.hasAttribute("aria-hidden")).toBe(false),
    );
    expect(bossRow.isConnected).toBe(true);
    // The boss continues after the row it holds; it is not read again whole.
    await waitFor(() =>
      expect(fetchPublicShareViaRelayMock.mock.lastCall?.[0]).toMatchObject({
        memberKey: "root",
        afterMessageId: "root-row",
      }),
    );
  });

  it("resolves the same relative file in each worker's own project", async () => {
    fetchPublicShareViaRelayMock.mockImplementation(async ({ memberKey }) =>
      reply(memberKey ?? "root"),
    );
    open("/share/s?h=host&member=worker-1");
    await screen.findByText("worker-1 title transcript row");
    const addLink = (key: string) => {
      const link = document.createElement("a");
      link.href = `/projects/${toUrlProjectId(projects[key]!)}/file?path=README.md`;
      pane(key)?.append(link);
      return link;
    };
    const first = addLink("worker-1");
    await waitFor(() => expect(first.href).toContain("member=worker-1"));

    await choose(/Second worker/);
    await screen.findByText("worker-2 title transcript row");
    const second = addLink("worker-2");
    await waitFor(() => expect(second.href).toContain("member=worker-2"));
    expect(second.href).toContain(toUrlProjectId("/two"));
    expect(first.href).toContain("member=worker-1");
    expect(first.href).toContain(toUrlProjectId("/one"));
  });

  it("refuses a reply for another session than the one asked for", async () => {
    // A server that predates members answers any request with the root.
    fetchPublicShareViaRelayMock.mockImplementation(
      async () => publicShareResult("Boss", { mode: "live" }).share,
    );
    open("/share/s?h=host&member=worker-1");
    expect(
      await screen.findByText(/not part of the public share/),
    ).toBeTruthy();
    expect(
      screen
        .getByRole("link", { name: "Open the shared session" })
        .getAttribute("href"),
    ).toBe("/share/s?h=host");
  });

  it("links a launch to its transcript only when the share includes it", async () => {
    const launch = (id: string, description: string) => ({
      type: "assistant",
      uuid: `launch-${id}`,
      message: {
        role: "assistant",
        content: [
          {
            type: "tool_use",
            id,
            name: "Task",
            input: { description, prompt: "Look", subagent_type: "Explore" },
          },
        ],
      },
    });
    const boss = reply("root");
    boss.share.delegation.members = [
      ...members,
      {
        key: "child-1",
        kind: "subagent",
        parentKey: "root",
        title: "Included child",
        toolUseId: "call-1",
        state: "working",
      },
    ];
    fetchPublicShareViaRelayMock.mockResolvedValue({
      ...boss,
      session: {
        ...boss.session,
        messages: [
          ...boss.session.messages,
          launch("call-1", "Included child"),
          launch("call-2", "Private child"),
        ] as AppSession["messages"],
      },
    });
    open();
    await screen.findByText("root title transcript row");
    fireEvent.click(
      screen.getByRole("button", { name: "Show the full activity transcript" }),
    );
    const link = await screen.findByRole("link", {
      name: "Open Included child",
    });
    expect(link.getAttribute("href")).toBe("/share/s?h=host&member=child-1");
    expect(screen.getByText("Private child")).toBeTruthy();
    expect(
      screen.queryByRole("link", { name: "Open Private child" }),
    ).toBeNull();
  });

  it("says when what is shown stopped updating", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      fetchPublicShareViaRelayMock
        .mockResolvedValueOnce(reply("root"))
        .mockRejectedValueOnce(new Error("Relay connection closed"))
        .mockRejectedValueOnce(
          new PublicShareRelayError("Share not found", 404, false),
        );
      open();
      await act(() => vi.advanceTimersByTimeAsync(0));
      expect(screen.getByText("Live")).toBeTruthy();
      expect(screen.getByText("1 · Working")).toBeTruthy();
      await act(() => vi.advanceTimersByTimeAsync(2000));
      expect(screen.getByText("Reconnecting…")).toBeTruthy();
      expect(screen.getByText("1 · Last known: Working")).toBeTruthy();
      await act(() => vi.advanceTimersByTimeAsync(2000));
      expect(screen.getByText("Not updating")).toBeTruthy();
      expect(
        screen.getByText(/stopped updating: Share not found/),
      ).toBeTruthy();
      expect(screen.getByText("root title transcript row")).toBeTruthy();
    } finally {
      vi.useRealTimers();
    }
  });

  it("reads older history through the share, and opens search by touch", async () => {
    fetchPublicShareViaRelayMock.mockImplementation(
      async ({ beforeMessageId }) => {
        if (!beforeMessageId)
          return reply("root", { olderCursor: "before-root-row", total: 2 });
        const page = reply("root");
        const [row] = publicShareResult("Earliest", {
          mode: "live",
          messageId: "earliest",
        }).share.session.messages;
        return { ...page, session: { ...page.session, messages: [row!] } };
      },
    );
    open();
    fireEvent.click(
      await screen.findByRole("button", { name: "Load older messages" }),
    );
    expect(await screen.findByText("Earliest transcript row")).toBeTruthy();
    expect(
      fetchPublicShareViaRelayMock.mock.calls.filter(
        ([{ beforeMessageId }]) => beforeMessageId === "before-root-row",
      ),
    ).toHaveLength(1);
    expect(
      screen.queryByRole("button", { name: "Load older messages" }),
    ).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "Search transcript" }));
    expect(document.activeElement).toBe(
      screen.getByPlaceholderText("reverse search"),
    );
  });
});

describe("rewritePublicShareLocalAppHref", () => {
  const projectId = toUrlProjectId("/local/graehl/yepanywhere");
  const context = {
    projectId,
    relayUrl: "wss://relay.graehl.org/ws",
    relayUsername: "ygraehl",
    secret: "share-secret",
  };
  const shareUrl = "https://ya.graehl.org/share/share-secret?h=ygraehl";

  it("rewrites project file viewer links to public share file routes", () => {
    const rewritten = rewritePublicShareLocalAppHref(
      `/projects/${projectId}/file?path=ui-report%2FREADME.md&line=8&view=range`,
      context,
      shareUrl,
    );

    expect(rewritten).toBe(
      `/share/share-secret/file?path=ui-report%2FREADME.md&h=ygraehl&r=wss%3A%2F%2Frelay.graehl.org%2Fws&projectId=${projectId}&line=8&view=range`,
    );
  });

  it("strips private project-file inline-code links from public shares", () => {
    const root = document.createElement("div");
    root.innerHTML = `<p>See <a class="fixed-font-file-link" data-ya-private-project-file-link="true" data-ya-resource="project-file" data-ya-project-id="${projectId}" data-ya-path="topics/security.md" href="/projects/${projectId}/file?path=topics%2Fsecurity.md"><code>topics/security.md</code></a>.</p>`;

    rewritePublicShareLocalAppLinks(root, context, shareUrl);

    expect(root.querySelector("a")).toBeNull();
    expect(root.querySelector("code")?.textContent).toBe("topics/security.md");
    expect(root.innerHTML).not.toContain("/projects/");
    expect(root.innerHTML).not.toContain("data-ya-private-project-file-link");
  });

  it("rewrites local-file links under the shared project root", () => {
    const rewritten = rewritePublicShareLocalAppHref(
      "https://ya.graehl.org/api/local-file?path=%2Flocal%2Fgraehl%2Fyepanywhere%2Fui-report%2FREADME.md&render=1&line=8&lineEnd=12",
      context,
      shareUrl,
    );

    expect(rewritten).toBe(
      `/share/share-secret/file?path=ui-report%2FREADME.md&h=ygraehl&r=wss%3A%2F%2Frelay.graehl.org%2Fws&projectId=${projectId}&line=8&lineEnd=12`,
    );
  });

  it("rewrites Windows local-file links under the shared project root", () => {
    const windowsProjectRoot = "C:\\Users\\user\\Documents\\code\\playbox";
    const windowsProjectId = toUrlProjectId(windowsProjectRoot);
    const windowsContext = {
      ...context,
      projectId: windowsProjectId,
    };
    const rewritten = rewritePublicShareLocalAppHref(
      "https://ya.graehl.org/api/local-file?path=C%3A%5CUsers%5Cuser%5CDocuments%5Ccode%5Cplaybox%5Cdocs%5Cguide.md&render=1",
      windowsContext,
      shareUrl,
    );

    expect(rewritten).toBe(
      `/share/share-secret/file?path=docs%2Fguide.md&h=ygraehl&r=wss%3A%2F%2Frelay.graehl.org%2Fws&projectId=${windowsProjectId}`,
    );
  });

  it("marks local image sources for public share media hydration", () => {
    const root = document.createElement("div");
    root.innerHTML =
      '<img src="/api/local-image?path=%2Flocal%2Fgraehl%2Fyepanywhere%2Fui-report%2Fplot.png">';

    rewritePublicShareLocalAppLinks(root, context, shareUrl);

    expect(
      root.querySelector("img")?.getAttribute("data-public-share-src-path"),
    ).toBe("ui-report/plot.png");
  });

  it("builds share-scoped raw file API paths", () => {
    expect(
      buildPublicShareRawFileApiPath(
        context,
        "/local/graehl/yepanywhere/ui-report/plot.png",
      ),
    ).toBe(
      "/public-api/shares/share-secret/files/raw?path=ui-report%2Fplot.png",
    );
  });

  it("keeps viewer-specific freezes on rewritten file requests", () => {
    const viewerContext = { ...context, viewerId: "viewer-token-1" };
    expect(
      rewritePublicShareLocalAppHref(
        `/projects/${projectId}/file?path=topics%2Fsecurity.md`,
        viewerContext,
        shareUrl,
      ),
    ).toContain("viewerId=viewer-token-1");
    expect(
      buildPublicShareRawFileApiPath(viewerContext, "topics/security.md"),
    ).toContain("viewerId=viewer-token-1");
  });
});
