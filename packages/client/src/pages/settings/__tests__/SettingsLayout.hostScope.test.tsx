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
import { setMultiHostWorkspaceEnabled } from "../../../lib/multiHostWorkspacePreference";
import { SettingsLayout } from "../SettingsLayout";

/** Plan 203 Slice 3: the host selector keeps the settings category. */

const SUPERUSER: ActingPrincipal = {
  superuser: true,
  username: null,
  switched: false,
  locked: false,
  enabled: false,
  hasLimitedUsers: false,
  logoutRedirect: "stay",
};

const remoteState = vi.hoisted(() => ({
  value: null as { currentHostId: string; connection: object } | null,
}));

vi.mock(
  "../../../contexts/RemoteConnectionContext",
  async (importOriginal) => ({
    ...(await importOriginal<
      typeof import("../../../contexts/RemoteConnectionContext")
    >()),
    useOptionalRemoteConnection: () => remoteState.value,
  }),
);

vi.mock("../../../hooks/useActingPrincipal", () => ({
  useActingPrincipal: () => ({
    principal: SUPERUSER,
    loading: false,
    resolved: true,
    refresh: vi.fn(),
  }),
}));

vi.mock("../../../hooks/useVersion", () => ({
  useVersion: () => ({
    version: { capabilities: ["deviceBridge"] },
    loading: false,
  }),
}));

vi.mock("../../../hooks/useRemoteBasePath", () => ({
  useRemoteBasePath: () => "/-/relay/alpha",
}));

vi.mock("../../../layouts", () => ({
  MainContent: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  useNavigationLayout: () => ({ openSidebar: vi.fn(), isWideScreen: true }),
}));

vi.mock("../../../i18n", () => ({
  useI18n: () => ({ t: (key: string) => key }),
}));

// The connected host has a marker.
vi.mock("../../../contexts/HostIdentityContext", () => ({
  useHostIdentity: () => ({ icon: "💻" }),
}));

vi.mock("../EmulatorSettings", () => ({
  EmulatorSettings: () => <p>emulator pane</p>,
}));

function LocationProbe() {
  const location = useLocation();
  const state = location.state as { hostId?: string } | null;
  return (
    <output data-testid="location">
      {`${location.pathname} ${state?.hostId ?? ""}`}
    </output>
  );
}

function renderAt(path: string | { pathname: string; state?: object }) {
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

beforeEach(() => {
  setMultiHostWorkspaceEnabled(true);
  remoteState.value = { currentHostId: "host-alpha", connection: {} };
});

afterEach(() => {
  cleanup();
  remoteState.value = null;
  setMultiHostWorkspaceEnabled(false);
});

describe("SettingsLayout host selector", () => {
  it("opens the same settings category on the chosen host", async () => {
    renderAt("/-/relay/alpha/settings/emulator");
    expect(await screen.findByText("emulator pane")).toBeTruthy();

    chooseWorkspaceHost(fireEvent.click, "host-beta");
    await act(async () => {});

    expect(screen.getByTestId("location").textContent).toBe(
      "/-/relay/beta/settings/emulator host-beta",
    );
  });

  it("opens the settings list on the chosen host from the list", async () => {
    renderAt("/-/relay/alpha/settings");
    await act(async () => {});

    chooseWorkspaceHost(fireEvent.click, "host-beta");
    await act(async () => {});

    expect(screen.getByTestId("location").textContent).toBe(
      "/-/relay/beta/settings host-beta",
    );
  });

  it("is absent while the workspace is off, leaving the header as it was", async () => {
    setMultiHostWorkspaceEnabled(false);
    renderAt("/-/relay/alpha/settings");
    await act(async () => {});
    expect(document.querySelector("[data-host-scope-trigger]")).toBeNull();
    expect(headerText().match(/💻/gu)).toHaveLength(1);
  });

  it("shows the host marker once, in the selector", async () => {
    renderAt("/-/relay/alpha/settings");
    await act(async () => {});
    expect(
      document.querySelector("[data-host-scope-trigger]")?.textContent,
    ).toContain("💻");
    expect(headerText().match(/💻/gu)).toHaveLength(1);
  });

  it("keeps the saved host id on category moves so Back and Forward reopen it", async () => {
    renderAt({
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
