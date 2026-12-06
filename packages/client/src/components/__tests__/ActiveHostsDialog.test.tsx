// @vitest-environment jsdom
import {
  cleanup,
  fireEvent,
  render,
  screen,
  within,
} from "@testing-library/react";
import {
  Link,
  MemoryRouter,
  Route,
  Routes,
  useLocation,
} from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MultiHostWorkspaceControllerContext } from "../../contexts/MultiHostWorkspaceControllerContext";
import { I18nProvider } from "../../i18n";
import { upsertRelayHost } from "../../lib/hostStorage";
import {
  FakeWorkspaceController,
  makeHostState,
  makeSnapshot,
} from "../../lib/__tests__/multiHostWorkspaceFixtures";
import { setMultiHostWorkspaceEnabled } from "../../lib/multiHostWorkspacePreference";
import {
  openActiveHostsDialog,
  readActiveHostsDialogOpen,
  resetMultiHostWorkspaceUiForTests,
} from "../../lib/multiHostWorkspaceUi";
import { resetSourceRuntimeRegistryForTests } from "../../lib/sourceRuntime";
import { MultiHostWorkspaceUiHost } from "../ActiveHostsDialog";

const remote = vi.hoisted(() => ({
  value: {
    activeSourceKey: null as string | null,
    currentHostId: null as string | null,
    disconnect: vi.fn(),
  },
}));

vi.mock("../../contexts/RemoteConnectionContext", () => ({
  useOptionalRemoteConnection: () => remote.value,
}));

function LocationProbe() {
  const location = useLocation();
  return (
    <output data-testid="location">{`${location.pathname}${location.search}`}</output>
  );
}

function renderDialog(controller: FakeWorkspaceController) {
  openActiveHostsDialog();
  return render(
    <I18nProvider>
      <MemoryRouter initialEntries={["/-/inbox"]}>
        <MultiHostWorkspaceControllerContext.Provider
          value={controller.asController()}
        >
          <Routes>
            <Route path="*" element={<LocationProbe />} />
          </Routes>
          <MultiHostWorkspaceUiHost />
        </MultiHostWorkspaceControllerContext.Provider>
      </MemoryRouter>
    </I18nProvider>,
  );
}

function hostRow(hostId: string): HTMLElement {
  const row = document.querySelector(`[data-host-id='${hostId}']`);
  if (!(row instanceof HTMLElement)) throw new Error(`no row ${hostId}`);
  return row;
}

beforeEach(() => {
  localStorage.clear();
  resetMultiHostWorkspaceUiForTests();
  setMultiHostWorkspaceEnabled(true);
  remote.value.activeSourceKey = null;
  remote.value.currentHostId = null;
  remote.value.disconnect.mockClear();
});

afterEach(() => {
  cleanup();
  resetSourceRuntimeRegistryForTests();
  setMultiHostWorkspaceEnabled(false);
});

describe("ActiveHostsDialog", () => {
  function setup() {
    const alpha = makeHostState("alpha", { hostIdentity: { icon: "💻" } });
    const gamma = makeHostState("gamma", { status: "offline" });
    const delta = makeHostState("delta", { status: "sign-in-required" });
    const controller = new FakeWorkspaceController(
      makeSnapshot(
        [alpha, gamma, delta],
        [
          {
            hostId: "host-epsilon",
            displayName: "epsilon",
            relayUsername: "epsilon",
            hasSession: true,
            checked: false,
          },
        ],
        { muxHostCount: 2, slotLimit: 5 },
      ),
    );
    return controller;
  }

  it("toggles hosts and shows live status per host", () => {
    const controller = setup();
    renderDialog(controller);

    expect(
      within(hostRow("host-alpha")).getByRole("img", { name: "Host: alpha" })
        .textContent,
    ).toBe("💻");
    expect(
      screen.getByTestId("active-hosts-status-host-alpha").textContent,
    ).toBe("Connected");
    expect(
      screen.getByTestId("active-hosts-status-host-gamma").textContent,
    ).toBe("Offline");
    expect(
      screen.getByTestId("active-hosts-status-host-delta").textContent,
    ).toBe("Sign in required");
    expect(
      screen.getByTestId("active-hosts-status-host-epsilon").textContent,
    ).toBe("Paused");

    fireEvent.click(within(hostRow("host-alpha")).getByRole("checkbox"));
    expect(controller.setHostEnabled).toHaveBeenCalledWith("host-alpha", false);
    fireEvent.click(within(hostRow("host-epsilon")).getByRole("checkbox"));
    expect(controller.setHostEnabled).toHaveBeenCalledWith(
      "host-epsilon",
      true,
    );
  });

  it("retries an offline host and reports mux slot usage", () => {
    const controller = setup();
    renderDialog(controller);

    fireEvent.click(
      within(hostRow("host-gamma")).getByRole("button", { name: "Retry" }),
    );
    expect(controller.retryHost).toHaveBeenCalledWith("host-gamma");
    expect(screen.getByTestId("active-hosts-mux-usage").textContent).toContain(
      "2 / 5 mux",
    );
    expect(screen.getByTestId("active-hosts-mux-usage").textContent).toContain(
      "extra /ws connections",
    );
  });

  it("signs in to an expired host through its relay login form", () => {
    const saved = upsertRelayHost({
      relayUrl: "wss://relay.test/ws",
      relayUsername: "delta",
      srpUsername: "me",
    });
    const delta = makeHostState("delta", {
      hostId: saved.id,
      status: "sign-in-required",
    });
    const controller = new FakeWorkspaceController(makeSnapshot([delta]));
    renderDialog(controller);

    fireEvent.click(screen.getByRole("button", { name: "Sign in" }));
    const location = screen.getByTestId("location").textContent ?? "";
    const [pathname, search] = location.split("?");
    const params = new URLSearchParams(search);
    expect(pathname).toBe("/login/relay");
    expect(params.get("u")).toBe("delta");
    expect(params.get("r")).toBe("wss://relay.test/ws");
    expect(params.get("returnTo")).toBe("/-/inbox");
    expect(readActiveHostsDialogOpen()).toBe(false);
  });

  it("opens the host manager without signing pooled hosts out", () => {
    renderDialog(setup());

    fireEvent.click(screen.getByRole("button", { name: "Add / Manage Hosts" }));
    expect(screen.getByTestId("location").textContent).toBe("/login");
    expect(remote.value.disconnect).toHaveBeenCalledWith(false);
    expect(screen.queryByTestId("active-hosts-dialog")).toBeNull();
  });

  it("records the route's checked host as last active", () => {
    remote.value.currentHostId = "host-alpha";
    renderDialog(setup());
    expect(
      localStorage.getItem(
        "yep-anywhere-multi-host-workspace-last-active-host-id",
      ),
    ).toBe("host-alpha");
  });

  it("releases a disconnected Inbox lease when leaving for login", () => {
    // A terminal disconnect left the lease's source but no connection.
    remote.value.activeSourceKey = "host:host-alpha";
    const controller = setup();
    render(
      <I18nProvider>
        <MemoryRouter initialEntries={["/-/inbox"]}>
          <MultiHostWorkspaceControllerContext.Provider
            value={controller.asController()}
          >
            <Link to="/login">leave</Link>
            <MultiHostWorkspaceUiHost />
          </MultiHostWorkspaceControllerContext.Provider>
        </MemoryRouter>
      </I18nProvider>,
    );
    expect(remote.value.disconnect).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("link", { name: "leave" }));
    expect(remote.value.disconnect).toHaveBeenCalledWith(false);
  });
});
