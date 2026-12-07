// @vitest-environment jsdom
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  within,
} from "@testing-library/react";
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
import { resetSourceRuntimeRegistryForTests } from "../../lib/sourceRuntime";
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

// The gate's connected shell is exercised by the borrow integration tests.
vi.mock("../../RemoteApp", () => ({
  ConnectedAppContent: ({ children }: { children: ReactNode }) => children,
}));

let lastLocationState: unknown = null;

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

    // Unread uses the shared bold-title hook, not a colored dot that reads
    // like a host status dot.
    expect(alphaRow?.hasAttribute("data-session-unread")).toBe(false);
    const unreadRow = screen.getByRole("link", { name: /Beta recent/ });
    expect(unreadRow.getAttribute("data-session-unread")).toBe("true");
    expect(within(unreadRow).getByText("Unread")).toBeTruthy();
    expect(within(unreadRow).queryByRole("img", { name: "Unread" })).toBeNull();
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
