// @vitest-environment jsdom
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  within,
} from "@testing-library/react";
import {
  NON_HUMAN_USER_TURN_CAPABILITY,
  SESSION_ASYNC_QUESTIONS_CAPABILITY,
  SESSION_CREATION_PROVENANCE_CAPABILITY,
  SESSION_LABELS_CAPABILITY,
} from "@yep-anywhere/shared";
import type { ReactNode } from "react";
import { MemoryRouter, Route, Routes, useLocation } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MultiHostWorkspaceControllerContext } from "../../contexts/MultiHostWorkspaceControllerContext";
import { I18nProvider } from "../../i18n";
import {
  FakeWorkspaceController,
  inboxItem,
  makeHostState,
  makeSnapshot,
  reportInbox,
} from "../../lib/__tests__/multiHostWorkspaceFixtures";
import { setMultiHostWorkspaceEnabled } from "../../lib/multiHostWorkspacePreference";
import {
  readActiveHostsDialogOpen,
  readLastActiveWorkspaceHostId,
  recordLastActiveWorkspaceHost,
  resetMultiHostWorkspaceUiForTests,
} from "../../lib/multiHostWorkspaceUi";
import {
  getSourceRuntimeRegistry,
  resetSourceRuntimeRegistryForTests,
} from "../../lib/sourceRuntime";
import { saveSessionDraft } from "../../lib/sessionDraftStorage";
import { upsertRelayHost } from "../../lib/hostStorage";
import { MultiHostInboxGate } from "../MultiHostInboxGate";
import { MultiHostInboxStandalonePage } from "../MultiHostInboxPage";

const remote = vi.hoisted(() => ({
  value: {
    activeSourceKey: null as string | null,
    connection: null as object | null,
    currentHostId: null as string | null,
    currentRelayUsername: null as string | null,
    isAutoResuming: false,
    isConnecting: false,
    connectViaWorkspaceHost: vi.fn(async () => {}),
    disconnect: vi.fn(),
  },
}));

vi.mock("../../contexts/RemoteConnectionContext", () => ({
  useRemoteConnection: () => remote.value,
  useOptionalRemoteConnection: () => remote.value,
}));

// Every capability is on, so a row that fell back to the current source's
// delivery flag or questions would show them.
vi.mock("../../hooks/useVersion", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../hooks/useVersion")>()),
  useVersion: () => ({
    version: {
      current: "99.0.0",
      capabilities: [
        NON_HUMAN_USER_TURN_CAPABILITY,
        SESSION_ASYNC_QUESTIONS_CAPABILITY,
      ],
    },
  }),
}));

// The gate's connected shell is exercised by the borrow integration tests.
vi.mock("../../RemoteApp", () => ({
  ConnectedAppContent: ({ children }: { children: ReactNode }) => children,
}));

let lastLocationState: unknown = null;

/** Transport calls other than the merged Inbox's per-host capability read. */
function hostWrites(spy: { mock: { calls: unknown[][] } }) {
  return spy.mock.calls.filter(([path]) => path !== "/version");
}

function LocationProbe() {
  const location = useLocation();
  lastLocationState = location.state;
  return (
    <output data-testid="location">{`${location.pathname}${location.search}`}</output>
  );
}

function renderWithWorkspace(
  controller: FakeWorkspaceController,
  element: ReactNode,
  path = "/-/inbox",
) {
  return render(
    <I18nProvider>
      <MemoryRouter initialEntries={[path]}>
        <MultiHostWorkspaceControllerContext.Provider
          value={controller.asController()}
        >
          <Routes>
            <Route path="/-/inbox" element={element} />
            <Route path="*" element={<div>elsewhere</div>} />
          </Routes>
          <LocationProbe />
        </MultiHostWorkspaceControllerContext.Provider>
      </MemoryRouter>
    </I18nProvider>,
  );
}

beforeEach(() => {
  localStorage.clear();
  resetMultiHostWorkspaceUiForTests();
  setMultiHostWorkspaceEnabled(true);
  remote.value.activeSourceKey = null;
  remote.value.connection = null;
  remote.value.currentHostId = null;
  remote.value.currentRelayUsername = null;
  remote.value.isAutoResuming = false;
  remote.value.isConnecting = false;
  remote.value.connectViaWorkspaceHost.mockClear();
  remote.value.disconnect.mockClear();
});

afterEach(() => {
  cleanup();
  resetSourceRuntimeRegistryForTests();
  setMultiHostWorkspaceEnabled(false);
});

describe("MultiHostInboxPage", () => {
  function setup() {
    const alpha = makeHostState("alpha", { hostIdentity: { icon: "💻" } });
    const beta = makeHostState("beta");
    reportInbox(alpha, {
      needsAttention: [
        inboxItem("s1", {
          projectId: "shared",
          sessionTitle: "Alpha approval",
          pendingInputType: "tool-approval",
        }),
      ],
    });
    reportInbox(beta, {
      needsAttention: [
        inboxItem("s1", { projectId: "shared", sessionTitle: "Beta question" }),
      ],
      recentActivity: [
        inboxItem("b2", { sessionTitle: "Beta recent", hasUnread: true }),
      ],
    });
    const controller = new FakeWorkspaceController(makeSnapshot([alpha, beta]));
    return { alpha, beta, controller };
  }

  it("renders merged rows with emoji or display-name host markers", () => {
    const { controller } = setup();
    renderWithWorkspace(controller, <MultiHostInboxStandalonePage />);

    const attention = document.querySelector(
      "[data-multi-host-section='needsAttention']",
    ) as HTMLElement;
    const rows = within(attention).getAllByRole("link");
    expect(rows.map((row) => row.getAttribute("href"))).toEqual(
      expect.arrayContaining([
        "/-/relay/alpha/projects/shared/sessions/s1",
        "/-/relay/beta/projects/shared/sessions/s1",
      ]),
    );
    const alphaRow = rows.find((row) => row.textContent?.includes("Alpha"));
    const betaRow = rows.find((row) => row.textContent?.includes("Beta"));
    expect(
      within(alphaRow as HTMLElement).getByRole("img", { name: "Host: alpha" })
        .textContent,
    ).toBe("💻");
    expect(
      within(betaRow as HTMLElement).getByTestId("multi-host-marker-name")
        .textContent,
    ).toBe("beta");
    expect(within(alphaRow as HTMLElement).getByText("Approval")).toBeTruthy();

    // Unread uses the shared session card's bold-title hook, not a colored
    // dot that reads like a host status dot.
    expect(alphaRow?.closest("li")?.hasAttribute("data-session-unread")).toBe(
      false,
    );
    const unreadRow = screen
      .getByRole("link", { name: /Beta recent/ })
      .closest("li") as HTMLElement;
    expect(unreadRow.getAttribute("data-session-unread")).toBe("true");
    expect(unreadRow.getAttribute("data-host-id")).toBe("host-beta");
    // Screen readers hear the unread state the bold title shows.
    expect(
      screen.getByRole("link", { name: /Beta recent.*Unread/ }),
    ).toBeTruthy();
    expect(within(alphaRow as HTMLElement).queryByText("Unread")).toBeNull();
    expect(within(unreadRow).queryByRole("img", { name: "Unread" })).toBeNull();
  });

  function hostRow(hostId: string, sessionId = "s1"): HTMLElement {
    const row = [
      ...document.querySelectorAll<HTMLElement>(
        `[data-multi-host-row][data-host-id="${hostId}"]`,
      ),
    ].find((element) =>
      element.getAttribute("data-multi-host-row")?.includes(`"${sessionId}"`),
    );
    if (!row) throw new Error(`no ${hostId} row for ${sessionId}`);
    return row;
  }

  function questionsButton(row: HTMLElement): HTMLElement | null {
    return row.querySelector('button[aria-haspopup="dialog"]');
  }

  const deliveredTurn = {
    messageId: "turn-1",
    timestamp: "2026-12-06T09:59:00.000Z",
    sourceSessionId: "sender",
  };
  const askedQuestions = {
    questions: [{ messageId: "q-1", index: 0, title: "Ship it?", age: 1 }],
    omitted: false,
  };

  it("renders the single-host Inbox card, plus only the host marker", () => {
    const alpha = makeHostState("alpha", { hostIdentity: { icon: "💻" } });
    reportInbox(alpha, {
      active: [
        inboxItem("s1", {
          sessionTitle: "Alpha working",
          updatedAt: new Date().toISOString(),
          activity: "in-turn",
          isStarred: true,
          providerPhase: {
            phase: "waiting",
            workCount: 4,
            work: ["pnpm test", "pnpm lint", "pnpm typecheck"].map((label) => ({
              id: label,
              kind: "shell",
              label,
              source: "test",
            })),
          },
          modelConfig: { provider: "claude", model: "claude-opus-5-5" },
          providerRuntimeStatus: {
            kind: "retrying",
            provider: "claude",
            reason: "rate_limit",
            startedAt: "2026-12-06T09:58:00.000Z",
            retryAt: "2026-12-06T10:30:00.000Z",
            source: "test",
          },
          nonHumanUserTurn: deliveredTurn,
          asyncQuestions: askedQuestions,
        }),
      ],
    });
    saveSessionDraft({ sourceKey: alpha.sourceKey, sessionId: "s1" }, "wip");
    renderWithWorkspace(
      new FakeWorkspaceController(makeSnapshot([alpha])),
      <MultiHostInboxStandalonePage />,
    );

    const row = hostRow("host-alpha");
    const link = row.querySelector(
      "a[data-session-list-item__link]",
    ) as HTMLAnchorElement;
    // Inbox cards open the delivered turn, on the row's own host.
    expect(link.getAttribute("href")).toBe(
      "/-/relay/alpha/projects/project-1/sessions/s1?nonHumanTurn=turn-1",
    );
    expect(within(link).getByRole("img", { name: "Host: alpha" })).toBeTruthy();
    expect(row.querySelector("[data-inbox-session-meta]")).toBeTruthy();
    expect(row.querySelector("[data-inbox-model]")?.textContent).toMatch(
      /5\.5/,
    );
    expect(row.querySelector('[data-phase="waiting"]')).toBeTruthy();
    expect(within(row).getByText("4 tasks · pnpm test")).toBeTruthy();
    expect(
      within(row).getByTestId("inbox-provider-runtime-status"),
    ).toBeTruthy();
    expect(row.querySelector("[data-session-star-icon]")).toBeTruthy();
    expect(within(row).getByText("Draft")).toBeTruthy();
    const flag = within(row).getByRole("link", {
      name: "Open message from another session",
    });
    expect(flag.getAttribute("href")).toBe(link.getAttribute("href"));
    expect(questionsButton(row)).toBeTruthy();

    fireEvent.click(flag);
    expect(lastLocationState).toEqual({ hostId: "host-alpha" });
    expect(readLastActiveWorkspaceHostId()).toBe("host-alpha");
  });

  it("keeps a colliding session id's decorations and read writes on its own host", async () => {
    const alpha = makeHostState("alpha");
    const beta = makeHostState("beta");
    reportInbox(alpha, {
      needsAttention: [
        inboxItem("s1", {
          sessionTitle: "Alpha s1",
          updatedAt: new Date().toISOString(),
          nonHumanUserTurn: deliveredTurn,
          asyncQuestions: askedQuestions,
        }),
      ],
    });
    reportInbox(beta, {
      needsAttention: [inboxItem("s1", { sessionTitle: "Beta s1" })],
    });
    saveSessionDraft({ sourceKey: alpha.sourceKey, sessionId: "s1" }, "wip");
    // The shell's current source also knows an s1 with a delivered turn and
    // questions; a merged row must never fall back to it.
    getSourceRuntimeRegistry()
      .getCurrentSourceRuntime()
      .summary.reportInboxCollectionSnapshot(
        {
          needsAttention: [
            inboxItem("s1", {
              nonHumanUserTurn: { ...deliveredTurn, messageId: "current" },
              asyncQuestions: askedQuestions,
            }),
          ],
          active: [],
          recentActivity: [],
          unread8h: [],
          unread24h: [],
        },
        Date.now(),
      );
    const currentFetch = vi.spyOn(
      getSourceRuntimeRegistry().getCurrentSourceRuntime().transport,
      "fetch",
    );
    const alphaFetch = vi
      .spyOn(alpha.runtime!.transport, "fetch")
      .mockResolvedValue({ marked: true });
    const betaFetch = vi
      .spyOn(beta.runtime!.transport, "fetch")
      .mockResolvedValue({ marked: true });
    renderWithWorkspace(
      new FakeWorkspaceController(makeSnapshot([alpha, beta])),
      <MultiHostInboxStandalonePage />,
    );

    const alphaRow = hostRow("host-alpha");
    const betaRow = hostRow("host-beta");
    expect(within(alphaRow).getByText("Draft")).toBeTruthy();
    expect(questionsButton(alphaRow)).toBeTruthy();
    expect(
      within(alphaRow).getByRole("link", {
        name: "Open message from another session",
      }),
    ).toBeTruthy();
    expect(within(betaRow).queryByText("Draft")).toBeNull();
    expect(questionsButton(betaRow)).toBeNull();
    expect(
      within(betaRow).queryByRole("link", {
        name: "Open message from another session",
      }),
    ).toBeNull();
    const betaLink = betaRow.querySelector(
      "a[data-session-list-item__link]",
    ) as HTMLElement;
    expect(betaLink.getAttribute("href")).toBe(
      "/-/relay/beta/projects/project-1/sessions/s1",
    );

    await act(async () => {
      fireEvent.keyDown(betaLink, { key: "r" });
    });
    await act(async () => {
      fireEvent.keyDown(betaLink, { key: "u" });
    });
    expect(hostWrites(betaFetch)).toEqual([
      ["/sessions/s1/mark-seen", { method: "POST", body: "{}" }],
      ["/sessions/s1/mark-seen", { method: "DELETE" }],
    ]);
    expect(hostWrites(alphaFetch)).toEqual([]);
    expect(
      currentFetch.mock.calls.filter(([path]) =>
        String(path).includes("mark-seen"),
      ),
    ).toEqual([]);
  });

  it("filters rows by host chip and targets New Session at the filtered host", () => {
    const { controller } = setup();
    renderWithWorkspace(controller, <MultiHostInboxStandalonePage />);

    fireEvent.click(screen.getByRole("button", { name: "beta, Connected" }));
    expect(screen.getByTestId("location").textContent).toBe(
      "/-/inbox?host=host-beta",
    );
    const links = screen
      .getAllByRole("link")
      .map((link) => link.getAttribute("href"));
    expect(links).not.toContain("/-/relay/alpha/projects/shared/sessions/s1");
    expect(links).toContain("/-/relay/beta/projects/shared/sessions/s1");
    expect(
      screen.getByRole("link", { name: "+ New Session" }).getAttribute("href"),
    ).toBe("/-/relay/beta/new-session");

    fireEvent.click(screen.getByRole("button", { name: /^All hosts/ }));
    expect(screen.getByTestId("location").textContent).toBe("/-/inbox");
  });

  it("opens a row on its own host and records it as last active", () => {
    const { controller } = setup();
    renderWithWorkspace(controller, <MultiHostInboxStandalonePage />);

    fireEvent.click(screen.getByRole("link", { name: /Beta question/ }));
    expect(screen.getByTestId("location").textContent).toBe(
      "/-/relay/beta/projects/shared/sessions/s1",
    );
    expect(lastLocationState).toEqual({ hostId: "host-beta" });
    expect(readLastActiveWorkspaceHostId()).toBe("host-beta");
  });

  it("keeps saved hosts that share a relay username apart by host id", () => {
    const work = makeHostState("work", {
      hostId: "host-work",
      relayUsername: "alpha",
    });
    const home = makeHostState("home", {
      hostId: "host-home",
      relayUsername: "alpha",
    });
    reportInbox(work, {
      needsAttention: [inboxItem("s1", { sessionTitle: "Work session" })],
    });
    reportInbox(home, {
      needsAttention: [inboxItem("s1", { sessionTitle: "Home session" })],
    });
    renderWithWorkspace(
      new FakeWorkspaceController(makeSnapshot([work, home])),
      <MultiHostInboxStandalonePage />,
      "/-/inbox?host=host-home",
    );

    expect(screen.queryByText("Work session")).toBeNull();
    expect(
      screen.getByRole("link", { name: "+ New Session" }).getAttribute("href"),
    ).toBe("/-/relay/alpha/new-session");
    fireEvent.click(screen.getByRole("link", { name: /Home session/ }));
    expect(lastLocationState).toEqual({ hostId: "host-home" });
  });

  it("names the saved host in rendered links when hosts share a relay username", () => {
    const work = makeHostState("work", {
      hostId: "host-work",
      relayUsername: "alpha",
    });
    const home = makeHostState("home", {
      hostId: "host-home",
      relayUsername: "alpha",
    });
    const solo = makeHostState("solo");
    reportInbox(work, {
      needsAttention: [inboxItem("s1", { sessionTitle: "Work session" })],
    });
    reportInbox(home, {
      needsAttention: [
        inboxItem("s1", {
          sessionTitle: "Home session",
          nonHumanUserTurn: {
            messageId: "turn-1",
            timestamp: "2026-12-06T09:59:00.000Z",
            sourceSessionId: "sender",
          },
        }),
      ],
    });
    reportInbox(solo, {
      needsAttention: [inboxItem("s1", { sessionTitle: "Solo session" })],
    });
    renderWithWorkspace(
      new FakeWorkspaceController(makeSnapshot([work, home, solo])),
      <MultiHostInboxStandalonePage />,
    );

    const href = (link: HTMLElement) => link.getAttribute("href");
    // Copy Link and the browser's own "open in new tab" keep the host.
    expect(href(screen.getByRole("link", { name: /Work session/ }))).toBe(
      "/-/relay/alpha/projects/project-1/sessions/s1?host=host-work",
    );
    expect(href(screen.getByRole("link", { name: /Home session/ }))).toBe(
      "/-/relay/alpha/projects/project-1/sessions/s1?nonHumanTurn=turn-1&host=host-home",
    );
    expect(
      href(
        screen.getByRole("link", {
          name: "Open message from another session",
        }),
      ),
    ).toBe(
      "/-/relay/alpha/projects/project-1/sessions/s1?nonHumanTurn=turn-1&host=host-home",
    );
    // An unambiguous relay username keeps the canonical URL.
    expect(href(screen.getByRole("link", { name: /Solo session/ }))).toBe(
      "/-/relay/solo/projects/project-1/sessions/s1",
    );

    fireEvent.click(screen.getByRole("link", { name: /Work session/ }));
    expect(screen.getByTestId("location").textContent).toBe(
      "/-/relay/alpha/projects/project-1/sessions/s1?host=host-work",
    );
    expect(lastLocationState).toEqual({ hostId: "host-work" });
  });

  it("drops a stale host filter when that host is unchecked", () => {
    const { alpha, controller } = setup();
    renderWithWorkspace(
      controller,
      <MultiHostInboxStandalonePage />,
      "/-/inbox?host=host-beta&view=compact",
    );
    expect(screen.queryByText("Alpha approval")).toBeNull();

    act(() => controller.publish(makeSnapshot([alpha])));
    expect(screen.getByTestId("location").textContent).toBe(
      "/-/inbox?view=compact",
    );
    expect(screen.getByText("Alpha approval")).toBeTruthy();
    expect(
      screen.getByRole("link", { name: "+ New Session" }).getAttribute("href"),
    ).toBe("/-/relay/alpha/new-session");
  });

  it("prunes an unchecked host and updates live on tier transitions", () => {
    const { alpha, controller } = setup();
    renderWithWorkspace(controller, <MultiHostInboxStandalonePage />);
    expect(screen.queryByText("Beta recent")).toBeTruthy();

    act(() => {
      reportInbox(alpha, {
        active: [inboxItem("a9", { sessionTitle: "Now running" })],
      });
    });
    expect(
      document.querySelector("[data-multi-host-section='active']")?.textContent,
    ).toContain("Now running");

    act(() => controller.publish(makeSnapshot([alpha])));
    expect(screen.queryByText("Beta recent")).toBeNull();
    expect(screen.queryByText("Beta question")).toBeNull();
  });

  it("offers Retry, Sign in and Active Hosts for unavailable hosts", () => {
    const saved = upsertRelayHost({
      relayUrl: "wss://relay.test/ws",
      relayUsername: "delta",
      srpUsername: "limited-user",
    });
    const alpha = makeHostState("alpha");
    const offline = makeHostState("gamma", { status: "offline" });
    const expired = makeHostState("delta", {
      hostId: saved.id,
      status: "sign-in-required",
    });
    const controller = new FakeWorkspaceController(
      makeSnapshot([alpha, offline, expired]),
    );
    renderWithWorkspace(controller, <MultiHostInboxStandalonePage />);

    expect(screen.getByText(/Offline: gamma/)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(controller.retryHost).toHaveBeenCalledWith("host-gamma");

    fireEvent.click(
      screen.getAllByRole("button", { name: "Active hosts…" })[0]!,
    );
    expect(readActiveHostsDialogOpen()).toBe(true);

    fireEvent.click(screen.getByRole("button", { name: "Sign in to delta" }));
    const location = screen.getByTestId("location").textContent ?? "";
    expect(location.startsWith("/login/relay?")).toBe(true);
    const params = new URLSearchParams(location.split("?")[1]);
    expect(params.get("returnTo")).toBe("/-/inbox");
    // The expired host's own account, not the relay owner's.
    expect(params.get("u")).toBe("delta");
    expect(params.get("as")).toBe("limited-user");
  });

  it("orders a rapid read then unread on one host so the later unread wins", async () => {
    const beta = makeHostState("beta");
    reportInbox(beta, {
      needsAttention: [inboxItem("s1", { sessionTitle: "Beta s1" })],
    });
    // The server applies writes in arrival order; the read is slow.
    let serverUnread = false;
    let releaseRead = () => {};
    const fetch = vi
      .spyOn(beta.runtime!.transport, "fetch")
      .mockImplementation(async (_path, init) => {
        if (init?.method === "POST")
          await new Promise<void>((resolve) => {
            releaseRead = resolve;
          });
        serverUnread = init?.method === "DELETE";
        return { marked: true } as never;
      });
    renderWithWorkspace(
      new FakeWorkspaceController(makeSnapshot([beta])),
      <MultiHostInboxStandalonePage />,
    );
    const link = hostRow("host-beta").querySelector(
      "a[data-session-list-item__link]",
    ) as HTMLElement;

    await act(async () => {
      fireEvent.keyDown(link, { key: "r" });
      fireEvent.keyDown(link, { key: "u" });
    });
    // The unread waits for the delayed read instead of racing past it.
    expect(hostWrites(fetch)).toHaveLength(1);
    await act(async () => releaseRead());
    expect(
      hostWrites(fetch).map(([, init]) => (init as RequestInit)?.method),
    ).toEqual(["POST", "DELETE"]);
    expect(serverUnread).toBe(true);

    // The server's resulting state converges the row.
    act(() =>
      reportInbox(beta, {
        needsAttention: [
          inboxItem("s1", { sessionTitle: "Beta s1", hasUnread: serverUnread }),
        ],
      }),
    );
    expect(hostRow("host-beta").getAttribute("data-session-unread")).toBe(
      "true",
    );
  });

  function middleClick(element: HTMLElement) {
    fireEvent(
      element,
      new MouseEvent("auxclick", {
        bubbles: true,
        cancelable: true,
        button: 1,
      }),
    );
  }

  it("opens new tabs on the row's saved host, keeping same-tab URLs canonical", () => {
    const alpha = makeHostState("alpha");
    reportInbox(alpha, {
      needsAttention: [
        inboxItem("s1", {
          sessionTitle: "Alpha s1",
          nonHumanUserTurn: deliveredTurn,
        }),
      ],
    });
    const open = vi.spyOn(window, "open").mockReturnValue(null);
    renderWithWorkspace(
      new FakeWorkspaceController(makeSnapshot([alpha])),
      <MultiHostInboxStandalonePage />,
    );
    const row = hostRow("host-alpha");
    const link = row.querySelector(
      "a[data-session-list-item__link]",
    ) as HTMLElement;
    const canonical =
      "/-/relay/alpha/projects/project-1/sessions/s1?nonHumanTurn=turn-1";
    expect(link.getAttribute("href")).toBe(canonical);
    const newTab = `${canonical}&host=host-alpha`;

    fireEvent.click(link, { metaKey: true });
    fireEvent.click(link, { ctrlKey: true });
    middleClick(link);
    const flag = within(row).getByRole("link", {
      name: "Open message from another session",
    });
    fireEvent.click(flag, { shiftKey: true });
    middleClick(flag);
    expect(open.mock.calls).toEqual(
      Array.from({ length: 5 }, () => [newTab, "_blank", "noopener"]),
    );
    expect(screen.getByTestId("location").textContent).toBe("/-/inbox");
    open.mockRestore();
  });

  it("routes multi-select bulk actions and row menu metadata writes to each row's own host", async () => {
    const alpha = makeHostState("alpha");
    const beta = makeHostState("beta");
    reportInbox(alpha, {
      unread8h: [
        inboxItem("shared-id", {
          sessionTitle: "Alpha unread",
          hasUnread: true,
        }),
      ],
    });
    reportInbox(beta, {
      unread8h: [
        inboxItem("shared-id", {
          sessionTitle: "Beta unread",
          hasUnread: true,
        }),
      ],
    });

    const currentFetch = vi.spyOn(
      getSourceRuntimeRegistry().getCurrentSourceRuntime().transport,
      "fetch",
    );
    const alphaFetch = vi
      .spyOn(alpha.runtime!.transport, "fetch")
      .mockResolvedValue({ marked: true, updated: true });
    const betaFetch = vi
      .spyOn(beta.runtime!.transport, "fetch")
      .mockResolvedValue({ marked: true, updated: true });

    renderWithWorkspace(
      new FakeWorkspaceController(makeSnapshot([alpha, beta])),
      <MultiHostInboxStandalonePage />,
    );

    // Single-row menu Star writes to beta's runtime, never the current source.
    const betaRow = hostRow("host-beta", "shared-id");
    fireEvent.click(within(betaRow).getByLabelText("Session options"));
    await act(async () => {
      fireEvent.click(screen.getByRole("menuitem", { name: "Star" }));
    });
    expect(betaFetch).toHaveBeenCalledWith(
      "/sessions/shared-id/metadata",
      expect.objectContaining({
        method: "PUT",
        body: JSON.stringify({ starred: true }),
      }),
    );
    expect(hostWrites(alphaFetch)).toEqual([]);
    expect(currentFetch).not.toHaveBeenCalled();

    // Multi-select both colliding rows via tier Select and bulk Mark read.
    fireEvent.click(screen.getByRole("button", { name: "Select" }));
    fireEvent.click(screen.getByRole("button", { name: "Select tier" }));
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Mark read" }));
    });
    expect(alphaFetch).toHaveBeenCalledWith(
      "/sessions/shared-id/mark-seen",
      expect.objectContaining({ method: "POST" }),
    );
    expect(betaFetch).toHaveBeenCalledWith(
      "/sessions/shared-id/mark-seen",
      expect.objectContaining({ method: "POST" }),
    );
    expect(currentFetch).not.toHaveBeenCalled();

    // Undo restores unread on both hosts independently.
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Undo" }));
    });
    expect(alphaFetch).toHaveBeenCalledWith(
      "/sessions/shared-id/mark-seen",
      expect.objectContaining({ method: "DELETE" }),
    );
    expect(betaFetch).toHaveBeenCalledWith(
      "/sessions/shared-id/mark-seen",
      expect.objectContaining({ method: "DELETE" }),
    );
    expect(currentFetch).not.toHaveBeenCalled();
  });

  it("filters merged rows by labels and Started via across mixed-version hosts", async () => {
    const alpha = makeHostState("alpha");
    const beta = makeHostState("beta");
    reportInbox(alpha, {
      needsAttention: [
        inboxItem("worker", {
          sessionTitle: "Alpha worker",
          creationProvenance: { surface: "api" },
          labels: ["implementor"],
          inboxVisibility: "active-only",
        }),
        inboxItem("mine", {
          sessionTitle: "Alpha mine",
          creationProvenance: { surface: "web" },
        }),
      ],
    });
    // An older host: no labels, provenance or label capability.
    reportInbox(beta, {
      needsAttention: [inboxItem("old", { sessionTitle: "Beta old" })],
    });
    const alphaFetch = vi
      .spyOn(alpha.runtime!.transport, "fetch")
      .mockImplementation(async (path) =>
        path === "/version"
          ? ({
              current: "0.15.2",
              capabilities: [
                SESSION_LABELS_CAPABILITY,
                SESSION_CREATION_PROVENANCE_CAPABILITY,
              ],
            } as never)
          : ({ updated: true } as never),
      );
    const betaFetch = vi
      .spyOn(beta.runtime!.transport, "fetch")
      .mockImplementation(async (path) =>
        path === "/version"
          ? ({ current: "0.11.0", capabilities: [] } as never)
          : ({ updated: true } as never),
      );
    renderWithWorkspace(
      new FakeWorkspaceController(makeSnapshot([alpha, beta])),
      <MultiHostInboxStandalonePage />,
    );
    await act(async () => {});
    const titles = () =>
      [
        ...document.querySelectorAll(
          "[data-multi-host-row] [data-session-list-item__title]",
        ),
      ].map((title) => title.textContent);

    expect(
      hostRow("host-alpha", "worker").querySelector(
        "[data-inbox-session-labels]",
      )?.textContent,
    ).toBe("Active onlyimplementor");
    const labelsFilter = screen.getByRole("button", {
      name: "Filter by Labels",
    });
    fireEvent.click(labelsFilter);
    fireEvent.click(
      screen.getByRole("menuitemcheckbox", { name: "implementor" }),
    );
    expect(titles()).toEqual(["Alpha worker"]);
    fireEvent.click(
      screen.getByRole("menuitemcheckbox", { name: "Unlabeled" }),
    );
    expect(titles()).toEqual(
      expect.arrayContaining(["Alpha worker", "Alpha mine", "Beta old"]),
    );
    expect(
      localStorage.getItem("yep-anywhere-inbox-labels:multi-host-inbox"),
    ).toBe(JSON.stringify(["__unlabeled__", "implementor"]));
    fireEvent.click(
      screen.getByRole("menuitemcheckbox", { name: "All labels" }),
    );
    fireEvent.keyDown(document.activeElement ?? document.body, {
      key: "Escape",
    });

    fireEvent.click(
      screen.getByRole("button", { name: "Filter by Started via" }),
    );
    fireEvent.click(screen.getByRole("menuitemradio", { name: "YA UI" }));
    expect(titles()).toEqual(["Alpha mine"]);
    fireEvent.click(
      screen.getByRole("button", { name: "Filter by Started via" }),
    );
    fireEvent.click(
      screen.getByRole("menuitemradio", { name: "Unknown / external" }),
    );
    expect(titles()).toEqual(["Beta old"]);
    fireEvent.click(
      screen.getByRole("button", { name: "Filter by Started via" }),
    );
    fireEvent.click(
      screen.getByRole("menuitemradio", { name: "All sessions" }),
    );

    // Editing is offered only on the host that stores labels, and saves there.
    fireEvent.click(
      within(hostRow("host-beta", "old")).getByLabelText("Session options"),
    );
    expect(
      screen.queryByRole("menuitem", { name: "Labels & Inbox..." }),
    ).toBeNull();
    fireEvent.keyDown(document.activeElement ?? document.body, {
      key: "Escape",
    });
    fireEvent.click(
      within(hostRow("host-alpha", "worker")).getByLabelText("Session options"),
    );
    fireEvent.click(
      screen.getByRole("menuitem", { name: "Labels & Inbox..." }),
    );
    fireEvent.click(screen.getByRole("button", { name: "Add label reviewer" }));
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Save" }));
    });
    // Only the changed field: visibility was not touched.
    expect(alphaFetch).toHaveBeenCalledWith("/sessions/worker/metadata", {
      method: "PUT",
      body: JSON.stringify({ labels: ["implementor", "reviewer"] }),
    });
    expect(hostWrites(betaFetch)).toEqual([]);
  });

  it("rechecks a host's capabilities on reconnect and runtime replacement, failing closed meanwhile", async () => {
    const alpha = makeHostState("alpha");
    reportInbox(alpha, {
      needsAttention: [inboxItem("worker", { sessionTitle: "Alpha worker" })],
    });
    const labelsVersion = {
      current: "0.15.2",
      capabilities: [SESSION_LABELS_CAPABILITY],
    };
    let serverVersion: object = labelsVersion;
    const alphaFetch = vi
      .spyOn(alpha.runtime!.transport, "fetch")
      .mockImplementation(async (path) =>
        path === "/version"
          ? (serverVersion as never)
          : ({ updated: true } as never),
      );
    const versionReads = () =>
      alphaFetch.mock.calls.filter(([path]) => path === "/version").length;
    const controller = new FakeWorkspaceController(makeSnapshot([alpha]));
    renderWithWorkspace(controller, <MultiHostInboxStandalonePage />);
    await act(async () => {});
    const offersLabels = () => {
      fireEvent.click(
        within(hostRow("host-alpha", "worker")).getByLabelText(
          "Session options",
        ),
      );
      const offered =
        screen.queryByRole("menuitem", { name: "Labels & Inbox..." }) !== null;
      fireEvent.keyDown(document.activeElement ?? document.body, {
        key: "Escape",
      });
      return offered;
    };
    expect(offersLabels()).toBe(true);
    expect(versionReads()).toBe(1);

    // The pooled runtime drops and reconnects to a downgraded server.
    serverVersion = { current: "0.11.0", capabilities: [] };
    await act(async () => {
      controller.publish(makeSnapshot([{ ...alpha, status: "connecting" }]));
    });
    expect(offersLabels()).toBe(false);
    await act(async () => {
      controller.publish(makeSnapshot([{ ...alpha, status: "connected" }]));
    });
    expect(versionReads()).toBe(2);
    expect(offersLabels()).toBe(false);

    // A replacement runtime is unknown until its own read answers.
    let answer: ((version: object) => void) | undefined;
    const replacementFetch = vi.fn(async (path: string) =>
      path === "/version"
        ? new Promise((resolve) => {
            answer = resolve;
          })
        : { updated: true },
    );
    const replacement = {
      ...alpha.runtime!,
      transport: Object.create(alpha.runtime!.transport, {
        fetch: { value: replacementFetch },
      }),
    };
    serverVersion = labelsVersion;
    await act(async () => {
      controller.publish(
        makeSnapshot([{ ...alpha, status: "connected", runtime: replacement }]),
      );
    });
    expect(replacementFetch).toHaveBeenCalledWith("/version");
    expect(offersLabels()).toBe(false);
    await act(async () => answer?.(labelsVersion));
    expect(offersLabels()).toBe(true);
    expect(versionReads()).toBe(2);
  });
});

describe("MultiHostInboxGate", () => {
  const standalone = <div>standalone inbox</div>;

  it("redirects to the single-host Inbox when the opt-in is off", () => {
    setMultiHostWorkspaceEnabled(false);
    remote.value.currentRelayUsername = "alpha";
    renderWithWorkspace(
      new FakeWorkspaceController(makeSnapshot([])),
      <MultiHostInboxGate standalone={standalone} />,
    );
    expect(screen.getByTestId("location").textContent).toBe(
      "/-/relay/alpha/inbox",
    );
  });

  it("borrows the last active connected host instead of dialing", async () => {
    const alpha = makeHostState("alpha");
    const beta = makeHostState("beta");
    recordLastActiveWorkspaceHost("host-beta");
    renderWithWorkspace(
      new FakeWorkspaceController(makeSnapshot([alpha, beta])),
      <MultiHostInboxGate standalone={standalone} />,
    );
    await act(async () => {});
    expect(remote.value.connectViaWorkspaceHost).toHaveBeenCalledWith(
      "host-beta",
      { warmOnly: true },
    );
    expect(screen.queryByText("standalone inbox")).toBeNull();
  });

  it("stands alone while no active host is connected", () => {
    const offline = makeHostState("gamma", { status: "offline" });
    renderWithWorkspace(
      new FakeWorkspaceController(makeSnapshot([offline])),
      <MultiHostInboxGate standalone={standalone} />,
    );
    expect(screen.getByText("standalone inbox")).toBeTruthy();
    expect(remote.value.connectViaWorkspaceHost).not.toHaveBeenCalled();
  });

  it("releases a terminally disconnected lease when no checked host is warm", () => {
    remote.value.activeSourceKey = "host:host-alpha";
    remote.value.currentHostId = "host-alpha";
    renderWithWorkspace(
      new FakeWorkspaceController(
        makeSnapshot([makeHostState("alpha", { status: "offline" })]),
      ),
      <MultiHostInboxGate standalone={standalone} />,
    );
    expect(remote.value.disconnect).toHaveBeenCalledWith(false);
    expect(screen.getByText("standalone inbox")).toBeTruthy();
  });
});
