// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import {
  MemoryRouter,
  Route,
  Routes,
  useLocation,
  useNavigate,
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
import type { MultiHostWorkspaceHostState } from "../../lib/multiHostWorkspace";
import { setMultiHostWorkspaceEnabled } from "../../lib/multiHostWorkspacePreference";
import {
  readActiveHostsDialogOpen,
  readLastActiveWorkspaceHostId,
  resetMultiHostWorkspaceUiForTests,
} from "../../lib/multiHostWorkspaceUi";
import { resetSourceRuntimeRegistryForTests } from "../../lib/sourceRuntime";
import { HostScopeDropdown } from "../HostScopeDropdown";
import { HostScopeReturnState } from "../HostScopeReturnState";

const remote = vi.hoisted(() => ({
  value: {
    currentHostId: null as string | null,
    connection: {} as object | null,
  } as { currentHostId: string | null; connection: object | null } | null,
}));

vi.mock("../../contexts/RemoteConnectionContext", () => ({
  useOptionalRemoteConnection: () => remote.value,
}));

function LocationProbe() {
  const location = useLocation();
  const state = location.state as { hostId?: string } | null;
  return (
    <>
      <output data-testid="location">{`${location.pathname}${location.search}`}</output>
      <output data-testid="route-host">{state?.hostId ?? ""}</output>
    </>
  );
}

function StateProbe() {
  const location = useLocation();
  return <output data-testid="state">{JSON.stringify(location.state)}</output>;
}

function renderDropdown(
  controller: FakeWorkspaceController | null,
  path = "/-/relay/alpha/settings/providers?tab=1",
) {
  const tree = (
    <MemoryRouter initialEntries={[path]}>
      <Routes>
        <Route
          path="*"
          element={
            <>
              <HostScopeDropdown />
              <LocationProbe />
            </>
          }
        />
      </Routes>
    </MemoryRouter>
  );
  return render(
    <I18nProvider>
      {controller ? (
        <MultiHostWorkspaceControllerContext.Provider
          value={controller.asController()}
        >
          {tree}
        </MultiHostWorkspaceControllerContext.Provider>
      ) : (
        tree
      )}
    </I18nProvider>,
  );
}

function trigger(): HTMLElement {
  const element = document.querySelector("[data-host-scope-trigger]");
  if (!(element instanceof HTMLElement)) throw new Error("no trigger");
  return element;
}

function openMenu() {
  fireEvent.click(trigger());
}

function row(hostId: string): HTMLElement {
  const element = document.querySelector(`[data-host-scope-host='${hostId}']`);
  if (!(element instanceof HTMLElement)) throw new Error(`no row ${hostId}`);
  return element;
}

function controllerFor(hosts: MultiHostWorkspaceHostState[]) {
  return new FakeWorkspaceController(makeSnapshot(hosts));
}

/** Router controls a test can press: Back, and finishing a relay sign-in. */
function HistoryControls() {
  const navigate = useNavigate();
  const location = useLocation();
  const returnTo = new URLSearchParams(location.search).get("returnTo");
  return (
    <>
      <button type="button" onClick={() => navigate(-1)}>
        Back
      </button>
      {returnTo && (
        <button type="button" onClick={() => navigate(returnTo)}>
          Finish sign in
        </button>
      )}
    </>
  );
}

beforeEach(() => {
  sessionStorage.clear();
  localStorage.clear();
  resetMultiHostWorkspaceUiForTests();
  setMultiHostWorkspaceEnabled(true);
  remote.value = { currentHostId: "host-alpha", connection: {} };
});

afterEach(() => {
  cleanup();
  resetSourceRuntimeRegistryForTests();
  setMultiHostWorkspaceEnabled(false);
});

describe("HostScopeDropdown", () => {
  it("renders nothing and follows no pool state while the workspace is off", () => {
    setMultiHostWorkspaceEnabled(false);
    const controller = controllerFor([makeHostState("alpha")]);
    const subscribe = vi.spyOn(controller, "subscribe");
    renderDropdown(controller);
    expect(document.querySelector("[data-host-scope-trigger]")).toBeNull();
    expect(subscribe).not.toHaveBeenCalled();

    cleanup();
    // Local and native modes mount no workspace controller at all.
    setMultiHostWorkspaceEnabled(true);
    renderDropdown(null);
    expect(document.querySelector("[data-host-scope-trigger]")).toBeNull();
  });

  it("shows the current host's marker and every host's live status", () => {
    renderDropdown(
      controllerFor([
        makeHostState("alpha", { hostIdentity: { icon: "💻" } }),
        makeHostState("beta"),
        makeHostState("gamma", { status: "connecting" }),
        makeHostState("delta", { status: "offline" }),
        makeHostState("epsilon", { status: "sign-in-required" }),
      ]),
    );

    expect(trigger().getAttribute("aria-label")).toBe(
      "Host: alpha. Switch host",
    );
    expect(trigger().textContent).toContain("💻");

    openMenu();
    const menu = screen.getByRole("menu", { name: "Switch host" });
    expect(menu).toBeTruthy();
    expect(row("host-alpha").getAttribute("aria-checked")).toBe("true");
    expect(row("host-alpha").textContent).toContain("@alpha · Current");
    expect(row("host-beta").textContent).toContain("@beta · Warm");
    expect(row("host-gamma").textContent).toContain("@gamma · Connecting…");
    expect(row("host-delta").textContent).toContain("@delta · Offline");
    expect(row("host-epsilon").textContent).toContain(
      "@epsilon · Sign in required",
    );
  });

  it("names a host without a marker by its display name", () => {
    renderDropdown(controllerFor([makeHostState("alpha")]));
    expect(trigger().textContent).toContain("alpha");
    expect(trigger().querySelector("[data-multi-host-marker]")).toBeNull();
  });

  it("moves the page to the chosen saved host when relay usernames collide", () => {
    const one = upsertRelayHost({
      relayUrl: "wss://relay-one.test/ws",
      relayUsername: "shared",
      srpUsername: "me",
    });
    const two = upsertRelayHost({
      relayUrl: "wss://relay-two.test/ws",
      relayUsername: "shared",
      srpUsername: "me",
    });
    expect(one.id).not.toBe(two.id);
    remote.value = { currentHostId: one.id, connection: {} };
    renderDropdown(
      controllerFor([
        makeHostState("one", {
          hostId: one.id,
          relayUsername: "shared",
          relayUrl: "wss://relay-one.test/ws",
        }),
        makeHostState("two", {
          hostId: two.id,
          relayUsername: "shared",
          relayUrl: "wss://relay-two.test/ws",
        }),
      ]),
      "/-/relay/shared/settings/providers?tab=1",
    );

    openMenu();
    expect(row(one.id).textContent).toContain("@shared (relay-one.test)");
    expect(row(two.id).textContent).toContain("@shared (relay-two.test)");
    fireEvent.click(row(two.id));

    expect(screen.getByTestId("location").textContent).toBe(
      "/-/relay/shared/settings/providers",
    );
    expect(screen.getByTestId("route-host").textContent).toBe(two.id);
    expect(readLastActiveWorkspaceHostId()).toBe(two.id);
  });

  it("tells apart saved hosts on one relay domain by path, then by saved host", () => {
    renderDropdown(
      controllerFor([
        makeHostState("ws", {
          hostId: "host-ws",
          relayUsername: "shared",
          relayUrl: "wss://relay.test/ws",
        }),
        makeHostState("ws2", {
          hostId: "host-ws2",
          relayUsername: "shared",
          relayUrl: "wss://relay.test/ws2",
        }),
        makeHostState("twin-a", {
          hostId: "saved-twin-aaaaaa",
          relayUsername: "twin",
          relayUrl: "wss://relay.test/ws",
        }),
        makeHostState("twin-b", {
          hostId: "saved-twin-bbbbbb",
          relayUsername: "twin",
          relayUrl: "wss://relay.test/ws",
        }),
      ]),
    );
    openMenu();
    expect(row("host-ws").textContent).toContain("@shared (relay.test/ws)");
    expect(row("host-ws2").textContent).toContain("@shared (relay.test/ws2)");
    expect(row("saved-twin-aaaaaa").textContent).toContain(
      "@twin (relay.test/ws #aaaaaa)",
    );
    expect(row("saved-twin-bbbbbb").textContent).toContain(
      "@twin (relay.test/ws #bbbbbb)",
    );
  });

  it("starts the chosen host's page from stateFor beside its saved host id", () => {
    const controller = controllerFor([
      makeHostState("alpha"),
      makeHostState("beta"),
    ]);
    render(
      <I18nProvider>
        <MultiHostWorkspaceControllerContext.Provider
          value={controller.asController()}
        >
          <MemoryRouter initialEntries={["/-/relay/alpha/projects"]}>
            <Routes>
              <Route
                path="*"
                element={
                  <>
                    <HostScopeDropdown
                      stateFor={() => ({ hostId: "spoofed", carried: 1 })}
                    />
                    <StateProbe />
                  </>
                }
              />
            </Routes>
          </MemoryRouter>
        </MultiHostWorkspaceControllerContext.Provider>
      </I18nProvider>,
    );
    openMenu();
    fireEvent.click(row("host-beta"));
    expect(screen.getByTestId("state").textContent).toBe(
      JSON.stringify({ hostId: "host-beta", carried: 1 }),
    );
  });

  it("selecting the current host stays put", () => {
    renderDropdown(
      controllerFor([makeHostState("alpha"), makeHostState("beta")]),
    );
    openMenu();
    fireEvent.click(row("host-alpha"));
    expect(screen.getByTestId("location").textContent).toBe(
      "/-/relay/alpha/settings/providers?tab=1",
    );
    expect(screen.getByTestId("route-host").textContent).toBe("");
  });

  it("keeps naming an unchecked current host as the current choice", () => {
    const saved = upsertRelayHost({
      relayUrl: "wss://relay.test/ws",
      relayUsername: "zeta",
      srpUsername: "me",
    });
    remote.value = { currentHostId: saved.id, connection: {} };
    renderDropdown(controllerFor([makeHostState("beta")]), "/-/relay/zeta/");

    expect(trigger().getAttribute("data-host-scope-trigger")).toBe(saved.id);
    openMenu();
    expect(row(saved.id).getAttribute("aria-checked")).toBe("true");
    expect(row(saved.id).textContent).toContain("@zeta · Current");
    fireEvent.click(row("host-beta"));
    expect(screen.getByTestId("location").textContent).toBe("/-/relay/beta/");
    expect(screen.getByTestId("route-host").textContent).toBe("host-beta");
  });

  it("sends a signed-out host to its sign-in, returning to the same page", () => {
    renderDropdown(
      controllerFor([
        makeHostState("alpha"),
        makeHostState("delta", { status: "sign-in-required" }),
      ]),
    );
    openMenu();
    fireEvent.click(row("host-delta"));
    const location = screen.getByTestId("location").textContent ?? "";
    expect(location.startsWith("/login/relay?")).toBe(true);
    expect(new URLSearchParams(location.split("?")[1]).get("returnTo")).toBe(
      "/-/relay/delta/settings/providers",
    );
  });

  it("opens the shared Active Hosts dialog from Choose active hosts…", () => {
    renderDropdown(controllerFor([makeHostState("alpha")]));
    openMenu();
    fireEvent.click(
      screen.getByRole("menuitem", { name: "Choose active hosts…" }),
    );
    expect(readActiveHostsDialogOpen()).toBe(true);
  });

  it("names the saved host of a bare relay entry, so Back returns to it", () => {
    const one = upsertRelayHost({
      relayUrl: "wss://relay-one.test/ws",
      relayUsername: "shared",
      srpUsername: "me",
    });
    const two = upsertRelayHost({
      relayUrl: "wss://relay-two.test/ws",
      relayUsername: "shared",
      srpUsername: "me",
    });
    remote.value = { currentHostId: one.id, connection: {} };
    const controller = controllerFor([
      makeHostState("one", { hostId: one.id, relayUsername: "shared" }),
      makeHostState("two", { hostId: two.id, relayUsername: "shared" }),
    ]);
    render(
      <I18nProvider>
        <MultiHostWorkspaceControllerContext.Provider
          value={controller.asController()}
        >
          {/* Opened from a typed or pasted URL: no host id in the entry. */}
          <MemoryRouter initialEntries={["/-/relay/shared/projects"]}>
            <HistoryControls />
            <Routes>
              <Route
                path="*"
                element={
                  <>
                    <HostScopeDropdown />
                    <LocationProbe />
                  </>
                }
              />
            </Routes>
          </MemoryRouter>
        </MultiHostWorkspaceControllerContext.Provider>
      </I18nProvider>,
    );

    openMenu();
    fireEvent.click(row(two.id));
    expect(screen.getByTestId("route-host").textContent).toBe(two.id);

    fireEvent.click(screen.getByRole("button", { name: "Back" }));
    expect(screen.getByTestId("location").textContent).toBe(
      "/-/relay/shared/projects",
    );
    expect(screen.getByTestId("route-host").textContent).toBe(one.id);
  });

  it("carries the page's state through a signed-out host's sign-in", () => {
    const delta = upsertRelayHost({
      relayUrl: "wss://relay.test/ws",
      relayUsername: "delta",
      srpUsername: "me",
    });
    const controller = controllerFor([
      makeHostState("alpha"),
      makeHostState("delta", {
        hostId: delta.id,
        status: "sign-in-required",
      }),
    ]);
    render(
      <I18nProvider>
        <MultiHostWorkspaceControllerContext.Provider
          value={controller.asController()}
        >
          <MemoryRouter initialEntries={["/-/relay/alpha/sessions"]}>
            <HistoryControls />
            <Routes>
              <Route
                path="/-/relay/alpha/sessions"
                element={
                  <HostScopeDropdown
                    pathFor={(base) => `${base}/sessions?q=deploy`}
                    stateFor={() => ({ carried: "filters and unsent text" })}
                  />
                }
              />
              <Route path="/login/relay" element={<LocationProbe />} />
              {/* The relay gate for the signed-in host. */}
              <Route
                path="/-/relay/delta/sessions"
                element={
                  <HostScopeReturnState hostId={delta.id}>
                    <LocationProbe />
                    <StateProbe />
                  </HostScopeReturnState>
                }
              />
            </Routes>
          </MemoryRouter>
        </MultiHostWorkspaceControllerContext.Provider>
      </I18nProvider>,
    );

    openMenu();
    fireEvent.click(row(delta.id));
    const login = screen.getByTestId("location").textContent ?? "";
    expect(login.startsWith("/login/relay?")).toBe(true);
    // The carried text never travels in the URL.
    expect(login).not.toContain("unsent");

    fireEvent.click(screen.getByRole("button", { name: "Finish sign in" }));

    expect(screen.getByTestId("location").textContent).toBe(
      "/-/relay/delta/sessions?q=deploy",
    );
    expect(JSON.parse(screen.getByTestId("state").textContent ?? "{}")).toEqual(
      { carried: "filters and unsent text", hostId: delta.id },
    );
    expect(sessionStorage.length).toBe(0);
  });
});
