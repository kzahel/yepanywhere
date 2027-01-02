// @vitest-environment jsdom

import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
} from "@testing-library/react";
import type { ActingPrincipal } from "@yep-anywhere/shared";
import type { ReactNode } from "react";
import { MemoryRouter, Route, Routes, useLocation } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  chooseWorkspaceHost,
  WorkspaceHosts,
  workspaceHost,
} from "../../../components/__tests__/hostScopeWorkspaceHarness";
import { getSettingsCategories } from "../../../i18n-settings";
import { setMultiHostWorkspaceEnabled } from "../../../lib/multiHostWorkspacePreference";
import { SettingsLayout } from "../SettingsLayout";

// Not SettingsLayout.test.tsx: tsc drops a .tsx whose .ts sibling has the
// same basename, which would leave this suite unchecked.

const SUPERUSER: ActingPrincipal = {
  superuser: true,
  username: null,
  switched: false,
  locked: false,
  enabled: false,
  hasLimitedUsers: false,
  logoutRedirect: "stay",
};

const state = vi.hoisted(() => ({
  principal: null as unknown as ActingPrincipal,
  principalResolved: true,
  version: { capabilities: [] } as { capabilities?: string[] } | null,
  versionLoading: false,
  basePath: "",
  remote: null as { currentHostId: string; connection: object } | null,
}));

vi.mock(
  "../../../contexts/RemoteConnectionContext",
  async (importOriginal) => ({
    ...(await importOriginal<
      typeof import("../../../contexts/RemoteConnectionContext")
    >()),
    useOptionalRemoteConnection: () => state.remote,
  }),
);

// The connected host has a marker.
vi.mock("../../../contexts/HostIdentityContext", () => ({
  useHostIdentity: () => ({ icon: "💻" }),
}));

vi.mock("../../../hooks/useActingPrincipal", () => ({
  useActingPrincipal: () => ({
    principal: state.principal,
    loading: false,
    resolved: state.principalResolved,
    refresh: vi.fn(),
  }),
}));

vi.mock("../../../hooks/useVersion", () => ({
  useVersion: () => ({
    version: state.version,
    loading: state.versionLoading,
  }),
}));

vi.mock("../../../hooks/useRemoteBasePath", () => ({
  useRemoteBasePath: () => state.basePath,
}));

vi.mock("../../../layouts", () => ({
  MainContent: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  useNavigationLayout: () => ({ openSidebar: vi.fn(), isWideScreen: true }),
}));

vi.mock("../../../i18n", () => ({
  useI18n: () => ({ t: (key: string) => key }),
}));

vi.mock("../EmulatorSettings", () => ({
  EmulatorSettings: () => <p>emulator pane</p>,
}));

vi.mock("../LocalAccessSettings", () => ({
  LocalAccessSettings: () => <p>local access pane</p>,
}));

vi.mock("../SettingsBackupActions", () => ({
  SettingsBackupActions: () => <p>backup actions</p>,
}));

function renderAt(path: string) {
  return render(
    <MemoryRouter initialEntries={[path]}>
      <Routes>
        <Route path="/settings/:category" element={<SettingsLayout />} />
      </Routes>
    </MemoryRouter>,
  );
}

beforeEach(() => {
  state.principal = SUPERUSER;
  state.principalResolved = true;
  state.version = { capabilities: [] };
  state.versionLoading = false;
  state.basePath = "";
  state.remote = null;
});

afterEach(() => {
  cleanup();
});

const MULTI_USER_SUPERUSER: ActingPrincipal = {
  ...SUPERUSER,
  enabled: true,
  hasLimitedUsers: true,
};

const LIMITED: ActingPrincipal = {
  ...MULTI_USER_SUPERUSER,
  superuser: false,
  username: "alice",
  locked: true,
};

/** Contract: topics/limited-users.md § Delivery v1 — Settings → Users. */
describe("SettingsLayout principal gating", () => {
  it("renders no category before the acting principal is known", async () => {
    // Load the lazy pane once, so its absence below is the gate and not a
    // module still loading.
    state.principal = MULTI_USER_SUPERUSER;
    state.principalResolved = true;
    renderAt("/settings/local-access");
    expect(await screen.findByText("local access pane")).toBeTruthy();
    cleanup();

    // A limited user's placeholder principal is the superuser until the
    // server answers; the superuser-only pane must not mount in that window.
    state.principalResolved = false;
    renderAt("/settings/local-access");
    await act(async () => {});
    expect(screen.queryByText("local access pane")).toBeNull();
    expect(screen.queryByText("backup actions")).toBeNull();
    expect(screen.queryByRole("button", { name: /local-access/i })).toBeNull();
  });

  it("withholds a superuser-only category from a resolved limited user", async () => {
    state.principal = MULTI_USER_SUPERUSER;
    state.principalResolved = true;
    renderAt("/settings/local-access");
    expect(await screen.findByText("local access pane")).toBeTruthy();
    cleanup();

    state.principal = LIMITED;
    renderAt("/settings/local-access");
    await act(async () => {});
    expect(screen.queryByText("local access pane")).toBeNull();
    expect(screen.queryByText("backup actions")).toBeNull();
  });
});

const gatedCategories = getSettingsCategories((key) => key).filter(
  (category) => category.requires,
);

/** Contract: topics/settings-ui-placement.md § Categories. */
describe("SettingsLayout capability gating", () => {
  it("covers the categories whose panes an older server cannot serve", () => {
    expect(
      gatedCategories
        .map((category) => category.id)
        .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)),
    ).toEqual([
      "emulator",
      "issues",
      "machine-control",
      "server-connections",
      "timed-access",
    ]);
  });

  it.each(gatedCategories.map((category) => [category.id, category] as const))(
    "answers a typed %s URL on an older server with its unsupported message",
    async (id, category) => {
      renderAt(`/settings/${id}`);
      await act(async () => {});

      expect(
        screen.getByText(category.requires?.unsupportedMessage ?? ""),
      ).toBeTruthy();
      // The category is off the list: its only entry point was the typed URL.
      expect(
        screen.queryByRole("button", { name: new RegExp(category.label) }),
      ).toBeNull();
    },
  );

  it("mounts no pane for a category the server cannot serve", async () => {
    renderAt("/settings/emulator");
    await act(async () => {});
    expect(screen.queryByText("emulator pane")).toBeNull();
  });

  it("mounts the pane once the server has the capability", async () => {
    state.version = { capabilities: ["deviceBridge"] };
    renderAt("/settings/emulator");

    expect(await screen.findByText("emulator pane")).toBeTruthy();
    expect(screen.queryByText("settingsEmulatorUnsupportedServer")).toBeNull();
  });

  it("waits for the server version before calling a server unsupported", async () => {
    state.version = null;
    state.versionLoading = true;
    renderAt("/settings/emulator");
    await act(async () => {});

    expect(screen.queryByText("settingsEmulatorUnsupportedServer")).toBeNull();
    expect(screen.queryByText("emulator pane")).toBeNull();
    expect(screen.getByText("loading")).toBeTruthy();
  });
});

function LocationProbe() {
  const location = useLocation();
  const routeState = location.state as { hostId?: string } | null;
  return (
    <output data-testid="location">
      {`${location.pathname} ${routeState?.hostId ?? ""}`}
    </output>
  );
}

function renderHostAt(path: string | { pathname: string; state?: object }) {
  const page = (
    <>
      <SettingsLayout />
      <LocationProbe />
    </>
  );
  return render(
    <WorkspaceHosts hosts={[workspaceHost("alpha"), workspaceHost("beta")]}>
      <MemoryRouter initialEntries={[path]}>
        <Routes>
          <Route path="/-/relay/:relayUsername/settings" element={page} />
          <Route
            path="/-/relay/:relayUsername/settings/:category"
            element={page}
          />
        </Routes>
      </MemoryRouter>
    </WorkspaceHosts>,
  );
}

function headerText(): string {
  return document.querySelector("[data-session-header]")?.textContent ?? "";
}

/** Plan 203 Slice 3: the host selector keeps the settings category. */
describe("SettingsLayout host selector", () => {
  beforeEach(() => {
    setMultiHostWorkspaceEnabled(true);
    state.version = { capabilities: ["deviceBridge"] };
    state.basePath = "/-/relay/alpha";
    state.remote = { currentHostId: "host-alpha", connection: {} };
  });

  afterEach(() => {
    cleanup();
    setMultiHostWorkspaceEnabled(false);
  });

  it("opens the same settings category on the chosen host", async () => {
    renderHostAt("/-/relay/alpha/settings/emulator");
    expect(await screen.findByText("emulator pane")).toBeTruthy();

    chooseWorkspaceHost(fireEvent.click, "host-beta");
    await act(async () => {});

    expect(screen.getByTestId("location").textContent).toBe(
      "/-/relay/beta/settings/emulator host-beta",
    );
  });

  it("opens the settings list on the chosen host from the list", async () => {
    renderHostAt("/-/relay/alpha/settings");
    await act(async () => {});

    chooseWorkspaceHost(fireEvent.click, "host-beta");
    await act(async () => {});

    expect(screen.getByTestId("location").textContent).toBe(
      "/-/relay/beta/settings host-beta",
    );
  });

  it("is absent while the workspace is off, leaving the header as it was", async () => {
    setMultiHostWorkspaceEnabled(false);
    renderHostAt("/-/relay/alpha/settings");
    await act(async () => {});
    expect(document.querySelector("[data-host-scope-trigger]")).toBeNull();
    expect(headerText().match(/💻/gu)).toHaveLength(1);
  });

  it("shows the host marker once, in the selector", async () => {
    renderHostAt("/-/relay/alpha/settings");
    await act(async () => {});
    expect(
      document.querySelector("[data-host-scope-trigger]")?.textContent,
    ).toContain("💻");
    expect(headerText().match(/💻/gu)).toHaveLength(1);
  });

  it("keeps the saved host id on category moves so Back and Forward reopen it", async () => {
    renderHostAt({
      pathname: "/-/relay/alpha/settings",
      state: { hostId: "host-alpha" },
    });
    await act(async () => {});

    fireEvent.click(screen.getByText("settingsEmulatorTitle"));
    await act(async () => {});

    expect(screen.getByTestId("location").textContent).toBe(
      "/-/relay/alpha/settings/emulator host-alpha",
    );
  });
});
