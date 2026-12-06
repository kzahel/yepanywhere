// @vitest-environment jsdom

import { cleanup, render } from "@testing-library/react";
import { HOST_IDENTITY_CAPABILITY } from "@yep-anywhere/shared";
import { afterEach, describe, expect, it, vi } from "vitest";
import { MemoryRouter } from "react-router-dom";
import { HostIdentityProvider } from "../../contexts/HostIdentityContext";
import { setMultiHostWorkspaceEnabled } from "../../lib/multiHostWorkspacePreference";
import { PageHeader } from "../PageHeader";
import { WorkspaceHosts, workspaceHost } from "./hostScopeWorkspaceHarness";

const { layoutState, settingsState, versionState } = vi.hoisted(() => ({
  layoutState: { isWideScreen: false, openSidebar: () => {} },
  settingsState: {
    hostIdentity: { icon: "💻" } as { icon: string } | undefined,
  },
  versionState: {
    capabilities: ["host-identity"] as string[],
  },
}));

vi.mock("../../contexts/RemoteConnectionContext", async (importOriginal) => ({
  ...(await importOriginal<
    typeof import("../../contexts/RemoteConnectionContext")
  >()),
  useOptionalRemoteConnection: () => ({
    currentHostId: "host-alpha",
    connection: {},
  }),
}));

vi.mock("../../layouts", () => ({
  useNavigationLayout: () => layoutState,
}));

vi.mock("../../hooks/useServerSettings", () => ({
  useServerSettings: () => ({ settings: settingsState }),
}));

vi.mock("../../hooks/useRemoteBasePath", () => ({
  useRemoteBasePath: () => "/remote/test",
}));

vi.mock("../../hooks/useVersion", () => ({
  useVersion: () => ({ version: versionState }),
}));

vi.mock("../../i18n", () => ({
  useI18n: () => ({
    t: (key: string, values?: { icon?: string }) =>
      values?.icon ? `${key}:${values.icon}` : key,
  }),
}));

describe("PageHeader host identity", () => {
  afterEach(() => {
    cleanup();
    layoutState.isWideScreen = false;
    settingsState.hostIdentity = { icon: "💻" };
    versionState.capabilities = [HOST_IDENTITY_CAPABILITY];
  });

  it("places a supported host marker between the sidebar control and title", () => {
    const view = render(
      <HostIdentityProvider>
        <PageHeader title="Sessions" />
      </HostIdentityProvider>,
    );

    const left = view.container.querySelector("[data-session-header-left]");
    expect(left?.children[0]?.hasAttribute("data-sidebar-toggle")).toBe(true);
    expect(left?.children[1]).toBe(
      view.getByRole("img", { name: "hostIdentityMarkerAria:💻" }),
    );
    expect(left?.children[2]?.textContent).toBe("Sessions");
    expect(view.getByLabelText("hostIdentityMarkerAria:💻")).toBeTruthy();
  });

  it("shows no single host's marker on a cross-host page", () => {
    const view = render(
      <HostIdentityProvider>
        <PageHeader title="Inbox" crossHost />
      </HostIdentityProvider>,
    );

    expect(view.queryByRole("img", { name: /hostIdentityMarkerAria/ })).toBe(
      null,
    );
  });

  it("exposes the expanded new-session target on the sidebar opener", () => {
    const view = render(
      <HostIdentityProvider>
        <PageHeader title="Sessions" />
      </HostIdentityProvider>,
    );

    const opener = view.getByRole("button", { name: "actionOpenSidebar" });
    expect(opener.getAttribute("href")).toBe(
      "/remote/test/new-session?sidebar=expanded",
    );
    expect(opener.getAttribute("target")).toBe("_blank");
    expect(opener.getAttribute("title")).toBe(
      "actionOpenSidebar / [Shift] sidebarNewSession",
    );
  });

  it("leaves the toggle to the desktop sidebar on wide screens", () => {
    // Pages once had to pass isWideScreen themselves; the ones that forgot
    // showed this toggle beside the sidebar's own in every desktop mode.
    layoutState.isWideScreen = true;
    const view = render(
      <HostIdentityProvider>
        <PageHeader title="Sessions" />
      </HostIdentityProvider>,
    );

    expect(view.container.querySelector("[data-sidebar-toggle]")).toBeNull();
  });

  describe("on a host-scoped page", () => {
    function renderHostScoped() {
      return render(
        <WorkspaceHosts hosts={[workspaceHost("alpha"), workspaceHost("beta")]}>
          <MemoryRouter initialEntries={["/-/relay/alpha/projects"]}>
            <HostIdentityProvider>
              <PageHeader title="Projects" hostScope={{}} />
            </HostIdentityProvider>
          </MemoryRouter>
        </WorkspaceHosts>,
      );
    }

    afterEach(() => {
      cleanup();
      setMultiHostWorkspaceEnabled(false);
    });

    it("keeps the header unchanged while the workspace is off", () => {
      const view = renderHostScoped();
      expect(view.getByLabelText("hostIdentityMarkerAria:💻")).toBeTruthy();
      expect(
        view.container.querySelector("[data-session-header-actions]"),
      ).toBeNull();
      expect(
        view.container.querySelector("[data-host-scope-trigger]"),
      ).toBeNull();
    });

    it("shows the host marker once, in the host selector", () => {
      setMultiHostWorkspaceEnabled(true);
      const view = renderHostScoped();
      const trigger = view.container.querySelector("[data-host-scope-trigger]");
      expect(trigger?.textContent).toContain("💻");
      expect(view.queryByLabelText("hostIdentityMarkerAria:💻")).toBeNull();
      const header = view.container.querySelector("[data-session-header]");
      expect(header?.textContent?.match(/💻/gu)).toHaveLength(1);
    });
  });
});
