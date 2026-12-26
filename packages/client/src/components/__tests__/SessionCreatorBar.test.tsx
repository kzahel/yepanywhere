// @vitest-environment jsdom

import { cleanup, render, screen } from "@testing-library/react";
import type { CreatedByPeerSummary } from "@yep-anywhere/shared";
import { MemoryRouter } from "react-router-dom";
import { afterEach, describe, expect, it, vi } from "vitest";
import { I18nProvider } from "../../i18n";
import type { FleetViewer } from "../../lib/fleetSessionUrl";
import { InboxSessionMetadata } from "../InboxSessionMetadata";
import { SessionPeerLauncherBar } from "../SessionCreatorBar";

const state = vi.hoisted(() => ({
  username: null as string | null,
  viewer: {
    basePath: "",
    origin: "http://hub.lan:3400",
    servesRelayRoutes: false,
  } as FleetViewer,
}));

vi.mock("../../hooks/useActingPrincipal", () => ({
  useActingPrincipal: () => ({
    principal: { username: state.username },
    resolved: true,
  }),
}));
vi.mock("../../hooks/useFleetViewer", () => ({
  useFleetViewer: () => state.viewer,
}));
vi.mock("../../hooks/useSessionRelationships", () => ({
  useCanReadSessionRelationships: () => false,
  useSessionRelationships: () => ({ page: null }),
}));

const peer: CreatedByPeerSummary = {
  serverId: "11111111-1111-4111-8111-111111111111",
  sessionId: "launcher",
  serverLabel: "work-desktop",
  serverIcon: "☁️",
  serverHostname: "work-desktop.lan",
  relayUsername: "work",
  directUrl: "http://work-desktop.lan:3400",
};

function renderBar(summary: CreatedByPeerSummary) {
  return render(
    <I18nProvider>
      <MemoryRouter>
        <SessionPeerLauncherBar peer={summary} />
      </MemoryRouter>
    </I18nProvider>,
  );
}

afterEach(() => {
  cleanup();
  state.username = null;
  state.viewer = {
    basePath: "",
    origin: "http://hub.lan:3400",
    servesRelayRoutes: false,
  };
});

describe("SessionPeerLauncherBar", () => {
  it("names the launching server and opens it in a new tab", () => {
    renderBar({ ...peer, titleHint: "Fleet rollout" });
    const link = screen.getByRole("link");
    expect(link.textContent).toContain("Launched by");
    expect(link.textContent).toContain("☁️");
    expect(link.textContent).toContain("work-desktop · Fleet rollout");
    expect(link.getAttribute("href")).toBe(
      "http://work-desktop.lan:3400/inbox",
    );
    expect(link.getAttribute("target")).toBe("_blank");
    expect(link.getAttribute("rel")).toBe("noopener noreferrer");
    expect(screen.getByText("v0 session")).toBeTruthy();
  });

  it("uses the relay route when this tab reached its server over the relay", () => {
    state.viewer = {
      basePath: "/-/relay/hub",
      origin: "https://app.example",
      servesRelayRoutes: true,
    };
    renderBar(peer);
    expect(screen.getByRole("link").getAttribute("href")).toBe(
      "https://app.example/-/relay/work/inbox",
    );
  });

  it("states the origin without a link when no web address is known", () => {
    renderBar({
      serverId: peer.serverId,
      sessionId: "launcher",
      serverHostname: "work-desktop.lan",
    });
    expect(screen.queryByRole("link")).toBeNull();
    const origin = screen.getByTitle(
      "No web address is configured for work-desktop.lan",
    );
    // The hostname stands in for a missing label, and a generic mark for a
    // missing emoji.
    expect(origin.textContent).toContain("Launched by");
    expect(origin.textContent).toContain("work-desktop.lan");
  });

  it("shows nothing to a limited user", () => {
    state.username = "guest";
    const { container } = renderBar(peer);
    expect(container.textContent).toBe("");
  });
});

describe("Inbox card peer launcher", () => {
  const row = {
    sessionId: "child",
    projectId: "p",
    projectName: "yep",
    updatedAt: new Date().toISOString(),
  };
  const renderMeta = (createdByPeer?: CreatedByPeerSummary) =>
    render(
      <I18nProvider>
        <InboxSessionMetadata
          item={{ ...row, createdByPeer }}
          showProjectName
          showActivity={false}
        />
      </I18nProvider>,
    );

  it("adds one `via` pill naming the launching server", () => {
    renderMeta(peer);
    expect(screen.getByTestId("inbox-peer-launcher").textContent).toBe(
      "via ☁️ work-desktop",
    );
  });

  it("prefers the launcher's title when the peer supplies one", () => {
    renderMeta({ ...peer, titleHint: "Fleet rollout" });
    expect(screen.getByTestId("inbox-peer-launcher").textContent).toBe(
      "via ☁️ Fleet rollout",
    );
  });

  it("renders no pill for a session launched on its own server", () => {
    renderMeta();
    expect(screen.queryByTestId("inbox-peer-launcher")).toBeNull();
  });
});
